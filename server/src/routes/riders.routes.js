import express from 'express';
import { z } from 'zod';
import { Offer, User } from '../models/index.js';
import { AppError } from '../errors.js';
import { authenticate } from '../middleware/auth.js';
import { validate, wrap } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { objectIdSchema, latSchema, lngSchema } from '../utils/ids.js';
import { ingestLocation } from '../services/locationService.js';
import { acceptOffer } from '../services/dispatchService.js';

const riderParamsSchema = z.object({ id: objectIdSchema });
const acceptParamsSchema = z.object({ id: objectIdSchema, offerId: objectIdSchema });
const locationBodySchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  heading: z.coerce.number().min(0).max(360).optional(),
  speed_kmh: z.coerce.number().min(0).max(250).optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

function riderSelfOrAdmin(req, riderId) {
  if (req.user.role === 'admin') return;
  if (req.user.role === 'rider' && req.user.id === String(riderId)) return;
  throw new AppError(403, 'FORBIDDEN', 'Rider can only access their own resources');
}

export function createRidersRouter(ctx) {
  const router = express.Router();

  // 5s location pings: hot path is a single Redis pipeline; Mongo is updated in batches.
  router.post(
    '/:id/location',
    authenticate(ctx),
    rateLimit(ctx, {
      bucket: 'riders:location',
      limit: ctx.config.rateLimitLocationPerMin,
      identify: (req) => req.user?.id || req.ip || 'anonymous',
    }),
    validate({ params: riderParamsSchema, body: locationBodySchema }),
    wrap(async (req, res) => {
      const { id } = req.valid.params;
      riderSelfOrAdmin(req, id);
      if (req.user.role === 'admin') {
        const exists = await User.exists({ _id: id, role: 'rider' });
        if (!exists) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
      }
      const result = await ingestLocation(ctx, id, req.valid.body);
      res.status(200).json({
        ok: true,
        rider_id: result.rider_id,
        lat: result.lat,
        lng: result.lng,
        heading: result.heading,
        speed_kmh: result.speed_kmh,
        updated_at: result.updated_at,
        online: result.online,
      });
    })
  );

  // Only PENDING, non-expired offers are returned.
  router.get(
    '/:id/offers',
    authenticate(ctx),
    validate({ params: riderParamsSchema }),
    wrap(async (req, res) => {
      const { id } = req.valid.params;
      riderSelfOrAdmin(req, id);
      if (req.user.role === 'admin') {
        const exists = await User.exists({ _id: id, role: 'rider' });
        if (!exists) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
      }
      const offers = await Offer.find({
        riderId: id,
        status: 'PENDING',
        expiresAt: { $gt: new Date() },
      })
        .sort({ createdAt: 1 })
        .lean();
      res.status(200).json({
        offers: offers.map((o) => ({
          offer_id: String(o._id),
          order_id: String(o.orderId),
          expires_at: new Date(o.expiresAt).toISOString(),
          distance_km: o.distanceKm === null || o.distanceKm === undefined ? null : Number(o.distanceKm),
          batched: Boolean(o.batched),
        })),
      });
    })
  );

  router.post(
    '/:id/offers/:offerId/accept',
    authenticate(ctx),
    validate({ params: acceptParamsSchema }),
    wrap(async (req, res) => {
      const { id, offerId } = req.valid.params;
      riderSelfOrAdmin(req, id);
      const result = await acceptOffer(ctx, { riderId: id, offerId });
      res.status(200).json(result);
    })
  );

  return router;
}
