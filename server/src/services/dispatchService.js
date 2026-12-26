import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import {
  User,
  Restaurant,
  Order,
  Offer,
  DispatchAssignment,
  OrderEvent,
} from '../models/index.js';
import { AppError } from '../errors.js';
import { haversineKm } from '../utils/geo.js';
import { BOUNDED_JOB_OPTS } from '../queue.js';
import { computeEta, restaurantLatLng } from './etaService.js';
import { getRiderLocation } from './orderView.js';
import { getZoneSurge, REDIS_KEYS } from './locationService.js';
import { publishOrderEvent, publishRiderEvent, recordOrderEvent } from './trackingService.js';

const LOCK_TTL_MS = 5000;
const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * Enqueues a dispatch attempt asynchronously. HTTP handlers never run dispatch
 * logic inline; they persist state and call this.
 */
export async function enqueueDispatch(ctx, orderId, attempt = 0, { delay = 0, jobId } = {}) {
  const id = String(orderId);
  const opts = {
    ...BOUNDED_JOB_OPTS,
    attempts: 3,
    backoff: { type: 'exponential', delay: 500 },
    delay,
    jobId: jobId ?? `dispatch-${id}-${attempt}`,
  };
  return ctx.queues.dispatch.add('dispatch', { orderId: id, attempt }, opts);
}

/** Removes a delayed offer-timeout job (best effort; active/locked jobs may reject). */
export async function removeOfferTimeoutJob(ctx, offerId) {
  try {
    const job = await ctx.queues.offerTimeout.getJob(`offer-timeout-${String(offerId)}`);
    if (job) await job.remove();
  } catch {
    /* locked/active job: the timeout handler is a safe no-op if already accepted */
  }
}

async function acquireDispatchLock(ctx, orderId) {
  const key = `lock:dispatch:${String(orderId)}`;
  const token = randomUUID();
  const ok = await ctx.redis.set(key, token, 'PX', LOCK_TTL_MS, 'NX');
  if (ok !== 'OK') return null;
  return {
    key,
    async release() {
      try {
        await ctx.redis.eval(RELEASE_LOCK_LUA, 1, key, token);
      } catch {
        /* lock will expire via TTL */
      }
    },
  };
}

/**
 * Finds the best eligible rider within a radius.
 *  - filters stale heartbeats (>= now - riderOfflineMs), offline / at-capacity riders
 *  - B1 route batching: prefers a rider with exactly 1 active order and spare
 *    capacity if the active order's restaurant is <= batchRestaurantRadiusKm and
 *    the dropoff detour (dropoff-to-dropoff distance) is <= batchDetourKm
 *  - otherwise picks the nearest free rider (activeOrderCount === 0)
 *  - load spread: riders already holding a live PENDING offer are used only as
 *    a fallback, so queued orders never pile onto one rider and cause capacity
 *    conflict storms (single-rider capacity races still receive offers).
 */
