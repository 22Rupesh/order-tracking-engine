import express from 'express';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { Order } from '../models/index.js';
import { AppError } from '../errors.js';
import { authenticate } from '../middleware/auth.js';
import { validate, wrap } from '../middleware/validate.js';
import { objectIdSchema } from '../utils/ids.js';
import { processPaymentWebhook } from '../services/paymentService.js';

const payParamsSchema = z.object({ id: objectIdSchema });

/**
 * Website-only helpers used by the bundled React demo (`client/`).
 *
 * The demo page must be able to simulate a successful payment without ever
 * shipping the webhook signing secret to the browser. This endpoint is gated
 * by `ENABLE_EVAL_ACTORS` (the same switch that exposes `/api/eval/actors`)
 * and then runs the real signed webhook pipeline server-side: HMAC-SHA256
 * signature, timestamp tolerance, idempotency event id, amount check and the
 * atomic PLACED -> ACCEPTED transaction.
 */
export function createWebDemoRouter(ctx) {
  const router = express.Router();

  const requireDemoMode = (req, res, next) => {
    if (!ctx.config.enableEvalActors) {
      next(new AppError(404, 'NOT_FOUND', 'Route not found'));
      return;
    }
    next();
  };

  router.post(
    '/pay/:id',
    requireDemoMode,
    authenticate(ctx),
    validate({ params: payParamsSchema }),
    wrap(async (req, res) => {
      const orderId = String(req.valid.params.id);
      const order = await Order.findById(orderId).lean();
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      const isOwner = String(order.customerId) === req.user.id || req.user.role === 'admin';
      if (!isOwner) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to pay for this order');
      }
      if (order.paymentStatus === 'PAID') {
        // Idempotent: a paid order is never charged again, whatever state it is in.
        res.status(200).json({
          received: true,
          duplicate: true,
          demo: true,
          order_id: orderId,
          status: order.status,
          payment_status: 'PAID',
        });
        return;
      }
      if (order.status === 'CANCELLED' || order.status === 'DELIVERED') {
        throw new AppError(
          409,
          'ORDER_NOT_PAYABLE',
          `Order is ${order.status} and can no longer be paid`
        );
      }

      // Deterministic event id => double clicks / retries are idempotent.
      const payload = JSON.stringify({
        id: `evt_demo_${orderId}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: Number(order.total) },
      });
      const rawBody = Buffer.from(payload, 'utf8');
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', ctx.config.paymentWebhookSecret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest('hex');

      const result = await processPaymentWebhook(ctx, {
        rawBody,
        signatureHeader: `t=${timestamp},v1=${signature}`,
      });
      res.status(result.statusCode).json({ ...result.body, demo: true });
    })
  );

  return router;
}
