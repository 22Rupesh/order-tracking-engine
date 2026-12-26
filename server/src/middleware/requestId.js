import { randomUUID } from 'node:crypto';

/**
 * Assigns a request id (honours an inbound X-Request-Id) and echoes it on the
 * response so error envelopes and logs can be correlated.
 */
export function requestIdMiddleware(req, res, next) {
  const inbound = req.get('x-request-id');
  req.id = inbound ? String(inbound).slice(0, 128) : randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
}
