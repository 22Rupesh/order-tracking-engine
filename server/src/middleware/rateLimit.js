import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';

// Sliding-window log in Redis. ZREMRANGEBYSCORE drops entries older than the
// window, ZCARD counts the rest, and a new unique member is added when allowed.
// Returns { allowed, remaining, retryAfterSeconds }.
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, window + 1000)
  return {1, limit - count - 1, 0}
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local retry = window
if oldest[2] then
  retry = tonumber(oldest[2]) + window - now
end
local retrySeconds = math.ceil(retry / 1000)
if retrySeconds < 1 then retrySeconds = 1 end
return {0, 0, retrySeconds}
`;

export const RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Applies a Redis-backed sliding-window rate limit.
 *
 * @param {{
 *   redis: import('ioredis').default,
 *   config: ReturnType<import('../config/env.js').loadConfig>,
 * }} ctx
 * @param {{
 *   bucket: string,
 *   limit: number,
 *   windowMs?: number,
 *   identify: (req: any) => string,
 * }} opts
 */
export function rateLimit(ctx, opts) {
  const windowMs = opts.windowMs ?? ctx.config.rateLimitWindowMs ?? RATE_LIMIT_WINDOW_MS;
  return async (req, res, next) => {
    if (!ctx.config.rateLimitEnabled) {
      next();
      return;
    }
    const limit = opts.limit;
    if (!Number.isFinite(limit) || limit <= 0) {
      next();
      return;
    }
    let identity;
    try {
      identity = String(opts.identify(req) || req.ip || 'anonymous');
    } catch {
      identity = String(req.ip || 'anonymous');
    }
    const key = `ratelimit:${ctx.config.queuePrefix}:${opts.bucket}:${identity}`;
    const now = Date.now();
    try {
      const result = await ctx.redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        key,
        String(now),
        String(windowMs),
        String(limit),
        `${now}:${randomUUID()}`
      );
      const allowed = Number(result?.[0]) === 1;
      const remaining = Number(result?.[1] ?? 0);
      const retryAfter = Number(result?.[2] ?? Math.ceil(windowMs / 1000));
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
      res.setHeader('RateLimit-Reset', String(retryAfter));
      if (!allowed) {
        res.setHeader('Retry-After', String(retryAfter));
        next(
          new AppError(429, 'RATE_LIMITED', 'Too many requests, please slow down', {
            retry_after_seconds: retryAfter,
          })
        );
        return;
      }
      next();
    } catch (err) {
      // Fail-open: rate limiting must never take the API down if Redis hiccups.
      if (ctx.config.nodeEnv !== 'test') {
        console.error('[rateLimit] redis error, failing open:', err.message);
      }
      next();
    }
  };
}
