import express from 'express';
import { wrap } from '../middleware/validate.js';
import { processPaymentWebhook } from '../services/paymentService.js';

/**
 * Raw-body webhook router. `express.raw` captures the exact bytes BEFORE any
 * JSON parsing so HMAC-SHA256 verification is over unmodified bytes.
 */
export function createPaymentsRouter(ctx) {
  const router = express.Router();
  router.post(
    '/webhook',
    express.raw({ type: () => true, limit: '1mb' }),
    wrap(async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.isBuffer(req.rawBody)
          ? req.rawBody
          : Buffer.alloc(0);
      const result = await processPaymentWebhook(ctx, {
        rawBody,
        signatureHeader: req.get('x-signature'),
      });
      res.status(result.statusCode).json(result.body);
    })
  );
  return router;
}