async function pickCandidateInRadius(ctx, order, _restaurant, restLoc, candidates, excluded, now) {
  if (candidates.length === 0) return null;
  const riderIds = candidates.map((c) => c.member);
  const hbPipe = ctx.redis.pipeline();
  for (const id of riderIds) hbPipe.zscore(REDIS_KEYS.lastSeen, id);
  const hbResults = await hbPipe.exec();
  const cutoff = now - ctx.config.riderOfflineMs;
  const freshIds = [];
  for (let i = 0; i < riderIds.length; i += 1) {
    const hb = Number(hbResults?.[i]?.[1]);
    if (Number.isFinite(hb) && hb >= cutoff) freshIds.push(riderIds[i]);
  }
  if (freshIds.length === 0) return null;

  const [riders, pendingRiderIds] = await Promise.all([
    User.find({ _id: { $in: freshIds }, role: 'rider' })
      .select('_id name capacity activeOrderCount activeOrderIds isOnline')
      .lean(),
    Offer.distinct('riderId', {
      riderId: { $in: freshIds },
      status: 'PENDING',
      expiresAt: { $gt: new Date(now) },
    }),
  ]);
  const riderById = new Map(riders.map((r) => [String(r._id), r]));
  const hasPendingOffer = new Set(pendingRiderIds.map(String));

  const eligible = [];
  for (const cand of candidates) {
    if (excluded.has(cand.member)) continue;
    const rider = riderById.get(cand.member);
    if (!rider) continue;
    if (rider.isOnline !== true) continue;
    if (rider.activeOrderCount >= rider.capacity) continue;
    eligible.push({ rider, distanceKm: cand.distanceKm });
  }
  if (eligible.length === 0) return null;

  const pickFree = (pool) => {
    const free = pool.filter((e) => e.rider.activeOrderCount === 0);
    if (free.length === 0) return null;
    free.sort((a, b) => a.distanceKm - b.distanceKm);
    return {
      rider: free[0].rider,
      distanceKm: free[0].distanceKm,
      batched: false,
      existingOrderId: null,
    };
  };

  // B1: evaluate batchable riders (activeOrderCount === 1, capacity >= 2).
  const pickBatched = async (pool) => {
    const batchPool = pool.filter(
      (e) => e.rider.activeOrderCount === 1 && e.rider.capacity >= 2
    );
    if (batchPool.length === 0) return [];
    const activeOrderIds = [];
    for (const entry of batchPool) {
      for (const oid of entry.rider.activeOrderIds || []) activeOrderIds.push(String(oid));
    }
    const existingOrders = await Order.find({
      _id: { $in: activeOrderIds },
      status: { $in: ['READY', 'PICKED_UP'] },
    }).lean();
    const restIds = [...new Set(existingOrders.map((o) => String(o.restaurantId)))];
    const existingRests = await Restaurant.find({ _id: { $in: restIds } })
      .select('location')
      .lean();
    const existingRestLoc = new Map();
    for (const r of existingRests) existingRestLoc.set(String(r._id), restaurantLatLng(r));

    const batchable = [];
    for (const entry of batchPool) {
      const riderId = String(entry.rider._id);
      const ownActive = existingOrders.filter((o) => String(o.assignedRiderId) === riderId);
      if (ownActive.length !== 1) continue;
      const existing = ownActive[0];
      if (String(existing._id) === String(order._id)) continue;
      const existingLoc = existingRestLoc.get(String(existing.restaurantId));
      if (!existingLoc) continue;
      const restaurantDistanceKm = haversineKm(existingLoc, restLoc);
      if (restaurantDistanceKm > ctx.config.batchRestaurantRadiusKm) continue;
      // Dropoff detour: riding between the two customer dropoffs adds this distance.
      const detourKm = haversineKm(existing.dropoff, order.dropoff);
      if (detourKm > ctx.config.batchDetourKm) continue;
      batchable.push({
        rider: entry.rider,
        distanceKm: entry.distanceKm,
        batched: true,
        existingOrderId: String(existing._id),
        restaurantDistanceKm,
        detourKm,
      });
    }
    batchable.sort((a, b) => a.distanceKm - b.distanceKm);
    return batchable;
  };

  const withoutPending = eligible.filter((e) => !hasPendingOffer.has(String(e.rider._id)));

  // 1) Batchable rider not already holding a live offer (keeps B1 while spreading load).
  const freshBatchable = await pickBatched(withoutPending);
  if (freshBatchable.length > 0) return freshBatchable[0];

  // 2) Free rider not already holding a live offer.
  const freshFree = pickFree(withoutPending);
  if (freshFree) return freshFree;

  // 3) Fallback: riders holding a pending offer are still eligible when nothing
  //    fresher exists (single-rider capacity races, full saturation, tests).
  const anyBatchable =
    withoutPending.length === eligible.length ? freshBatchable : await pickBatched(eligible);
  if (anyBatchable.length > 0) return anyBatchable[0];
  return pickFree(eligible);
}

/**
 * Dispatch worker processor.
 * Lock order -> re-check state ->GEOSEARCH radii -> create one PENDING offer ->
 * enqueue delayed timeout -> notify rider. Never creates two PENDING offers.
 */
