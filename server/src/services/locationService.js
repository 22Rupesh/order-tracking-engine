import { Restaurant, Order, Offer, User, RiderLocationLog, OrderEvent } from '../models/index.js';
import { geohash } from '../utils/geohash.js';
import { parseRiderMeta } from './orderView.js';
import { computeEta } from './etaService.js';
import { publishOrderEvent } from './trackingService.js';
import { BOUNDED_JOB_OPTS } from '../queue.js';

export const REDIS_KEYS = {
  geo: 'riders:geo',
  lastSeen: 'riders:last_seen',
  online: 'riders:online',
  dirty: 'riders:dirty',
  riderMeta: (id) => `rider:meta:${String(id)}`,
  riderActive: (id) => `rider:active:${String(id)}`,
};

// Atomically removes a rider from the hot-path indexes ONLY if their heartbeat
// is still stale at execution time (prevents racing a fresh 5s ping).
const REMOVE_STALE_LUA = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score or tonumber(score) > tonumber(ARGV[2]) then
  return 0
end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('SREM', KEYS[3], ARGV[1])
redis.call('DEL', KEYS[4])
return 1
`;

/**
 * Hot-path location ingestion: one Redis pipeline per ping.
 * GEOADD + HSET meta + ZADD heartbeat + SADD dirty + SADD online.
 * Throttled SSE broadcasts go through Pub/Sub; MongoDB writes are deferred.
 *
 * @param {{ redis: import('ioredis').default, config: ReturnType<import('../config/env.js').loadConfig> }} ctx
 * @param {string} riderId
 * @param {{ lat: number, lng: number, heading?: number, speed_kmh?: number }} payload
 */
export async function ingestLocation(ctx, riderId, payload) {
  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  const heading = payload.heading === undefined || payload.heading === null ? 0 : Number(payload.heading);
  const speed = payload.speed_kmh === undefined ? 0 : Number(payload.speed_kmh);
  const nowMs = Date.now();
  const updatedAtIso = new Date(nowMs).toISOString();
  const rid = String(riderId);

  const pipe = ctx.redis.pipeline();
  pipe.geoadd(REDIS_KEYS.geo, lng, lat, rid);
  pipe.hset(REDIS_KEYS.riderMeta(rid), {
    lat: String(lat),
    lng: String(lng),
    heading: String(heading),
    speed: String(speed),
    updatedAt: String(nowMs),
  });
  pipe.zadd(REDIS_KEYS.lastSeen, nowMs, rid);
  pipe.sadd(REDIS_KEYS.dirty, rid);
  pipe.sadd(REDIS_KEYS.online, rid);
  const results = await pipe.exec();
  const onlineAdded = Number(results?.[4]?.[1] ?? 0) === 1;

  // One-time DB write only on offline -> online transition (not every ping).
  if (onlineAdded) {
    await User.updateOne({ _id: rid, isOnline: false }, { $set: { isOnline: true } });
  }

  // Throttled live tracking fan-out for orders assigned to this rider.
  const realtime = await broadcastRiderLocation(ctx, rid, {
    lat,
    lng,
    heading,
    speed_kmh: speed,
    updated_at: updatedAtIso,
  });

  return {
    rider_id: rid,
    lat,
    lng,
    heading,
    speed_kmh: speed,
    updated_at: updatedAtIso,
    online: true,
    db_online_updated: onlineAdded,
    tracked_orders: realtime,
  };
}

/**
 * Publishes location + ETA events for the rider's active orders, throttled to
 * at most one broadcast per throttle window per order.
 */
async function broadcastRiderLocation(ctx, riderId, riderLoc) {
  const throttleMs = Number(ctx.config.sseLocationThrottleMs ?? 2000);
  let activeIds;
  try {
    activeIds = await ctx.redis.smembers(REDIS_KEYS.riderActive(riderId));
  } catch {
    return 0;
  }
  if (!activeIds || activeIds.length === 0) return 0;

  const orders = await Order.find({
    _id: { $in: activeIds },
    assignedRiderId: riderId,
    status: { $in: ['READY', 'PICKED_UP'] },
  }).lean();
  if (orders.length === 0) return 0;

  let published = 0;
  for (const order of orders) {
    const orderId = String(order._id);
    if (throttleMs > 0) {
      const ok = await ctx.redis.set(
        `sse:loc:throttle:${orderId}`,
        '1',
        'PX',
        throttleMs,
        'NX'
      );
      if (ok !== 'OK') continue;
    }
    const restaurant = await Restaurant.findById(order.restaurantId).lean();
    const eta = computeEta({
      order,
      restaurant,
      riderLoc,
      now: Date.now(),
      baseSpeedKmh: ctx.config.baseSpeedKmh,
    });
    const locationData = {
      order_id: orderId,
      rider_id: riderId,
      lat: riderLoc.lat,
      lng: riderLoc.lng,
      heading: riderLoc.heading,
      speed_kmh: riderLoc.speed_kmh,
      updated_at: riderLoc.updated_at,
      status: order.status,
      eta_seconds: eta.eta_seconds,
      eta_iso: eta.eta_iso,
    };
    await publishOrderEvent(ctx, orderId, 'location', locationData);
    await publishOrderEvent(ctx, orderId, 'eta', {
      order_id: orderId,
      rider_id: riderId,
      status: order.status,
      eta_seconds: eta.eta_seconds,
      eta_iso: eta.eta_iso,
      distance_km: eta.distance_km,
      speed_kmh: eta.speed_kmh,
      updated_at: riderLoc.updated_at,
    });
    published += 1;
  }
  return published;
}

/**
 * Batched MongoDB flush driven by the `loc-flusher` maintenance job.
 * Pops dirty rider IDs and performs one unordered bulkWrite for all riders
 * plus sampled RiderLocationLog inserts (7-day TTL).
 */
export async function flushDirtyLocations(ctx, { batchSize = 500, maxBatches = 5 } = {}) {
  let flushRiders = 0;
  let flushLogs = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const ids = await ctx.redis.spop(REDIS_KEYS.dirty, batchSize);
    const list = Array.isArray(ids) ? ids : ids ? [ids] : [];
    if (list.length === 0) break;

    const pipe = ctx.redis.pipeline();
    for (const id of list) pipe.hgetall(REDIS_KEYS.riderMeta(id));
    const results = await pipe.exec();
    const bulkOps = [];
    const logs = [];
    const recordedAt = new Date();
    for (let i = 0; i < list.length; i += 1) {
      const hash = results?.[i]?.[1];
      const parsed = parseRiderMeta(hash);
      if (!parsed) continue;
      const id = list[i];
      bulkOps.push({
        updateOne: {
          filter: { _id: id },
          update: {
            $set: {
              lastLocation: {
                lat: parsed.lat,
                lng: parsed.lng,
                heading: parsed.heading,
                speedKmh: parsed.speed_kmh,
                updatedAt: parsed.updated_at_ms ? new Date(parsed.updated_at_ms) : recordedAt,
              },
            },
          },
        },
      });
      logs.push({
        riderId: id,
        location: { type: 'Point', coordinates: [parsed.lng, parsed.lat] },
        lat: parsed.lat,
        lng: parsed.lng,
        heading: parsed.heading,
        speedKmh: parsed.speed_kmh,
        recordedAt,
      });
    }
    if (bulkOps.length > 0) {
      await User.bulkWrite(bulkOps, { ordered: false });
      await RiderLocationLog.insertMany(logs, { ordered: true });
      flushRiders += bulkOps.length;
      flushLogs += logs.length;
    }
    if (list.length < batchSize) break;
  }
  return { riders_flushed: flushRiders, logs_flushed: flushLogs };
}

/**
 * 60s offline sweeper:
 *  - atomically evicts stale riders from GEO / last_seen / online / meta
 *  - marks User.isOnline = false
 *  - expires PENDING offers for those riders and re-enqueues dispatch
 *  - emits `rider_offline` on tracking channels of already-assigned orders
 */
export async function sweepOfflineRiders(ctx, { now = Date.now() } = {}) {
  const cutoff = now - ctx.config.riderOfflineMs;
  const stale = await ctx.redis.zrangebyscore(REDIS_KEYS.lastSeen, '-inf', cutoff, 'LIMIT', 0, 500);
  const removed = [];
  for (const riderId of stale) {
    const evicted = await ctx.redis.eval(
      REMOVE_STALE_LUA,
      4,
      REDIS_KEYS.lastSeen,
      REDIS_KEYS.geo,
      REDIS_KEYS.online,
      REDIS_KEYS.riderMeta(riderId),
      riderId,
      String(cutoff)
    );
    if (Number(evicted) === 1) removed.push(riderId);
  }
  if (removed.length === 0) {
    return { removed_rider_ids: [], expired_offers: 0, notified_orders: 0 };
  }

  await User.updateMany({ _id: { $in: removed }, isOnline: true }, { $set: { isOnline: false } });

  // 1) Expire PENDING offers belonging to offline riders and re-dispatch.
  const pendingOffers = await Offer.find({ riderId: { $in: removed }, status: 'PENDING' }).lean();
  let expiredOffers = 0;
  for (const offer of pendingOffers) {
    const expired = await Offer.findOneAndUpdate(
      { _id: offer._id, status: 'PENDING' },
      { $set: { status: 'EXPIRED', respondedAt: new Date(now) } },
      { new: true }
    );
    if (!expired) continue;
    expiredOffers += 1;
    const order = await Order.findById(expired.orderId).lean();
    if (!order) continue;
    await Order.updateOne(
      { _id: order._id, status: 'READY', assignedRiderId: null },
      { $addToSet: { excludedRiderIds: expired.riderId } }
    );
    await OrderEvent.create({
      orderId: order._id,
      type: 'OFFER_EXPIRED',
      reason: 'RIDER_OFFLINE',
      metadata: { offerId: String(expired._id), riderId: String(expired.riderId) },
    });
    await publishOrderEvent(ctx, order._id, 'offer_expired', {
      order_id: String(order._id),
      offer_id: String(expired._id),
      rider_id: String(expired.riderId),
      reason: 'RIDER_OFFLINE',
    });
    try {
      const job = await ctx.queues.offerTimeout.getJob(`offer-timeout-${expired._id}`);
      if (job) await job.remove();
    } catch {
      /* best effort */
    }
    if (order.status === 'READY' && !order.assignedRiderId) {
      const nextAttempt = (order.dispatchAttempt ?? 0) + 1;
      await ctx.queues.dispatch.add(
        'dispatch',
        { orderId: String(order._id), attempt: nextAttempt },
        {
          ...BOUNDED_JOB_OPTS,
          attempts: 3,
          backoff: { type: 'exponential', delay: 500 },
          jobId: `dispatch-${order._id}-offline-${expired._id}`,
        }
      );
    }
  }

  // 2) Notify tracking streams for orders already assigned to offline riders.
  //    We never silently unassign after assignment/pickup.
  const assignedOrders = await Order.find({
    assignedRiderId: { $in: removed },
    status: { $in: ['READY', 'PICKED_UP'] },
  }).lean();
  for (const order of assignedOrders) {
    await OrderEvent.create({
      orderId: order._id,
      type: 'RIDER_OFFLINE',
      metadata: { riderId: String(order.assignedRiderId), status: order.status },
    });
    await publishOrderEvent(ctx, order._id, 'rider_offline', {
      order_id: String(order._id),
      rider_id: String(order.assignedRiderId),
      status: order.status,
      code: 'RIDER_OFFLINE',
      message: 'The assigned rider has gone offline; support has been notified.',
    });
  }

  return {
    removed_rider_ids: removed,
    expired_offers: expiredOffers,
    notified_orders: assignedOrders.length,
  };
}

/**
 * Reads the current surge multiplier for a coordinate from Redis.
 * @param {{ redis: import('ioredis').default, config: { surgeMaxMultiplier: number } }} ctx
 */
export async function getZoneSurge(ctx, lat, lng) {
  const zone = geohash(lat, lng, 5);
  const raw = await ctx.redis.get(`surge:zone:${zone}`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, ctx.config.surgeMaxMultiplier ?? 2);
}

/**
 * B2 Surge calculator: every 10s computes demand/supply per geohash5 cell.
 *  - demand = active orders (PLACED/ACCEPTED/READY/PICKED_UP) by restaurant zone
 *  - supply = online riders (fresh heartbeat) by current rider zone
 *  - multiplier = clamp(1 + (demand / max(supply, 1) - 1) * 0.25, 1.0, max)
 */
export async function computeSurge(ctx, { now = Date.now() } = {}) {
  const activeOrders = await Order.find({
    status: { $in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] },
  })
    .select('restaurantId')
    .lean();
  const restaurantIds = [...new Set(activeOrders.map((o) => String(o.restaurantId)))];
  const restaurants = await Restaurant.find({ _id: { $in: restaurantIds } })
    .select('location')
    .lean();
  const restLocById = new Map();
  for (const r of restaurants) {
    const coords = r.location?.coordinates;
    if (Array.isArray(coords) && coords.length === 2) {
      restLocById.set(String(r._id), { lat: Number(coords[1]), lng: Number(coords[0]) });
    }
  }
  const demandByZone = new Map();
  for (const order of activeOrders) {
    const loc = restLocById.get(String(order.restaurantId));
    if (!loc) continue;
    const zone = geohash(loc.lat, loc.lng, 5);
    demandByZone.set(zone, (demandByZone.get(zone) || 0) + 1);
  }

  const onlineRiderIds = await ctx.redis.smembers(REDIS_KEYS.online);
  const supplyByZone = new Map();
  if (onlineRiderIds.length > 0) {
    const pipe = ctx.redis.pipeline();
    for (const id of onlineRiderIds) pipe.hgetall(REDIS_KEYS.riderMeta(id));
    const results = await pipe.exec();
    const cutoff = now - ctx.config.riderOfflineMs;
    const heartbeats = await ctx.redis.zmscore(REDIS_KEYS.lastSeen, onlineRiderIds);
    for (let i = 0; i < onlineRiderIds.length; i += 1) {
      const parsed = parseRiderMeta(results?.[i]?.[1]);
      const hb = heartbeats?.[i] === null || heartbeats?.[i] === undefined ? NaN : Number(heartbeats[i]);
      if (!parsed || !Number.isFinite(hb) || hb < cutoff) continue;
      const zone = geohash(parsed.lat, parsed.lng, 5);
      supplyByZone.set(zone, (supplyByZone.get(zone) || 0) + 1);
    }
  }

  const maxMult = ctx.config.surgeMaxMultiplier ?? 2;
  const zones = {};
  const pipe = ctx.redis.pipeline();
  for (const [zone, demand] of demandByZone.entries()) {
    const supply = supplyByZone.get(zone) || 0;
    const ratio = demand / Math.max(supply, 1);
    const multiplier = Math.min(maxMult, Math.max(1, 1 + (ratio - 1) * 0.25));
    const rounded = Math.round(multiplier * 100) / 100;
    zones[zone] = { demand, supply, multiplier: rounded };
    pipe.set(`surge:zone:${zone}`, String(rounded), 'EX', 120);
  }
  if (Object.keys(zones).length > 0) await pipe.exec();
  return { zones, computed_at: new Date(now).toISOString() };
}
