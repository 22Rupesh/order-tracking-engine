import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import {
  Restaurant,
  Order,
  Offer,
  IdempotencyKey,
} from '../models/index.js';
import { AppError } from '../errors.js';
import { round2 } from '../utils/ids.js';
import { offsetLatLng } from '../utils/geo.js';
import { getZoneSurge } from './locationService.js';
import { restaurantLatLng } from './etaService.js';
import { buildOrderView } from './orderView.js';
import { publishOrderEvent, recordOrderEvent } from './trackingService.js';
import {
  enqueueDispatch,
  releaseRiderForOrder,
  clearRiderActiveCache,
  removeOfferTimeoutJob,
  cancelPendingOffersForOrder,
} from './dispatchService.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deterministic JSON serialization so semantically identical payloads hash
 * identically regardless of key order.
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function hashRequestPayload(payload) {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

/**
 * Computes totals server-side. Items may omit `price` (falls back to the
 * restaurant menu, then 0) and `qty` (defaults to 1).
 */
export function normalizeCheckout(body, restaurant, _config) {
  const menu = Array.isArray(restaurant.menu) ? restaurant.menu : [];
  const items = body.items.map((raw) => {
    let price = raw.price;
    if (price === undefined || price === null) {
      const match = menu.find(
        (m) => String(m.name).trim().toLowerCase() === String(raw.name).trim().toLowerCase()
      );
      price = match ? match.price : 0;
    }
    return {
      name: String(raw.name).trim(),
      price: round2(Math.max(0, Number(price))),
      qty: Number(raw.qty ?? 1),
    };
  });
  const subtotal = round2(items.reduce((sum, it) => sum + it.price * it.qty, 0));

  const restLoc = restaurantLatLng(restaurant) || { lat: 0, lng: 0 };
  const validPair = (p) =>
    p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));

  let dropoff;
  if (validPair(body.delivery_address)) {
    dropoff = {
      lat: Number(body.delivery_address.lat),
      lng: Number(body.delivery_address.lng),
      text: body.delivery_address.text ?? '',
    };
  } else if (validPair(body.dropoff)) {
    dropoff = {
      lat: Number(body.dropoff.lat),
      lng: Number(body.dropoff.lng),
      text: body.dropoff.text ?? body.delivery_address?.text ?? '',
    };
  } else {
    // Graceful fallback: place the delivery 3 km from the restaurant.
    const fallback = offsetLatLng(restLoc.lat, restLoc.lng, 3.0, Math.PI / 4);
    dropoff = {
      lat: fallback.lat,
      lng: fallback.lng,
      text: body.delivery_address?.text ?? body.dropoff?.text ?? 'Default delivery location',
    };
  }

  return { items, subtotal, dropoff };
}

async function finalizeIdempotency(ctx, recordId, orderId, orderDoc = null) {
  const existing = await IdempotencyKey.findById(recordId).lean();
  if (!existing) return null;
  if (existing.status === 'COMPLETED' && existing.responseBody) return existing.responseBody;
  const targetOrderId = orderId || existing.orderId;
  if (!targetOrderId) return null;
  let order = orderDoc;
  if (!order) order = await Order.findById(targetOrderId);
  if (!order) return null;
  const view = await buildOrderView(ctx, order);
  // Exactly one writer stores the canonical response body via an atomic
  // conditional update. All replays return that stored body (identical JSON).
  const stored = await IdempotencyKey.findOneAndUpdate(
    { _id: recordId, responseBody: null },
    {
      $set: {
        responseBody: view,
        orderId: order._id,
        status: 'COMPLETED',
        statusCode: 201,
      },
    },
    { new: true }
  );
  if (stored) return stored.responseBody;
  const done = await IdempotencyKey.findById(recordId).lean();
  return done?.responseBody ?? view;
}

