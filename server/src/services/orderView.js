import { OrderEvent, Restaurant, User } from '../models/index.js';
import { computeEta } from './etaService.js';
import { isoOrNull } from '../utils/ids.js';
import { serializeEvent } from './trackingService.js';

/**
 * Parses the Redis rider:meta:<id> hash into a normalized location object.
 * @param {Record<string, string> | null | undefined} hash
 */
export function parseRiderMeta(hash) {
  if (!hash || hash.lat === undefined || hash.lat === '') return null;
  const lat = Number(hash.lat);
  const lng = Number(hash.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const updatedAtMs = Number(hash.updatedAt || 0);
  return {
    lat,
    lng,
    heading: hash.heading === undefined || hash.heading === '' ? null : Number(hash.heading),
    speed_kmh: Number(hash.speed ?? 0) || 0,
    updated_at: updatedAtMs ? new Date(updatedAtMs).toISOString() : null,
    updated_at_ms: updatedAtMs,
  };
}

/**
 * Reads a rider's hot-path location from Redis; optional DB fallback.
 * @param {{ redis: import('ioredis').default }} ctx
 * @param {string} riderId
 * @param {{ fallbackToDb?: boolean }} [opts]
 */
export async function getRiderLocation(ctx, riderId, { fallbackToDb = false } = {}) {
  const hash = await ctx.redis.hgetall(`rider:meta:${String(riderId)}`);
  const parsed = parseRiderMeta(hash);
  if (parsed) return parsed;
  if (!fallbackToDb) return null;
  const rider = await User.findById(riderId).lean();
  const loc = rider?.lastLocation;
  if (!loc || loc.lat === null || loc.lat === undefined) return null;
  return {
    lat: Number(loc.lat),
    lng: Number(loc.lng),
    heading: loc.heading ?? null,
    speed_kmh: Number(loc.speedKmh ?? 0) || 0,
    updated_at: isoOrNull(loc.updatedAt),
    updated_at_ms: loc.updatedAt ? new Date(loc.updatedAt).getTime() : 0,
  };
}

/**
 * Builds the canonical Order API representation.
 * Always includes top-level string `id`, `status`, and numeric `total`.
 *
 * @param {{ redis: import('ioredis').default, config: ReturnType<import('../config/env.js').loadConfig> }} ctx
 * @param {any} order Mongoose doc or lean object
 * @param {{
 *   includeEvents?: boolean,
 *   restaurant?: any,
 *   riderLoc?: any,
 *   now?: number,
 * }} [opts]
 */
export async function buildOrderView(ctx, order, opts = {}) {
  const includeEvents = opts.includeEvents !== false;
  const now = opts.now ?? Date.now();
  const restaurant =
    opts.restaurant !== undefined
      ? opts.restaurant
      : await Restaurant.findById(order.restaurantId).lean();

  let riderLoc;
  if (opts.riderLoc !== undefined) {
    riderLoc = opts.riderLoc;
  } else if (order.assignedRiderId) {
    riderLoc = await getRiderLocation(ctx, String(order.assignedRiderId), { fallbackToDb: true });
  } else {
    riderLoc = null;
  }

  const eta = computeEta({
    order,
    restaurant,
    riderLoc,
    now,
    baseSpeedKmh: ctx.config.baseSpeedKmh,
  });

  let events = [];
  if (includeEvents) {
    const evs = await OrderEvent.find({ orderId: order._id }).sort({ createdAt: 1 }).lean();
    events = evs.map(serializeEvent);
  }

  const dropoff = {
    lat: Number(order.dropoff?.lat),
    lng: Number(order.dropoff?.lng),
    text: order.dropoff?.text ?? '',
  };

  return {
    id: String(order._id),
    customer_id: String(order.customerId),
    restaurant_id: String(order.restaurantId),
    status: order.status,
    payment_status: order.paymentStatus,
    items: (order.items || []).map((it) => ({
      name: it.name,
      price: Number(it.price),
      qty: Number(it.qty),
    })),
    subtotal: Number(order.subtotal),
    delivery_fee: Number(order.deliveryFee),
    surge_multiplier: Number(order.surgeMultiplier ?? 1),
    total: Number(order.total),
    assigned_rider_id: order.assignedRiderId ? String(order.assignedRiderId) : null,
    assigned_at: isoOrNull(order.assignedAt),
    batch_group_id: order.batchGroupId ?? null,
    dropoff,
    delivery_address: dropoff,
    eta_seconds: eta.eta_seconds,
    eta_iso: eta.eta_iso,
    distance_km: eta.distance_km,
    rider_location: riderLoc
      ? {
          lat: riderLoc.lat,
          lng: riderLoc.lng,
          heading: riderLoc.heading ?? null,
          speed_kmh: riderLoc.speed_kmh ?? 0,
          updated_at: riderLoc.updated_at ?? null,
        }
      : null,
    dispatch_attempt: order.dispatchAttempt ?? 0,
    accepted_at: isoOrNull(order.acceptedAt),
    ready_at: isoOrNull(order.readyAt),
    picked_up_at: isoOrNull(order.pickedUpAt),
    delivered_at: isoOrNull(order.deliveredAt),
    cancelled_at: isoOrNull(order.cancelledAt),
    paid_at: isoOrNull(order.paidAt),
    cancel_reason: order.cancelReason ?? null,
    events,
    created_at: isoOrNull(order.createdAt),
    updated_at: isoOrNull(order.updatedAt),
  };
}

/**
 * Lightweight snapshot for the SSE `snapshot` event.
 */
export async function buildTrackingSnapshot(ctx, order) {
  return buildOrderView(ctx, order, { includeEvents: false });
}
