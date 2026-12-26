import express from 'express';
import { z } from 'zod';
import { Order } from '../models/index.js';
import { AppError } from '../errors.js';
import { authenticate } from '../middleware/auth.js';
import { validate, wrap } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { objectIdSchema } from '../utils/ids.js';
import { answerSupportQuestion } from '../services/supportService.js';

const askSchema = z.object({
  order_id: objectIdSchema,
  question: z.string().trim().min(1).max(1000),
});

export function createSupportRouter(ctx) {
  const router = express.Router();
  router.post(
    '/ask',
    authenticate(ctx),
    rateLimit(ctx, {
      bucket: 'support:ask',
      limit: ctx.config.rateLimitSupportPerMin,
      identify: (req) => req.user?.id || req.ip || 'anonymous',
    }),
    validate({ body: askSchema }),
    wrap(async (req, res) => {
      const { order_id: orderId, question } = req.valid.body;
      const order = await Order.findById(orderId).lean();
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      // Customers may only ask about their own orders; admins may ask about any.
      if (req.user.role === 'admin') {
        // allowed
      } else if (req.user.role === 'customer' && String(order.customerId) === req.user.id) {
        // allowed
      } else {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
      }

      const result = await answerSupportQuestion(ctx, { orderId, question });
      // Exact PRD response shape (internal `source` diagnostic is not exposed).
      res.status(200).json({
        answer: result.answer,
        order_id: result.order_id,
        status: result.status,
        delay_reason: result.delay_reason,
        eta_seconds: result.eta_seconds,
        tool_calls_used: result.tool_calls_used,
        grounded: result.grounded,
      });
    })
  );
  return router;
}