async function completeReplay(ctx, record, requestHash) {
  if (!record) return null;
  if (record.requestHash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key was already used with a different request payload'
    );
  }
  if (record.status === 'COMPLETED' && record.responseBody) {
    return { statusCode: 200, body: record.responseBody, replay: true };
  }
  return { inProgress: true, record };
}

async function resolveExisting(ctx, key, userId, requestHash) {
  const record = await IdempotencyKey.findOne({ key, userId }).lean();
  if (!record) return null;
  const first = await completeReplay(ctx, record, requestHash);
  if (!first) return null;
  if (!first.inProgress) return first;
  // Another request owns the reservation; wait for it to finalize. If the
  // owner stalls after committing (IN_PROGRESS + orderId), recover by
  // finalizing it here so exactly one canonical body is stored.
  const startedAt = Date.now();
  const deadline = startedAt + 15_000;
  while (Date.now() < deadline) {
    await sleep(30);
    const fresh = await IdempotencyKey.findById(record._id).lean();
    if (!fresh) return null;
    const res = await completeReplay(ctx, fresh, requestHash);
    if (res && !res.inProgress) return res;
    if (fresh.status === 'COMPLETED' && !fresh.responseBody && fresh.orderId) {
      const body = await finalizeIdempotency(ctx, fresh._id, fresh.orderId);
      if (body) return { statusCode: 200, body, replay: true };
    }
    if (fresh.status === 'IN_PROGRESS' && fresh.orderId && Date.now() - startedAt > 1500) {
      const body = await finalizeIdempotency(ctx, fresh._id, fresh.orderId);
      if (body) return { statusCode: 200, body, replay: true };
    }
  }
  throw new AppError(
    409,
    'IDEMPOTENCY_IN_PROGRESS',
    'A request with this Idempotency-Key is still being processed'
  );
}

/**
 * Idempotent order creation (M2). Concurrent identical requests with the same
 * Idempotency-Key produce exactly one Order document and identical responses
 * (201 first, 200 replay with X-Idempotent-Replay: true).
 */
export async function createOrderIdempotent(ctx, { user, body, idempotencyKey }) {
  const key = String(idempotencyKey ?? '').trim();
  if (!key) {
    throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
  }
  if (key.length > 200) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key is too long', [
      { path: 'Idempotency-Key', message: 'Must be at most 200 characters' },
    ]);
  }
  const requestHash = hashRequestPayload(body);

  const existing = await resolveExisting(ctx, key, user.id, requestHash);
  if (existing) return existing;

  const restaurant = await Restaurant.findById(body.restaurant_id).lean();
  if (!restaurant) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }
  const restLoc = restaurantLatLng(restaurant) || { lat: 0, lng: 0 };
  const { items, subtotal, dropoff } = normalizeCheckout(body, restaurant, ctx.config);
  const surgeMultiplier = await getZoneSurge(ctx, restLoc.lat, restLoc.lng);
  const deliveryFee = round2(ctx.config.deliveryFee);
  const total = round2(subtotal * surgeMultiplier + deliveryFee);

  let reservation;
  try {
    reservation = await IdempotencyKey.create({
      key,
      userId: user.id,
      requestHash,
      status: 'IN_PROGRESS',
    });
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await resolveExisting(ctx, key, user.id, requestHash);
      if (raced) return raced;
      throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Concurrent request is being processed');
    }
    throw err;
  }

  const orderId = new mongoose.Types.ObjectId();
  const session = await mongoose.startSession();
  let createdOrder = null;
  let committed = false;
  try {
    await session.withTransaction(
      async () => {
        const [order] = await Order.create(
          [
            {
              _id: orderId,
              customerId: user.id,
              restaurantId: restaurant._id,
              items,
              subtotal,
              deliveryFee,
              surgeMultiplier,
              total,
              status: 'PLACED',
              paymentStatus: 'PENDING',
              assignedRiderId: null,
              batchGroupId: null,
              dropoff,
            },
          ],
          { session }
        );
        await recordOrderEvent(
          order._id,
          {
            type: 'ORDER_PLACED',
            to: 'PLACED',
            actorId: user.id,
            actorRole: user.role,
            metadata: { total, surgeMultiplier, deliveryFee },
          },
          session
        );
        await IdempotencyKey.updateOne(
          { _id: reservation._id, status: 'IN_PROGRESS' },
          { $set: { orderId: order._id } },
          { session }
        );
        createdOrder = order;
      },
      { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } }
    );
    committed = true;
  } catch (err) {
    // Only release the reservation if the transaction did not commit.
    if (!committed) {
      await IdempotencyKey.deleteOne({ _id: reservation._id, status: 'IN_PROGRESS' }).catch(
        () => {}
      );
    }
    if (err instanceof AppError) throw err;
    if (err?.code === 112 || err?.hasErrorLabel?.('TransientTransactionError')) {
      throw new AppError(409, 'CONCURRENT_MODIFICATION', 'Concurrent update, please retry');
    }
    throw err;
  } finally {
    await session.endSession();
  }

  // Exactly one canonical response body is stored; first request and every
  // replay return the identical stored JSON (replays with 200 + replay header).
  const view = await finalizeIdempotency(ctx, reservation._id, createdOrder._id, createdOrder);
  if (!view) {
    throw new AppError(500, 'IDEMPOTENCY_FINALIZE_FAILED', 'Order was created but could not be finalized');
  }
  return { statusCode: 201, body: view, replay: false };
}

