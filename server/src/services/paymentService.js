import { createHmac, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Order, ProcessedWebhookEvent, Restaurant } from '../models/index.js';
import { AppError } from '../errors.js';
import { objectIdSchema } from '../utils/ids.js';
import { computeEta } from './etaService.js';
import { publishOrderEvent, recordOrderEvent } from './trackingService.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: objectIdSchema,
    amount: z.coerce.number().finite(),
  }),
});

/**
 * Parses `X-Signature: t=<unix_seconds>,v1=<hex>` into timestamp/signatures.
 * @param {string} header
 */
export function parseSignatureHeader(header) {
  if (typeof header !== 'string' || header.trim() === '') return null;
  const parts = header.split(',');
  let timestamp = null;
  const signatures = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(val)) return null;
      timestamp = val;
    } else if (key === 'v1') {
      signatures.push(val);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Verifies an HMAC-SHA256 webhook signature over the exact raw request bytes.
 * Signed payload: `${t}.${rawBody}`. Uses constant-time comparison.
 *
 * @param {{
 *   rawBody: Buffer,
 *   signatureHeader: string | undefined,
 *   secret: string,
 *   toleranceSeconds: number,
 *   nowMs?: number,
 * }} args
 */
export function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  secret,
  toleranceSeconds,
  nowMs = Date.now(),
}) {
  if (!Buffer.isBuffer(rawBody)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing raw request body for verification');
  }
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  }
  const t = Number(parsed.timestamp);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(t)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid signature timestamp');
  }
  // A malformed signature (not 64 hex chars) is an invalid signature, not an
  // expired timestamp, so check format before the tolerance window.
  const candidates = parsed.signatures.filter((sig) => /^[0-9a-fA-F]{64}$/.test(sig));
  if (candidates.length === 0) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed webhook signature');
  }
  if (Math.abs(nowSec - t) > toleranceSeconds) {
    throw new AppError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the tolerance window');
  }

  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${parsed.timestamp}.`, 'utf8'), rawBody]))
    .digest();

  let matched = false;
  for (const sig of candidates) {
    const candidate = Buffer.from(sig, 'hex');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
  return { timestamp: t };
}

/**
 * Full signed payment webhook processor (M6).
 *  - verify HMAC raw bytes + timestamp tolerance
 *  - idempotent by unique ProcessedWebhookEvent.eventId
 *  - amount must match order.total
 *  - atomically marks PAID and transitions PLACED -> ACCEPTED
 */
export async function processPaymentWebhook(ctx, { rawBody, signatureHeader, nowMs = Date.now() }) {
  verifyWebhookSignature({
    rawBody,
    signatureHeader,
    secret: ctx.config.paymentWebhookSecret,
    toleranceSeconds: ctx.config.webhookToleranceSeconds,
    nowMs,
  });

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
  }
  const parsed = webhookPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Invalid webhook payload',
      parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
    );
  }
  const { id: eventId, type, data } = parsed.data;
  if (type !== 'payment.succeeded') {
    throw new AppError(400, 'UNSUPPORTED_EVENT_TYPE', `Unsupported webhook event type: ${type}`);
  }

  // Fast-path duplicate check (unique insert remains the real guard).
  const already = await ProcessedWebhookEvent.findOne({ eventId }).lean();
  if (already) {
    return { statusCode: 200, body: { received: true, duplicate: true } };
  }

  const orderExists = await Order.findById(data.order_id).lean();
  if (!orderExists) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  if (Math.abs(Number(data.amount) - Number(orderExists.total)) >= 0.01) {
    throw new AppError(400, 'AMOUNT_MISMATCH', 'Webhook amount does not match order total', {
      expected: Number(orderExists.total),
      received: Number(data.amount),
    });
  }

  const session = await mongoose.startSession();
  let committed = null;
  try {
    await session.withTransaction(
      async () => {
        const txNow = new Date();
        const current = await Order.findById(data.order_id).session(session);
        if (!current) {
          throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
        }
        if (Math.abs(Number(data.amount) - Number(current.total)) >= 0.01) {
          throw new AppError(400, 'AMOUNT_MISMATCH', 'Webhook amount does not match order total', {
            expected: Number(current.total),
            received: Number(data.amount),
          });
        }

        await ProcessedWebhookEvent.create(
          [
            {
              eventId,
              type,
              orderId: current._id,
              amount: Number(data.amount),
              processedAt: txNow,
            },
          ],
          { session }
        );

        if (current.status === 'PLACED') {
          // Atomic conditional transition: payment settles and order is accepted.
          const updated = await Order.findOneAndUpdate(
            { _id: current._id, status: 'PLACED' },
            {
              $set: {
                paymentStatus: 'PAID',
                paidAt: txNow,
                status: 'ACCEPTED',
                acceptedAt: txNow,
              },
            },
            { new: true, session }
          );
          if (!updated) {
            // Extremely rare concurrent state change; abort and retry the txn.
            throw new Error('ORDER_STATE_MOVED');
          }
          await recordOrderEvent(
            current._id,
            {
              type: 'STATUS_CHANGED',
              from: 'PLACED',
              to: 'ACCEPTED',
              actorRole: 'payment_provider',
              reason: 'PAYMENT_SUCCEEDED',
              metadata: { eventId, amount: Number(data.amount) },
            },
            session
          );
          await recordOrderEvent(
            current._id,
            {
              type: 'PAYMENT_RECEIVED',
              metadata: { eventId, amount: Number(data.amount) },
            },
            session
          );
          committed = { order: updated, transitioned: true, now: txNow };
        } else {
          let updated = current;
          if (current.paymentStatus !== 'PAID') {
            updated = await Order.findOneAndUpdate(
              { _id: current._id },
              { $set: { paymentStatus: 'PAID', paidAt: txNow } },
              { new: true, session }
            );
          }
          await recordOrderEvent(
            current._id,
            {
              type: 'PAYMENT_RECEIVED',
              metadata: {
                eventId,
                amount: Number(data.amount),
                already_paid: current.paymentStatus === 'PAID',
                order_status: current.status,
              },
            },
            session
          );
          committed = { order: updated, transitioned: false, now: txNow };
        }
      },
      { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } }
    );
  } catch (err) {
    await session.endSession();
    if (err instanceof AppError) throw err;
    if (err?.code === 11000) {
      // Event was processed concurrently by another delivery.
      return { statusCode: 200, body: { received: true, duplicate: true } };
    }
    if (err?.message === 'ORDER_STATE_MOVED' || err?.code === 112 || err?.hasErrorLabel?.('TransientTransactionError')) {
      throw new AppError(409, 'CONCURRENT_MODIFICATION', 'Concurrent update, please retry');
    }
    throw err;
  }
  await session.endSession();

  const order = committed.order;
  const orderIdStr = String(order._id);
  const restaurant = await Restaurant.findById(order.restaurantId).lean();
  const eta = computeEta({
    order,
    restaurant,
    riderLoc: null,
    now: committed.now.getTime(),
    baseSpeedKmh: ctx.config.baseSpeedKmh,
  });
  if (committed.transitioned) {
    await publishOrderEvent(ctx, orderIdStr, 'status', {
      order_id: orderIdStr,
      status: order.status,
      previous_status: 'PLACED',
      payment_status: order.paymentStatus,
      reason: 'PAYMENT_RECEIVED',
      updated_at: committed.now.toISOString(),
    });
  }
  await publishOrderEvent(ctx, orderIdStr, 'eta', {
    order_id: orderIdStr,
    status: order.status,
    eta_seconds: eta.eta_seconds,
    eta_iso: eta.eta_iso,
    updated_at: new Date().toISOString(),
  });

  return {
    statusCode: 200,
    body: {
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: orderIdStr,
      status: order.status,
      payment_status: order.paymentStatus,
    },
  };
}
