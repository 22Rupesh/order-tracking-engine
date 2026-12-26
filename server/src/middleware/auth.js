import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';
import { AppError } from '../errors.js';
import { isObjectId } from '../utils/ids.js';

export const JWT_ALGORITHM = 'HS256';

/**
 * Signs an HS256 JWT with `sub` and `role` claims.
 * @param {{ _id?: any, id?: string, role: string }} user
 * @param {ReturnType<import('../config/env.js').loadConfig>} config
 */
export function signToken(user, config) {
  const sub = String(user._id ?? user.id);
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    algorithm: JWT_ALGORITHM,
    subject: sub,
    expiresIn: config.jwtExpiresIn,
  });
}

/**
 * Verifies an HS256 JWT and returns its normalized payload.
 * @param {string} token
 * @param {{ jwtSecret: string }} config
 */
export function verifyToken(token, config) {
  return jwt.verify(token, config.jwtSecret, { algorithms: [JWT_ALGORITHM] });
}

function extractToken(req, { allowQueryToken = false } = {}) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match) return match[1].trim();
  if (allowQueryToken) {
    const raw = req.query?.token;
    const q = Array.isArray(raw) ? raw[0] : raw;
    if (typeof q === 'string' && q.length > 0) return q;
  }
  return null;
}

/**
 * JWT authentication middleware. Loads the user from MongoDB so role changes
 * and capacity are always fresh.
 * @param {{ config: ReturnType<import('../config/env.js').loadConfig> }} ctx
 * @param {{ allowQueryToken?: boolean }} [opts]
 */
export function authenticate(ctx, opts = {}) {
  return async (req, res, next) => {
    try {
      const token = extractToken(req, opts);
      if (!token) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      let payload;
      try {
        payload = verifyToken(token, ctx.config);
      } catch {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token');
      }
      if (!payload || typeof payload.sub !== 'string' || !isObjectId(payload.sub)) {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token');
      }
      const user = await User.findById(payload.sub)
        .select('_id role email name capacity restaurantId isOnline activeOrderCount activeOrderIds lastLocation')
        .lean();
      if (!user) {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token');
      }
      req.user = {
        id: String(user._id),
        sub: String(user._id),
        role: user.role,
        email: user.email,
        name: user.name,
        capacity: user.capacity,
        restaurantId: user.restaurantId ? String(user.restaurantId) : null,
        isOnline: user.isOnline,
        activeOrderCount: user.activeOrderCount,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Role gate; must run after authenticate().
 * @param {...string} roles
 */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(new AppError(403, 'FORBIDDEN', 'Your role is not allowed to perform this action'));
      return;
    }
    next();
  };
}

/**
 * Role helper for mixed-role routes where ownership decides.
 * @param {string} role
 */
export function hasRole(req, ...roles) {
  return Boolean(req.user && roles.includes(req.user.role));
}