export async function runDispatch(ctx, { orderId, attempt = 0 } = {}) {
  const lock = await acquireDispatchLock(ctx, orderId);
  if (!lock) return { skipped: 'LOCKED' };
  try {
    const order = await Order.findById(orderId);
    if (!order) return { skipped: 'ORDER_NOT_FOUND' };
    if (order.assignedRiderId) return { skipped: 'ALREADY_ASSIGNED' };
    if (order.status !== 'READY') return { skipped: 'NOT_READY', status: order.status };

    const now = Date.now();
    const newDate = new Date(now);
    const excluded = new Set((order.excludedRiderIds || []).map(String));

    // Handle existing pending offers: active one => abort; stale one => expire it.
    const pendingOffers = await Offer.find({ orderId: order._id, status: 'PENDING' });
    const activePending = pendingOffers.find((o) => o.expiresAt.getTime() > now);
    if (activePending) return { skipped: 'OFFER_PENDING', offerId: String(activePending._id) };
    for (const stale of pendingOffers) {
      const expired = await Offer.findOneAndUpdate(
        { _id: stale._id, status: 'PENDING' },
        { $set: { status: 'EXPIRED', respondedAt: newDate } },
        { new: true }
      );
      if (expired) {
        excluded.add(String(expired.riderId));
        await removeOfferTimeoutJob(ctx, expired._id);
      }
    }

    const restaurant = await Restaurant.findById(order.restaurantId).lean();
    if (!restaurant) return { skipped: 'NO_RESTAURANT' };
    const restLoc = restaurantLatLng(restaurant);
    if (!restLoc) return { skipped: 'NO_RESTAURANT_LOCATION' };

    // B2: under surge, widen the search radius sooner (start one radius further).
    const surgeMultiplier = await getZoneSurge(ctx, restLoc.lat, restLoc.lng);
    const allRadii = ctx.config.dispatchRadiiKm;
    const radii = surgeMultiplier > 1.05 && allRadii.length > 1 ? allRadii.slice(1) : allRadii;

    let chosen = null;
    const radiiTried = [];
    for (const radiusKm of radii) {
      radiiTried.push(radiusKm);
      const raw = await ctx.redis.call(
        'GEOSEARCH',
        REDIS_KEYS.geo,
        'FROMLONLAT',
        String(restLoc.lng),
        String(restLoc.lat),
        'BYRADIUS',
        String(radiusKm),
        'km',
        'ASC',
        'WITHDIST',
        'COUNT',
        '50'
      );
      const candidates = (Array.isArray(raw) ? raw : [])
        .map((row) =>
          Array.isArray(row)
            ? { member: String(row[0]), distanceKm: Number(row[1]) }
            : { member: String(row), distanceKm: 0 }
        )
        .filter((c) => Number.isFinite(c.distanceKm));
      if (candidates.length === 0) continue;
      chosen = await pickCandidateInRadius(
        ctx,
        order,
        restaurant,
        restLoc,
        candidates,
        excluded,
        now
      );
      if (chosen) break;
    }

    if (!chosen) {
      const retryable = attempt < ctx.config.dispatchMaxRetries;
      const diagnostic = {
        attempt,
        radii_tried: radiiTried,
        surge_multiplier: surgeMultiplier,
        excluded_riders: [...excluded],
        retryable,
      };
      await recordOrderEvent(order._id, {
        type: 'NO_RIDER_AVAILABLE',
        metadata: diagnostic,
      });
      await publishOrderEvent(ctx, order._id, 'dispatch_retry', {
        order_id: String(order._id),
        attempt,
        retryable,
        code: 'NO_RIDER_AVAILABLE',
      });
      if (retryable) {
        const delay = Math.min((attempt + 1) * 2000, 6000);
        await enqueueDispatch(ctx, order._id, attempt + 1, { delay });
        return { no_rider: true, retry_scheduled: true, attempt: attempt + 1, delay_ms: delay };
      }
      return { no_rider: true, retries_exhausted: true };
    }

    const expiresAt = new Date(now + ctx.config.offerTimeoutMs);
    let offer;
    try {
      offer = await Offer.create({
        orderId: order._id,
        riderId: chosen.rider._id,
        restaurantId: order.restaurantId,
        status: 'PENDING',
        expiresAt,
        batched: Boolean(chosen.batched),
        distanceKm: Math.round(chosen.distanceKm * 1000) / 1000,
        attempt,
      });
    } catch (err) {
      if (err?.code === 11000) {
        // A concurrent worker created the single allowed PENDING offer.
        return { skipped: 'OFFER_CONFLICT' };
      }
      throw err;
    }

    await Order.updateOne(
      { _id: order._id, status: 'READY', assignedRiderId: null },
      { $set: { dispatchAttempt: attempt } }
    );
    await recordOrderEvent(order._id, {
      type: 'OFFER_CREATED',
      metadata: {
        offerId: String(offer._id),
        riderId: String(chosen.rider._id),
        batched: Boolean(chosen.batched),
        distanceKm: offer.distanceKm,
        attempt,
        surgeMultiplier,
      },
    });

    try {
      await ctx.queues.offerTimeout.add(
        'offer-timeout',
        { offerId: String(offer._id), orderId: String(order._id) },
        {
          ...BOUNDED_JOB_OPTS,
          attempts: 1,
          delay: ctx.config.offerTimeoutMs,
          jobId: `offer-timeout-${offer._id}`,
        }
      );
    } catch (err) {
      // Roll back the pending offer so a BullMQ retry can recreate both cleanly.
      await Offer.updateOne(
        { _id: offer._id, status: 'PENDING' },
        { $set: { status: 'EXPIRED', respondedAt: new Date() } }
      );
      throw err;
    }

    const offerEvent = {
      order_id: String(order._id),
      offer_id: String(offer._id),
      rider_id: String(chosen.rider._id),
      expires_at: expiresAt.toISOString(),
      distance_km: offer.distanceKm,
      batched: Boolean(chosen.batched),
      restaurant_id: String(order.restaurantId),
      total: Number(order.total),
    };
    await publishOrderEvent(ctx, order._id, 'offer_created', offerEvent);
    await publishRiderEvent(ctx, chosen.rider._id, 'offer_created', offerEvent);

    return {
      offered: true,
      offerId: String(offer._id),
      riderId: String(chosen.rider._id),
      batched: Boolean(chosen.batched),
      expiresAt: expiresAt.toISOString(),
      distanceKm: offer.distanceKm,
    };
  } finally {
    await lock.release();
  }
}

