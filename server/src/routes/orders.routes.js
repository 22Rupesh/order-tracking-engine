import express from 'express';
import { z } from 'zod';
import { Order } from '../models/index.js';
import { AppError } from '../errors.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validate, wrap } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { objectIdSchema, latSchema, lngSchema } from '../utils/ids.js';
import { buildOrderView } from '../services/orderView.js';
import {
  createOrderIdempotent,
  transitionOrder,
  assertCanViewOrder,
} from '../services/orderService.js';
import { ORDER_STATUSES } from '../models/Order.js';

const createOrderSchema = z.object({
  restaurant_id: objectIdSchema,
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(160),
        price: z.number().finite().min(0).max(1000000).optional(),
        qty: z.number().int().min(1).max(200).default(1),
      })
    )
    .min(1)
    .max(100),
  delivery_address: z
    .object({
      lat: latSchema.optional(),
      lng: lngSchema.optional(),
      text: z.string().max(500).optional(),
    })
    .optional(),
  dropoff: z
    .object({
      lat: latSchema.optional(),
      lng: lngSchema.optional(),
      text: z.string().max(500).optional(),
    })
    .optional(),
});

const statusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().max(300).optional(),
});

const idParamsSchema = z.object({ id: objectIdSchema });

function requireIdempotencyHeader(req, res, next) {
  const key = req.get('idempotency-key');
  if (!key || !String(key).trim()) {
    next(new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required'));
    return;
  }
  next();
}

export function createOrdersRouter(ctx) {
  const router = express.Router();

  router.post(
    '/',
    authenticate(ctx),
    requireRole('customer', 'admin'),
    rateLimit(ctx, {
      bucket: 'orders:create',
      limit: ctx.config.rateLimitOrdersPerMin,
      identify: (req) => req.user?.id || req.ip || 'anonymous',
    }),
    requireIdempotencyHeader,
    validate({ body: createOrderSchema }),
    wrap(async (req, res) => {
      const result = await createOrderIdempotent(ctx, {
        user: req.user,
        body: req.valid.body,
        idempotencyKey: req.get('idempotency-key'),
      });
      if (result.replay) res.setHeader('X-Idempotent-Replay', 'true');
      res.status(result.statusCode).json(result.body);
    })
  );

  router.get(
    '/:id',
    authenticate(ctx),
    validate({ params: idParamsSchema }),
    wrap(async (req, res) => {
      const order = await Order.findById(req.valid.params.id);
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      assertCanViewOrder(req.user, order);
      const view = await buildOrderView(ctx, order);
      res.status(200).json(view);
    })
  );

  router.post(
    '/:id/status',
    authenticate(ctx),
    validate({ params: idParamsSchema, body: statusSchema }),
    wrap(async (req, res) => {
      const view = await transitionOrder(ctx, {
        user: req.user,
        orderId: req.valid.params.id,
        toStatus: req.valid.body.status,
        reason: req.valid.body.reason,
      });
      res.status(200).json(view);
    })
  );

  return router;
}
