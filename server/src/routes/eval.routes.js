import express from 'express';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { validate, wrap } from '../middleware/validate.js';
import { latSchema, lngSchema } from '../utils/ids.js';
import { seedEvalActors, DEFAULT_NEAR } from '../services/evalService.js';

const evalActorsSchema = z.object({
  riders: z.coerce.number().int().min(0).max(500).default(1),
  restaurants: z.coerce.number().int().min(0).max(200).default(1),
  customers: z.coerce.number().int().min(0).max(1000).default(1),
  near: z
    .object({
      lat: latSchema,
      lng: lngSchema,
    })
    .optional(),
  rider_capacity: z.coerce.number().int().min(1).max(20).optional(),
});

/**
 * Evaluation-only actor seeding hook. Public ONLY when ENABLE_EVAL_ACTORS=true;
 * otherwise every request returns a 404 in the canonical error envelope.
 */
export function createEvalRouter(ctx) {
  const router = express.Router();
  router.post(
    '/actors',
    (req, res, next) => {
      if (!ctx.config.enableEvalActors) {
        next(new AppError(404, 'NOT_FOUND', 'Route not found'));
        return;
      }
      next();
    },
    validate({ body: evalActorsSchema }),
    wrap(async (req, res) => {
      const body = req.valid.body;
      const result = await seedEvalActors(ctx, {
        riders: body.riders,
        restaurants: body.restaurants,
        customers: body.customers,
        near: body.near ?? DEFAULT_NEAR,
        rider_capacity: body.rider_capacity,
      });
      res.status(201).json(result);
    })
  );
  return router;
}