/**
 * Delayed offer-timeout worker processor (runs at offer.expiresAt).
 * Atomically expires the offer if still PENDING, excludes the rider, and
 * immediately re-enqueues dispatch. No-op when already ACCEPTED.
 */
export async function runOfferTimeout(ctx, { offerId } = {}) {
  const offer = await Offer.findById(offerId);
  if (!offer) return { skipped: 'OFFER_NOT_FOUND' };
  if (offer.status !== 'PENDING') return { skipped: 'ALREADY_RESOLVED', status: offer.status };

  const now = new Date();
  const expired = await Offer.findOneAndUpdate(
    { _id: offer._id, status: 'PENDING' },
    { $set: { status: 'EXPIRED', respondedAt: now } },
    { new: true }
  );
  if (!expired) return { skipped: 'RACE_LOST' };

  const order = await Order.findById(expired.orderId);
  if (!order) return { expired: true, requeued: false };

  await Order.updateOne(
    { _id: order._id, status: 'READY', assignedRiderId: null },
    { $addToSet: { excludedRiderIds: expired.riderId } }
  );
  await recordOrderEvent(order._id, {
    type: 'OFFER_EXPIRED',
    reason: 'OFFER_TIMEOUT',
    metadata: { offerId: String(expired._id), riderId: String(expired.riderId) },
  });
  await publishOrderEvent(ctx, order._id, 'offer_expired', {
    order_id: String(order._id),
    offer_id: String(expired._id),
    rider_id: String(expired.riderId),
    reason: 'OFFER_TIMEOUT',
  });

  let requeued = false;
  if (order.status === 'READY' && !order.assignedRiderId) {
    const nextAttempt = (order.dispatchAttempt ?? 0) + 1;
    await enqueueDispatch(ctx, order._id, nextAttempt, {
      jobId: `dispatch-${order._id}-timeout-${expired._id}`,
    });
    requeued = true;
  }
  return { expired: true, offerId: String(expired._id), requeued };
}

/**
 * Decrements rider load + releases active assignment. Call inside the same
 * Mongo transaction as the order status change (pass session) or standalone.
 * The activeOrderCount > 0 guard guarantees activeOrderCount never goes negative.
 */
export async function releaseRiderForOrder(ctx, { orderId, riderId, session = null, now = new Date() }) {
  if (!riderId) return;
  const opts = session ? { session } : {};
  await User.updateOne(
    { _id: riderId, $expr: { $gt: ['$activeOrderCount', 0] } },
    { $inc: { activeOrderCount: -1 }, $pull: { activeOrderIds: orderId } },
    opts
  );
  await DispatchAssignment.updateOne(
    { orderId, riderId, status: 'ACTIVE' },
    { $set: { status: 'RELEASED', releasedAt: now } },
    opts
  );
}

/** Clears the rider's Redis active-order cache entry (called after commit). */
export async function clearRiderActiveCache(ctx, riderId, orderId) {
  if (!riderId) return;
  try {
    await ctx.redis.srem(REDIS_KEYS.riderActive(riderId), String(orderId));
  } catch {
    /* best effort */
  }
}

