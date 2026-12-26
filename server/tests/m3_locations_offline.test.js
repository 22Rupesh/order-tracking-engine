import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startTestApp,
  seedActors,
  registerUser,
  bearer,
  createPaidOrder,
  listOffers,
  acceptOfferRequest,
  waitFor,
  sleep,
} from './helpers/app.js';
import { User, Restaurant, Order, Offer, OrderEvent, RiderLocationLog } from '../src/models/index.js';
import { REDIS_KEYS, flushDirtyLocations, sweepOfflineRiders } from '../src/services/locationService.js';
import { trackChannel } from '../src/services/trackingService.js';

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
}

describe('M3 — hot-path rider locations, batched flushing and offline sweeping', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let restaurant;
  let customer;
  let admin;
  let restLoc;

  const uidOf = (r) => r.user?.id ?? r.id;
  const ping = (rider, body) =>
    h.agent
      .post(`/api/riders/${uidOf(rider)}/location`)
      .set(bearer(rider.token))
      .send(body);

  beforeAll(async () => {
    h = await startTestApp({ name: 'm3', config: { riderOfflineMs: 60_000 } });
    const actors = await seedActors(h.agent, {
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    restaurant = actors.restaurants[0];
    customer = actors.customers[0];
    const adminReg = await registerUser(h.agent, { role: 'admin', email: 'admin-m3@example.test' });
    admin = { id: adminReg.user.id, token: adminReg.token };
    const restDoc = await Restaurant.findById(restaurant.id).lean();
    restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('POST /api/riders/:id/location is restricted to the rider or an admin and validates input', async () => {
    const riderA = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    const riderB = await registerUser(h.agent, { role: 'rider', capacity: 2 });

    const ok = await ping(riderA, { lat: 12.97, lng: 77.59, heading: 45, speed_kmh: 12 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      ok: true,
      rider_id: riderA.user.id,
      lat: 12.97,
      lng: 77.59,
      heading: 45,
      speed_kmh: 12,
      online: true,
    });
    expect(ok.body.updated_at).toBeTypeOf('string');

    // Another rider cannot post to riderA's location resource.
    expectError(
      await h.agent
        .post(`/api/riders/${riderA.user.id}/location`)
        .set(bearer(riderB.token))
        .send({ lat: 12.97, lng: 77.59 }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent
        .post(`/api/riders/${riderA.user.id}/location`)
        .set(bearer(customer.token))
        .send({ lat: 12.97, lng: 77.59 }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent.post(`/api/riders/${riderA.user.id}/location`).send({ lat: 12.97, lng: 77.59 }),
      401,
      'UNAUTHORIZED'
    );
    // Admin may ping any existing rider, unknown rider is 404.
    const adminPing = await h.agent
      .post(`/api/riders/${riderA.user.id}/location`)
      .set(bearer(admin.token))
      .send({ lat: 12.971, lng: 77.591 });
    expect(adminPing.status).toBe(200);
    expectError(
      await h.agent
        .post('/api/riders/0000000000000000000000bb/location')
        .set(bearer(admin.token))
        .send({ lat: 12.971, lng: 77.591 }),
      404,
      'RIDER_NOT_FOUND'
    );

    expectError(await ping(riderA, { lat: 999, lng: 77.59 }), 400, 'VALIDATION_ERROR');
    expectError(await ping(riderA, { lat: 12.97 }), 400, 'VALIDATION_ERROR');
    expectError(await ping(riderA, { lat: 'north', lng: 77.59 }), 400, 'VALIDATION_ERROR');
    expectError(
      await h.agent
        .post('/api/riders/not-an-objectid/location')
        .set(bearer(riderA.token))
        .send({ lat: 12.97, lng: 77.59 }),
      400,
      'VALIDATION_ERROR'
    );
    // Speed over 250 km/h and heading over 360 are rejected.
    expectError(await ping(riderA, { lat: 12.97, lng: 77.59, speed_kmh: 400 }), 400, 'VALIDATION_ERROR');
    expectError(await ping(riderA, { lat: 12.97, lng: 77.59, heading: 400 }), 400, 'VALIDATION_ERROR');
  });

  it('a location ping is a single Redis hot path and does not write location to MongoDB per ping', async () => {
    const rider = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    const rid = rider.user.id;
    const before = await User.findById(rid).lean();
    expect(before.isOnline).toBe(false);
    expect(before.lastLocation?.lat ?? null).toBeNull();

    const t0 = Date.now();
    const first = await ping(rider, { lat: 12.9611, lng: 77.5811, heading: 90, speed_kmh: 18 });
    expect(first.status).toBe(200);
    expect(first.body.online).toBe(true);

    // Redis GEO index contains the rider at the reported coordinates.
    const geopos = await h.ctx.redis.geopos(REDIS_KEYS.geo, rid);
    expect(geopos?.[0]).toBeTruthy();
    expect(Number(geopos[0][0])).toBeCloseTo(77.5811, 4);
    expect(Number(geopos[0][1])).toBeCloseTo(12.9611, 4);

    // rider:meta:<id> hash.
    const meta = await h.ctx.redis.hgetall(REDIS_KEYS.riderMeta(rid));
    expect(meta.lat).toBe('12.9611');
    expect(meta.lng).toBe('77.5811');
    expect(meta.heading).toBe('90');
    expect(meta.speed).toBe('18');
    expect(Number(meta.updatedAt)).toBeGreaterThanOrEqual(t0 - 1000);

    // riders:last_seen heartbeat, riders:dirty and riders:online membership.
    const hb = Number(await h.ctx.redis.zscore(REDIS_KEYS.lastSeen, rid));
    expect(hb).toBeGreaterThanOrEqual(t0 - 1000);
    expect(await h.ctx.redis.sismember(REDIS_KEYS.dirty, rid)).toBe(1);
    expect(await h.ctx.redis.sismember(REDIS_KEYS.online, rid)).toBe(1);

    // MongoDB: only the offline -> online transition is persisted; location is NOT.
    const afterFirst = await User.findById(rid).lean();
    expect(afterFirst.isOnline).toBe(true);
    expect(afterFirst.lastLocation?.lat ?? null).toBeNull();

    // Second ping updates Redis only, still no per-ping Mongo location write.
    const second = await ping(rider, { lat: 12.9622, lng: 77.5822, heading: 180, speed_kmh: 22 });
    expect(second.status).toBe(200);
    const meta2 = await h.ctx.redis.hgetall(REDIS_KEYS.riderMeta(rid));
    expect(meta2.lat).toBe('12.9622');
    expect(meta2.lng).toBe('77.5822');
    expect(meta2.heading).toBe('180');
    expect(meta2.speed).toBe('22');
    const afterSecond = await User.findById(rid).lean();
    expect(afterSecond.isOnline).toBe(true);
    expect(afterSecond.lastLocation?.lat ?? null).toBeNull();
  });

  it('loc flusher batches dirty riders into MongoDB bulkWrite + 7-day TTL location logs', async () => {
    const riderA = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    const riderB = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    await h.ctx.redis.del(REDIS_KEYS.dirty);
    await ping(riderA, { lat: 12.97, lng: 77.59, heading: 10, speed_kmh: 20 });
    await ping(riderA, { lat: 12.9705, lng: 77.5905, heading: 12, speed_kmh: 21 });
    await ping(riderB, { lat: 12.98, lng: 77.6, heading: 20, speed_kmh: 15 });
    expect(await h.ctx.redis.scard(REDIS_KEYS.dirty)).toBe(2);
    expect((await User.findById(riderA.user.id).lean()).lastLocation?.lat ?? null).toBeNull();

    const result = await flushDirtyLocations(h.ctx);
    expect(result).toEqual({ riders_flushed: 2, logs_flushed: 2 });
    expect(await h.ctx.redis.scard(REDIS_KEYS.dirty)).toBe(0);

    const storedA = await User.findById(riderA.user.id).lean();
    expect(storedA.lastLocation).toMatchObject({
      lat: 12.9705,
      lng: 77.5905,
      heading: 12,
      speedKmh: 21,
    });
    expect(storedA.lastLocation.updatedAt).toBeInstanceOf(Date);
    const storedB = await User.findById(riderB.user.id).lean();
    expect(storedB.lastLocation).toMatchObject({ lat: 12.98, lng: 77.6, heading: 20, speedKmh: 15 });

    const logsA = await RiderLocationLog.find({ riderId: riderA.user.id }).lean();
    expect(logsA).toHaveLength(1);
    expect(logsA[0].lat).toBe(12.9705);
    expect(logsA[0].lng).toBe(77.5905);
    expect(logsA[0].location.coordinates).toEqual([77.5905, 12.9705]);
    expect(logsA[0].recordedAt).toBeInstanceOf(Date);

    // TTL index keeps location logs for 7 days.
    const indexes = await RiderLocationLog.collection.indexes();
    const ttl = indexes.find((idx) => idx.name === 'ttl_location_logs_7d');
    expect(ttl).toBeTruthy();
    expect(ttl.key).toEqual({ recordedAt: 1 });
    expect(ttl.expireAfterSeconds).toBe(7 * 24 * 60 * 60);

    // Empty dirty set is a no-op.
    const empty = await flushDirtyLocations(h.ctx);
    expect(empty).toEqual({ riders_flushed: 0, logs_flushed: 0 });

    // New ping gets flushed again as a fresh log row.
    await ping(riderB, { lat: 12.981, lng: 77.601, heading: 25, speed_kmh: 16 });
    const again = await flushDirtyLocations(h.ctx);
    expect(again).toEqual({ riders_flushed: 1, logs_flushed: 1 });
    expect(await RiderLocationLog.countDocuments({ riderId: riderB.user.id })).toBe(2);
    expect((await User.findById(riderB.user.id).lean()).lastLocation.lat).toBe(12.981);
  });

  it('offline sweeper evicts stale riders, expires their offers, re-dispatches, and notifies assigned orders', async () => {
    // Ensure no other online riders interfere with dispatch selection.
    const onlineBefore = await h.ctx.redis.smembers(REDIS_KEYS.online);
    for (const rid of onlineBefore) {
      await h.ctx.redis.zrem(REDIS_KEYS.geo, rid);
      await h.ctx.redis.zrem(REDIS_KEYS.lastSeen, rid);
      await h.ctx.redis.srem(REDIS_KEYS.online, rid);
      await h.ctx.redis.del(REDIS_KEYS.riderMeta(rid));
    }
    await User.updateMany({ role: 'rider' }, { $set: { isOnline: false } });

    const staleRider = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    const backupRider = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    // staleRider sits exactly at the restaurant (nearest); backupRider ~1.1 km away.
    await ping(staleRider, { lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 0 });
    await ping(backupRider, { lat: restLoc.lat + 0.01, lng: restLoc.lng, speed_kmh: 0 });

    const paid = await createPaidOrder(h.agent, {
      token: customer.token,
      restaurantId: restaurant.id,
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng, text: 'Sweep Dropoff' },
    });
    const orderId = paid.order.id;
    expect(
      (
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'READY' })
      ).status
    ).toBe(200);

    const firstOffer = await waitFor(
      async () => {
        const offers = await listOffers(h.agent, staleRider.user.id, staleRider.token);
        return offers.find((o) => o.order_id === orderId) || null;
      },
      { label: 'initial offer to nearest rider' }
    );
    const offerDoc = await Offer.findById(firstOffer.offer_id).lean();
    expect(offerDoc.riderId.toString()).toBe(staleRider.user.id);
    expect(offerDoc.distanceKm).toBeLessThan(0.05);

    // Make staleRider's heartbeat 120s old (offline threshold 60s).
    await h.ctx.redis.zadd(REDIS_KEYS.lastSeen, Date.now() - 120_000, staleRider.user.id);
    // A fresh rider who must survive the sweep.
    const freshRider = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    await ping(freshRider, { lat: restLoc.lat + 0.5, lng: restLoc.lng + 0.5, speed_kmh: 0 });

    const swept = await sweepOfflineRiders(h.ctx);
    expect(swept.removed_rider_ids).toContain(staleRider.user.id);
    expect(swept.removed_rider_ids).not.toContain(freshRider.user.id);
    expect(swept.removed_rider_ids).not.toContain(backupRider.user.id);
    expect(swept.expired_offers).toBeGreaterThanOrEqual(1);

    // Hot-path indexes evicted atomically + DB online flag cleared.
    expect(await h.ctx.redis.zscore(REDIS_KEYS.geo, staleRider.user.id)).toBeNull();
    expect(await h.ctx.redis.zscore(REDIS_KEYS.lastSeen, staleRider.user.id)).toBeNull();
    expect(await h.ctx.redis.sismember(REDIS_KEYS.online, staleRider.user.id)).toBe(0);
    expect(await h.ctx.redis.exists(REDIS_KEYS.riderMeta(staleRider.user.id))).toBe(0);
    expect((await User.findById(staleRider.user.id).lean()).isOnline).toBe(false);
    // Fresh rider untouched.
    expect((await User.findById(freshRider.user.id).lean()).isOnline).toBe(true);
    expect(await h.ctx.redis.zscore(REDIS_KEYS.geo, freshRider.user.id)).not.toBeNull();

    // Offer was expired, rider excluded, audit recorded, timeout job removed.
    const expiredOffer = await Offer.findById(firstOffer.offer_id).lean();
    expect(expiredOffer.status).toBe('EXPIRED');
    expect(expiredOffer.respondedAt).toBeInstanceOf(Date);
    const orderAfterSweep = await Order.findById(orderId).lean();
    expect(orderAfterSweep.excludedRiderIds.map(String)).toContain(staleRider.user.id);
    const expiredEvent = await OrderEvent.findOne({
      orderId,
      type: 'OFFER_EXPIRED',
      'metadata.offerId': firstOffer.offer_id,
    }).lean();
    expect(expiredEvent).toBeTruthy();
    expect(expiredEvent.reason).toBe('RIDER_OFFLINE');
    expect(await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${firstOffer.offer_id}`)).toBeFalsy();

    // Sweeper enqueued a new dispatch which offers the order to backupRider.
    const backupOffer = await waitFor(
      async () => {
        const offers = await listOffers(h.agent, backupRider.user.id, backupRider.token);
        return offers.find((o) => o.order_id === orderId) || null;
      },
      { timeout: 10_000, label: 're-dispatched offer to backup rider' }
    );
    expect(backupOffer.offer_id).not.toBe(firstOffer.offer_id);
    expect(backupOffer.batched).toBe(false);
    const backupOfferDoc = await Offer.findById(backupOffer.offer_id).lean();
    expect(backupOfferDoc.status).toBe('PENDING');
    expect(backupOfferDoc.distanceKm).toBeGreaterThan(0.9);
    expect(backupOfferDoc.distanceKm).toBeLessThan(1.3);
    // Excluded rider never gets the re-offer.
    expect(
      (await listOffers(h.agent, staleRider.user.id, staleRider.token)).find((o) => o.order_id === orderId)
    ).toBeUndefined();

    // backupRider accepts; then goes offline while assigned to a READY order.
    const accepted = await acceptOfferRequest(
      h.agent,
      backupRider.user.id,
      backupOffer.offer_id,
      backupRider.token
    );
    expect(accepted.status).toBe(200);
    const trackSub = h.ctx.redis.duplicate();
    await trackSub.subscribe(trackChannel(orderId));
    const received = [];
    trackSub.on('message', (_ch, message) => received.push(JSON.parse(message)));
    try {
      await h.ctx.redis.zadd(REDIS_KEYS.lastSeen, Date.now() - 120_000, backupRider.user.id);
      const sweptAssigned = await sweepOfflineRiders(h.ctx);
      expect(sweptAssigned.removed_rider_ids).toContain(backupRider.user.id);
      expect(sweptAssigned.notified_orders).toBeGreaterThanOrEqual(1);

      // The order is NOT silently unassigned after assignment.
      const assignedOrder = await Order.findById(orderId).lean();
      expect(assignedOrder.status).toBe('READY');
      expect(assignedOrder.assignedRiderId.toString()).toBe(backupRider.user.id);
      const offlineEvent = await OrderEvent.findOne({ orderId, type: 'RIDER_OFFLINE' }).lean();
      expect(offlineEvent).toBeTruthy();
      expect(offlineEvent.metadata.riderId).toBe(backupRider.user.id);
      await waitFor(() => received.find((m) => m.event === 'rider_offline'), {
        timeout: 3000,
        label: 'rider_offline tracking message',
      });
      const offlineMsg = received.find((m) => m.event === 'rider_offline');
      expect(offlineMsg.data.order_id).toBe(orderId);
      expect(offlineMsg.data.code).toBe('RIDER_OFFLINE');
      expect(offlineMsg.data.rider_id).toBe(backupRider.user.id);
    } finally {
      trackSub.removeAllListeners('message');
      await trackSub.unsubscribe(trackChannel(orderId)).catch(() => {});
      trackSub.disconnect();
    }
  });

  it('maintenance schedulers are registered and periodically flush dirty locations', async () => {
    const h2 = await startTestApp({
      name: 'm3-cron',
      config: {
        locFlushIntervalMs: 300,
        offlineSweepIntervalMs: 3_600_000,
        surgeCalcIntervalMs: 3_600_000,
      },
    });
    try {
      const schedulers = await h2.ctx.queues.maintenance.getJobSchedulers();
      const keys = schedulers.map((s) => String(s.key || s.id || s.name));
      expect(keys.some((k) => k.includes('loc-flusher'))).toBe(true);
      expect(keys.some((k) => k.includes('offline-sweeper'))).toBe(true);
      expect(keys.some((k) => k.includes('surge-calc'))).toBe(true);
      expect(schedulers.some((s) => s.name === 'loc-flusher' && Number(s.every) === 300)).toBe(true);

      const rider = await registerUser(h2.agent, { role: 'rider', capacity: 2 });
      const pingRes = await h2.agent
        .post(`/api/riders/${rider.user.id}/location`)
        .set(bearer(rider.token))
        .send({ lat: 12.965, lng: 77.585, heading: 30, speed_kmh: 14 });
      expect(pingRes.status).toBe(200);
      // Hot-path non-persistence is asserted in the dedicated test above. Here
      // the 300ms loc-flusher scheduler can legitimately fire between the ping
      // and this assertion, so only verify the scheduler-driven flush below.

      await waitFor(
        async () => {
          const doc = await User.findById(rider.user.id).lean();
          return doc.lastLocation?.lat === 12.965 ? doc : null;
        },
        { timeout: 8000, interval: 100, label: 'loc-flusher scheduler flush' }
      );
      const log = await RiderLocationLog.findOne({ riderId: rider.user.id }).lean();
      expect(log).toBeTruthy();
      expect(log.lat).toBe(12.965);
      await sleep(50);
    } finally {
      await h2.close();
    }
  });
});