// Legal transitions + actor roles permitted by M2.
export const TRANSITIONS = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
    CANCELLED: ['admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

/**
 * Role/ownership authorization for viewing an order.
 */
export function canViewOrder(user, order) {
  if (!user || !order) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return String(order.customerId) === user.id;
  if (user.role === 'restaurant') {
    return Boolean(user.restaurantId) && String(order.restaurantId) === String(user.restaurantId);
  }
  if (user.role === 'rider') {
    return (
      Boolean(order.assignedRiderId) && String(order.assignedRiderId) === user.id
    );
  }
  return false;
}

export function assertCanViewOrder(user, order) {
  if (!canViewOrder(user, order)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
  }
}

/**
 * Order FSM transition with role scoping, ownership checks, atomic conditional
 * update + MongoDB transaction, audit event, and SSE publishing.
 */
export async function transitionOrder(ctx, { user, orderId, toStatus, reason }) {
  const order = await Order.findById(orderId);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

  const from = order.status;
  const allowedActors = TRANSITIONS[from]?.[toStatus];
  if (!allowedActors) {
    throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot transition from ${from} to ${toStatus}`, {
      from,
      to: toStatus,
    });
  }
  if (!allowedActors.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `Role ${user.role} cannot transition ${from} -> ${toStatus}`);
  }

  // Ownership scoping per role.
  if (user.role === 'restaurant') {
    if (!user.restaurantId || String(order.restaurantId) !== String(user.restaurantId)) {
      throw new AppError(403, 'FORBIDDEN', 'Order belongs to another restaurant');
    }
  } else if (user.role === 'customer') {
    if (String(order.customerId) !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Order belongs to another customer');
    }
  } else if (user.role === 'rider') {
    if (!order.assignedRiderId || String(order.assignedRiderId) !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can perform this transition');
    }
  }

  // Payment gate: PLACED -> ACCEPTED requires a paid order.
  if (from === 'PLACED' && toStatus === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'Order must be paid before it can be accepted', {
      payment_status: order.paymentStatus,
    });
  }
  // Pickup requires an assigned rider.
  if (toStatus === 'PICKED_UP' && !order.assignedRiderId) {
    throw new AppError(409, 'NO_RIDER_ASSIGNED', 'A rider must accept the order before pickup');
  }

  const pendingOffers =
    toStatus === 'CANCELLED'
      ? await Offer.find({ orderId: order._id, status: 'PENDING' }).lean()
      : [];

  const session = await mongoose.startSession();
  let committed = null;
  try {
    await session.withTransaction(
      async () => {
        const txNow = new Date();
        const filter = { _id: order._id, status: from };
        if (toStatus === 'ACCEPTED') filter.paymentStatus = 'PAID';
        if (toStatus === 'PICKED_UP') filter.assignedRiderId = { $ne: null };

        const set = { status: toStatus };
        if (toStatus === 'ACCEPTED') set.acceptedAt = txNow;
        if (toStatus === 'READY') {
          set.readyAt = txNow;
          set.dispatchAttempt = 0;
        }
        if (toStatus === 'PICKED_UP') set.pickedUpAt = txNow;
        if (toStatus === 'DELIVERED') set.deliveredAt = txNow;
        if (toStatus === 'CANCELLED') {
          set.cancelledAt = txNow;
          set.cancelReason = reason ?? null;
        }

        const updated = await Order.findOneAndUpdate(
          filter,
          { $set: set },
          { new: true, session }
        );
        if (!updated) {
          throw new AppError(
            409,
            'INVALID_STATE_TRANSITION',
            `Order state changed concurrently; cannot transition from ${from} to ${toStatus}`,
            { from, to: toStatus }
          );
        }

        if (toStatus === 'CANCELLED') {
          await Offer.updateMany(
            { orderId: order._id, status: 'PENDING' },
            { $set: { status: 'CANCELLED', respondedAt: txNow } },
            { session }
          );
        }

        let releasedRiderId = null;
        if ((toStatus === 'DELIVERED' || toStatus === 'CANCELLED') && updated.assignedRiderId) {
          releasedRiderId = updated.assignedRiderId;
          await releaseRiderForOrder(ctx, {
            orderId: order._id,
            riderId: updated.assignedRiderId,
            session,
            now: txNow,
          });
        }

        await recordOrderEvent(
          order._id,
          {
            type: 'STATUS_CHANGED',
            from,
            to: toStatus,
            actorId: user.id,
            actorRole: user.role,
            reason: reason ?? null,
          },
          session
        );

        committed = { order: updated, now: txNow, releasedRiderId };
      },
      { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } }
    );
  } catch (err) {
    await session.endSession();
    if (err instanceof AppError) throw err;
    if (err?.code === 112 || err?.hasErrorLabel?.('TransientTransactionError')) {
      throw new AppError(409, 'CONCURRENT_MODIFICATION', 'Concurrent update, please retry');
    }
    throw err;
  }
  await session.endSession();

  const updatedOrder = committed.order;
  const orderIdStr = String(order._id);

  if (toStatus === 'CANCELLED') {
    // Sweep any offer created concurrently with the cancellation commit, then
    // remove delayed timeout jobs for offers that were already pending.
    await cancelPendingOffersForOrder(ctx, order._id);
    for (const offer of pendingOffers) {
      await removeOfferTimeoutJob(ctx, offer._id);
    }
  }
  if ((toStatus === 'DELIVERED' || toStatus === 'CANCELLED') && committed.releasedRiderId) {
    await clearRiderActiveCache(ctx, committed.releasedRiderId, order._id);
  }
  if (toStatus === 'READY') {
    // Async dispatch ONLY: enqueue and return; matching happens in the worker.
    await enqueueDispatch(ctx, order._id, 0);
  }

  const view = await buildOrderView(ctx, updatedOrder);
  await publishOrderEvent(ctx, orderIdStr, 'status', {
    order_id: orderIdStr,
    status: toStatus,
    previous_status: from,
    payment_status: updatedOrder.paymentStatus,
    reason: reason ?? null,
    updated_at: view.updated_at,
  });
  await publishOrderEvent(ctx, orderIdStr, 'eta', {
    order_id: orderIdStr,
    status: toStatus,
    eta_seconds: view.eta_seconds,
    eta_iso: view.eta_iso,
    updated_at: new Date().toISOString(),
  });
  return view;
}
