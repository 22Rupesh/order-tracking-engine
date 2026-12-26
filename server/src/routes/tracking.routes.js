import express from 'express';
import { z } from 'zod';
import { Order } from '../models/index.js';
import { AppError } from '../errors.js';
import { authenticate } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { objectIdSchema } from '../utils/ids.js';
import { buildTrackingSnapshot } from '../services/orderView.js';
import { assertCanViewOrder } from '../services/orderService.js';
import { trackChannel } from '../services/trackingService.js';

const paramsSchema = z.object({ id: objectIdSchema });

/**
 * SSE live tracking gateway (M5).
 *  - Auth via Authorization: Bearer OR ?token=<jwt>
 *  - Dedicated Redis subscriber connection per stream
 *  - Initial `snapshot` event, then status/location/eta/assignment via Pub/Sub
 *  - Monotonic SSE event ids and `: keepalive` comments every 15s
 *  - Cleans up Redis subscription + timers on disconnect
 */
export function createTrackingRouter(ctx) {
  const router = express.Router();

  router.get(
    '/:id/track',
    authenticate(ctx, { allowQueryToken: true }),
    validate({ params: paramsSchema }),
    async (req, res, next) => {
      let sub = null;
      let keepaliveTimer = null;
      let closed = false;
      let seq = 0;
      let ready = false;
      const buffered = [];
      const orderId = String(req.valid.params.id);
      const channel = trackChannel(orderId);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (sub) {
          const s = sub;
          sub = null;
          s.removeAllListeners('message');
          Promise.resolve(s.unsubscribe(channel).catch(() => {}))
            .then(() => {
              try {
                s.disconnect();
              } catch {
                /* ignore */
              }
            })
            .catch(() => {});
        }
      };

      try {
        const order = await Order.findById(orderId);
        if (!order) {
          next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
          return;
        }
        assertCanViewOrder(req.user, order);

        // Subscribe BEFORE sending the snapshot so no event is missed in between.
        sub = ctx.redis.duplicate();
        sub.on('error', () => {});
        const writeEvent = (event, data) => {
          if (closed || res.writableEnded) return;
          seq += 1;
          res.write(`id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const flushBuffered = () => {
          ready = true;
          while (buffered.length > 0) {
            const ev = buffered.shift();
            writeEvent(ev.event, ev.data);
          }
        };
        sub.on('message', (_channel, message) => {
          if (closed) return;
          let parsed;
          try {
            parsed = JSON.parse(message);
          } catch {
            return;
          }
          if (!parsed || typeof parsed.event !== 'string') return;
          if (!ready) {
            buffered.push(parsed);
            return;
          }
          writeEvent(parsed.event, parsed.data);
        });
        await sub.subscribe(channel);
        if (closed) {
          cleanup();
          return;
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        if (res.socket) {
          res.socket.setNoDelay?.(true);
          res.socket.setKeepAlive?.(true);
        }

        const snapshot = await buildTrackingSnapshot(ctx, order);
        writeEvent('snapshot', snapshot);
        flushBuffered();

        const keepaliveMs = Math.max(50, Number(ctx.config.sseKeepaliveMs) || 15000);
        keepaliveTimer = setInterval(() => {
          if (closed || res.writableEnded) {
            cleanup();
            return;
          }
          res.write(': keepalive\n\n');
        }, keepaliveMs);
        keepaliveTimer.unref?.();

        // Only react to response close/abort; IncomingMessage close semantics vary by Node version.
        res.on('close', cleanup);
        req.on('error', cleanup);
        req.on('aborted', cleanup);
        res.on('error', cleanup);
      } catch (err) {
        cleanup();
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
        } else {
          next(err);
        }
      }
    }
  );

  return router;
}
