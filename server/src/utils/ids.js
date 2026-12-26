import { z } from 'zod';

export const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

/** Zod schema for Mongo ObjectId strings (prevents CastError 500s). */
export const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, 'Invalid ObjectId');

export function isObjectId(value) {
  return typeof value === 'string' && OBJECT_ID_REGEX.test(value);
}

/**
 * Validates lat/lng pairs.
 */
export const latSchema = z.coerce.number().min(-90).max(90);
export const lngSchema = z.coerce.number().min(-180).max(180);

/** Rounds a number to 2 decimal places (money). */
export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** ISO timestamp or null. */
export function isoOrNull(date) {
  if (!date) return null;
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
