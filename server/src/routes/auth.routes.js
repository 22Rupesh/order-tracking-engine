import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { User } from '../models/index.js';
import { AppError } from '../errors.js';
import { signToken } from '../middleware/auth.js';
import { validate, wrap } from '../middleware/validate.js';
import { rateLimit } from '../middleware/rateLimit.js';

const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(6).max(200),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  name: z.string().trim().min(1).max(100).optional(),
  capacity: z.coerce.number().int().min(1).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(1).max(200),
});

function publicUser(user) {
  return { id: String(user._id), role: user.role, email: user.email };
}

export function createAuthRouter(ctx) {
  const router = express.Router();

  router.post(
    '/register',
    rateLimit(ctx, {
      bucket: 'auth:register',
      limit: ctx.config.rateLimitAuthPerMin,
      identify: (req) => req.ip || 'ip',
    }),
    validate({ body: registerSchema }),
    wrap(async (req, res) => {
      const { email, password, role, name, capacity } = req.valid.body;
      const existing = await User.findOne({ email }).lean();
      if (existing) {
        throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
      }
      const passwordHash = await bcrypt.hash(password, 10);
      let user;
      try {
        user = await User.create({
          email,
          passwordHash,
          role,
          name: name || email.split('@')[0],
          capacity: role === 'rider' ? capacity ?? ctx.config.defaultRiderCapacity : 0,
          isOnline: false,
          activeOrderCount: 0,
        });
      } catch (err) {
        if (err?.code === 11000) {
          throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
        }
        throw err;
      }
      const token = signToken(user, ctx.config);
      res.status(201).json({ user: publicUser(user), token });
    })
  );

  router.post(
    '/login',
    rateLimit(ctx, {
      bucket: 'auth:login',
      limit: ctx.config.rateLimitAuthPerMin,
      identify: (req) => req.ip || 'ip',
    }),
    validate({ body: loginSchema }),
    wrap(async (req, res) => {
      const { email, password } = req.valid.body;
      const user = await User.findOne({ email });
      const ok = user ? await bcrypt.compare(password, user.passwordHash) : false;
      if (!ok) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
      const token = signToken(user, ctx.config);
      res.status(200).json({ user: publicUser(user), token });
    })
  );

  return router;
}