/**
 * Cancels all PENDING offers for an order and removes their delayed timeout jobs.
 */
export async function cancelPendingOffersForOrder(ctx, orderId) {
  const pending = await Offer.find({ orderId, status: 'PENDING' }).lean();
  let cancelled = 0;
  for (const offer of pending) {
    const res = await Offer.findOneAndUpdate(
      { _id: offer._id, status: 'PENDING' },
      { $set: { status: 'CANCELLED', respondedAt: new Date() } },
      { new: true }
    );
    if (!res) continue;
    cancelled += 1;
    await removeOfferTimeoutJob(ctx, offer._id);
    await publishOrderEvent(ctx, orderId, 'offer_cancelled', {
      order_id: String(orderId),
      offer_id: String(offer._id),
      rider_id: String(offer.riderId),
    });
  }
  return cancelled;
}

/**
 * Atomic offer accept (3-layer defense: Redis lock at dispatch, unique partial
 * indexes, and a MongoDB ACID transaction with atomic conditional updates).
 */
export async function acceptOffer(ctx, { riderId, offerId }) {
  const offer = await Offer.findById(offerId).lean();
  if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  if (String(offer.riderId) !== String(riderId)) {
    throw new AppError(403, 'FORBIDDEN', 'This offer belongs to another rider');
  }
  const riderDoc = await User.findById(riderId).lean();
  if (!riderDoc || riderDoc.role !== 'rider') {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  }
  if (!riderDoc.isOnline) {
    throw new AppError(409, 'RIDER_OFFLINE', 'Rider is offline and cannot accept offers');
  }

  const session = await mongoose.startSession();
  let committed = null;
  try {
    await session.withTransaction(
      async () => {
        // Recompute "now" on every transaction retry so an offer can never be
        // accepted after its expiresAt even if a retry takes time.
        const txNow = new Date();
        const updatedOffer = await Offer.findOneAndUpdate(
          {
            _id: offerId,
            riderId,
            status: 'PENDING',
            expiresAt: { $gt: txNow },
          },
          { $set: { status: 'ACCEPTED', respondedAt: txNow } },
          { new: true, session }
        );
        if (!updatedOffer) {
          const current = await Offer.findById(offerId).session(session).lean();
          if (!current) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
          if (
            current.status === 'EXPIRED' ||
            (current.status === 'PENDING' && current.expiresAt.getTime() <= txNow.getTime())
          ) {
            throw new AppError(410, 'OFFER_EXPIRED', 'Offer has expired');
          }
          if (current.status === 'CANCELLED') {
            throw new AppError(409, 'OFFER_CANCELLED', 'Offer was cancelled');
          }
          throw new AppError(409, 'OFFER_ALREADY_RESOLVED', 'Offer has already been accepted');
        }

        const updatedOrder = await Order.findOneAndUpdate(
          { _id: updatedOffer.orderId, status: 'READY', assignedRiderId: null },
          { $set: { assignedRiderId: riderId, assignedAt: txNow } },
          { new: true, session }
        );
        if (!updatedOrder) {
          throw new AppError(
            409,
            'ORDER_ALREADY_ASSIGNED',
            'Order is no longer available for assignment'
          );
        }

        // B1: pair batched orders under a shared batch_group_id.
        let batchGroupId = null;
        let otherOrder = null;
        if (updatedOffer.batched) {
          const otherAssignment = await DispatchAssignment.findOne({
            riderId,
            status: 'ACTIVE',
            orderId: { $ne: updatedOrder._id },
          })
            .session(session)
            .lean();
          if (otherAssignment) {
            otherOrder = await Order.findById(otherAssignment.orderId).session(session);
            if (otherOrder) {
              batchGroupId = otherOrder.batchGroupId || new mongoose.Types.ObjectId().toString();
              if (!otherOrder.batchGroupId) {
                otherOrder.batchGroupId = batchGroupId;
                await otherOrder.save({ session });
              }
              updatedOrder.batchGroupId = batchGroupId;
              await Order.updateOne(
                { _id: updatedOrder._id },
                { $set: { batchGroupId } },
                { session }
              );
            }
          }
        }

        // DB-level no-double-assignment invariant (unique partial index).
        await DispatchAssignment.create(
          [
            {
              orderId: updatedOrder._id,
              riderId,
              offerId: updatedOffer._id,
              status: 'ACTIVE',
              assignedAt: txNow,
            },
          ],
          { session }
        );

        // Atomic capacity check + increment.
        const updatedRider = await User.findOneAndUpdate(
          {
            _id: riderId,
            isOnline: true,
            $expr: { $lt: ['$activeOrderCount', '$capacity'] },
          },
          {
            $inc: { activeOrderCount: 1 },
            $addToSet: { activeOrderIds: updatedOrder._id },
          },
          { new: true, session }
        );
        if (!updatedRider) {
          const fresh = await User.findById(riderId).session(session).lean();
          if (!fresh || !fresh.isOnline) {
            throw new AppError(409, 'RIDER_OFFLINE', 'Rider is offline');
          }
          throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is at maximum active order capacity');
        }

        await recordOrderEvent(
          updatedOrder._id,
          {
            type: 'OFFER_ACCEPTED',
            from: 'READY',
            to: 'READY',
            actorId: updatedRider._id,
            actorRole: 'rider',
            metadata: {
              offerId: String(updatedOffer._id),
              riderId: String(riderId),
              batched: Boolean(updatedOffer.batched),
              batchGroupId,
            },
          },
          session
        );

        committed = {
          offer: updatedOffer,
          order: updatedOrder,
          rider: updatedRider,
          batchGroupId,
          otherOrder: otherOrder ? { id: String(otherOrder._id), batchGroupId } : null,
          now: txNow,
        };
      },
      { readConcern: { level: 'majority' }, writeConcern: { w: 'majority' } }
    );
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err?.code === 11000) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment');
    }
    if (err?.code === 112 || err?.hasErrorLabel?.('TransientTransactionError')) {
      throw new AppError(409, 'CONCURRENT_MODIFICATION', 'Concurrent update, please retry');
    }
    throw err;
  } finally {
    await session.endSession();
  }

  const { offer: acceptedOffer, order, rider, batchGroupId, otherOrder, now } = committed;
  const orderId = String(order._id);

  // Post-commit side effects (best effort; REST state is already durable).
  try {
    await ctx.redis.sadd(REDIS_KEYS.riderActive(riderId), orderId);
  } catch {
    /* best effort */
  }
  await removeOfferTimeoutJob(ctx, acceptedOffer._id);

  const riderLoc = await getRiderLocation(ctx, riderId, { fallbackToDb: true });
  const restaurant = await Restaurant.findById(order.restaurantId).lean();
  const eta = computeEta({
    order,
    restaurant,
    riderLoc,
    now: Date.now(),
    baseSpeedKmh: ctx.config.baseSpeedKmh,
  });
  const assignmentData = {
    order_id: orderId,
    rider_id: String(riderId),
    assigned_at: now.toISOString(),
    batched: Boolean(acceptedOffer.batched),
    batch_group_id: batchGroupId,
    eta_seconds: eta.eta_seconds,
    eta_iso: eta.eta_iso,
    rider_location: riderLoc
      ? {
          lat: riderLoc.lat,
          lng: riderLoc.lng,
          heading: riderLoc.heading ?? null,
          speed_kmh: riderLoc.speed_kmh ?? 0,
          updated_at: riderLoc.updated_at ?? null,
        }
      : null,
  };
  await publishOrderEvent(ctx, orderId, 'assignment', assignmentData);
  await publishOrderEvent(ctx, orderId, 'eta', {
    order_id: orderId,
    rider_id: String(riderId),
    status: order.status,
    eta_seconds: eta.eta_seconds,
    eta_iso: eta.eta_iso,
    distance_km: eta.distance_km,
    speed_kmh: eta.speed_kmh,
    updated_at: new Date().toISOString(),
  });

  if (batchGroupId && otherOrder) {
    await publishOrderEvent(ctx, otherOrder.id, 'batch_updated', {
      order_id: otherOrder.id,
      batch_group_id: batchGroupId,
      paired_with: orderId,
    });
    await OrderEvent.create({
      orderId: otherOrder.id,
      type: 'ORDER_BATCHED',
      metadata: { batchGroupId, pairedWith: orderId },
    });
  }

  return {
    offer_id: String(acceptedOffer._id),
    order_id: orderId,
    status: 'ACCEPTED',
    rider_active_count: rider.activeOrderCount,
    batched: Boolean(acceptedOffer.batched),
    batch_group_id: batchGroupId,
  };
}
