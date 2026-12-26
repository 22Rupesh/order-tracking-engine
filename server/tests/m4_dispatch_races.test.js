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
import {
  User,
  Restaurant,
  Order,
  Offer,
  OrderEvent,
  DispatchAssignment,
} from '../src/models/index.js';
import { REDIS_KEYS } from '../src/services/locationService.js';
import { enqueueDispatch } from '../src/services/dispatchService.js';

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
}

describe('M4 â€” async dispatch, offer acceptance races, capacity and expiry', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let restaurant;
  let customer;
  let admin;
  let restLoc;

  const ping = (rider, lat, lng) =>
    h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat, lng, speed_kmh: 0 });

  async function addRider({ lat, lng, capacity = 2 } = {}) {
    const reg = await registerUser(h.agent, { role: 'rider', capacity });
    const rider = { id: reg.user.id, token: reg.token };
    const res = await ping(rider, lat, lng);
    expect(res.status).toBe(200);
    return rider;
  }

  async function resetRiders() {
    const riders = await User.find({ role: 'rider' }).select('_id').lean();
    const pipe = h.ctx.redis.pipeline();
    for (const r of riders) {
      const id = String(r._id);
      pipe.zrem(REDIS_KEYS.geo, id);
      pipe.zrem(REDIS_KEYS.lastSeen, id);
      pipe.srem(REDIS_KEYS.online, id);
      pipe.del(REDIS_KEYS.riderMeta(id));
    }
    await pipe.exec();
    await User.updateMany({ role: 'rider' }, { $set: { isOnline: false } });
  }

  async function makeReadyOrder({ dropoff, restaurantId = restaurant.id, token = customer.token } = {}) {
    const paid = await createPaidOrder(h.agent, {
      token,
      restaurantId,
      items: [{ name: 'Dispatch Pizza', price: 200, qty: 1 }],
      dropoff,
    });
    const ready = await h.agent
      .post(`/api/orders/${paid.order.id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
    return ready.body;
  }

  async function waitForOfferTo(rider, orderId, timeout = 8000) {
    return waitFor(
      async () => {
        const offers = await listOffers(h.agent, rider.id, rider.token);
        return offers.find((o) => o.order_id === orderId) || null;
      },
      { timeout, label: `offer to rider ${rider.id} for order ${orderId}` }
    );
  }

  async function cancelOrder(orderId) {
    const res = await h.agent
      .post(`/api/orders/${orderId}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'CANCELLED', reason: 'test cleanup' });
    expect(res.status).toBe(200);
  }

  async function deliverOrder(orderId, rider) {
    const pickup = await h.agent
      .post(`/api/orders/${orderId}/status`)
      .set(bearer(rider.token))
      .send({ status: 'PICKED_UP' });
    expect(pickup.status).toBe(200);
    const delivered = await h.agent
      .post(`/api/orders/${orderId}/status`)
      .set(bearer(rider.token))
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
  }

  beforeAll(async () => {
    h = await startTestApp({ name: 'm4', config: { offerTimeoutMs: 60_000 } });
    const actors = await seedActors(h.agent, {
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    restaurant = actors.restaurants[0];
    customer = actors.customers[0];
    const adminReg = await registerUser(h.agent, { role: 'admin', email: 'admin-m4@example.test' });
    admin = { id: adminReg.user.id, token: adminReg.token };
    const restDoc = await Restaurant.findById(restaurant.id).lean();
    restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('creates exactly one PENDING offer for the nearest online rider with bounded timeout job', async () => {
    await resetRiders();
    const near = await addRider({ lat: restLoc.lat + 0.002, lng: restLoc.lng });
    const far = await addRider({ lat: restLoc.lat + 0.01, lng: restLoc.lng });
    const order = await makeReadyOrder({
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng, text: 'Dispatch Dropoff' },
    });

    const offer = await waitForOfferTo(near, order.id);
    expect(Object.keys(offer).sort()).toEqual([
      'batched',
      'distance_km',
      'expires_at',
      'offer_id',
      'order_id',
    ]);
    expect(offer.order_id).toBe(order.id);
    expect(offer.batched).toBe(false);
    expect(offer.distance_km).toBeGreaterThan(0.15);
    expect(offer.distance_km).toBeLessThan(0.3);
    const expiresMs = new Date(offer.expires_at).getTime();
    expect(expiresMs).toBeGreaterThan(Date.now() + 50_000);
    expect(expiresMs).toBeLessThan(Date.now() + 65_000);

    // Only the nearest rider was offered; exactly one PENDING offer row exists.
    expect((await listOffers(h.agent, far.id, far.token)).filter((o) => o.order_id === order.id)).toEqual([]);
    expect(await Offer.countDocuments({ orderId: order.id, status: 'PENDING' })).toBe(1);
    const doc = await Offer.findById(offer.offer_id).lean();
    expect(doc.status).toBe('PENDING');
    expect(doc.riderId.toString()).toBe(near.id);
    expect(doc.orderId.toString()).toBe(order.id);
    expect(doc.batched).toBe(false);
    expect(doc.attempt).toBe(0);

    // DB-level invariant: a second PENDING offer for the same order is rejected.
    await expect(
      Offer.create({
        orderId: order.id,
        riderId: far.id,
        restaurantId: restaurant.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).rejects.toMatchObject({ code: 11000 });
    const offerIndexes = await Offer.collection.indexes();
    const uniqPending = offerIndexes.find((idx) => idx.name === 'uniq_pending_offer_per_order');
    expect(uniqPending).toBeTruthy();
    expect(uniqPending.unique).toBe(true);
    expect(uniqPending.partialFilterExpression).toEqual({ status: 'PENDING' });

    // Delayed offer-timeout job exists with bounded cleanup options.
    const timeoutJob = await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${offer.offer_id}`);
    expect(timeoutJob).toBeTruthy();
    expect(timeoutJob.data).toEqual({ offerId: offer.offer_id, orderId: order.id });
    expect(timeoutJob.opts.delay).toBe(60_000);
    expect(timeoutJob.opts.attempts).toBe(1);
    expect(timeoutJob.opts.removeOnComplete).toEqual({ age: 3600, count: 1000 });
    expect(timeoutJob.opts.removeOnFail).toEqual({ age: 86400, count: 1000 });

    // Dispatch job itself was async, single, and has bounded cleanup options.
    const dispatchJob = await h.ctx.queues.dispatch.getJob(`dispatch-${order.id}-0`);
    expect(dispatchJob).toBeTruthy();
    expect(dispatchJob.opts.removeOnComplete).toEqual({ age: 3600, count: 1000 });
    expect(dispatchJob.opts.removeOnFail).toEqual({ age: 86400, count: 1000 });

    // Audit event.
    const events = await OrderEvent.find({ orderId: order.id, type: 'OFFER_CREATED' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0].metadata.offerId).toBe(offer.offer_id);
    expect(events[0].metadata.riderId).toBe(near.id);
    expect(events[0].metadata.batched).toBe(false);

    await cancelOrder(order.id);
    expect((await Offer.findById(offer.offer_id).lean()).status).toBe('CANCELLED');
  });

  it('GET offers lists only PENDING and unexpired offers with ownership enforcement', async () => {
    await resetRiders();
    const r1 = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng });
    const r2 = await addRider({ lat: restLoc.lat + 0.008, lng: restLoc.lng });
    const order = await makeReadyOrder();
    const offer = await waitForOfferTo(r1, order.id);

    const list1 = await listOffers(h.agent, r1.id, r1.token);
    expect(list1).toHaveLength(1);
    expect(list1[0]).toEqual(offer);
    expect(await listOffers(h.agent, r2.id, r2.token)).toEqual([]);

    // Ownership / auth.
    expectError(await h.agent.get(`/api/riders/${r1.id}/offers`).set(bearer(r2.token)), 403, 'FORBIDDEN');
    expectError(await h.agent.get(`/api/riders/${r1.id}/offers`).set(bearer(customer.token)), 403, 'FORBIDDEN');
    expectError(await h.agent.get(`/api/riders/${r1.id}/offers`), 401, 'UNAUTHORIZED');
    expectError(await h.agent.get('/api/riders/bad-id/offers').set(bearer(r1.token)), 400, 'VALIDATION_ERROR');
    expectError(
      await h.agent.get('/api/riders/0000000000000000000000ee/offers').set(bearer(admin.token)),
      404,
      'RIDER_NOT_FOUND'
    );
    const asAdmin = await h.agent.get(`/api/riders/${r1.id}/offers`).set(bearer(admin.token));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.offers).toEqual([offer]);

    // Expired-but-PENDING offers (time passed, timeout worker not yet run) are filtered out.
    await Offer.updateOne(
      { _id: offer.offer_id },
      { $set: { expiresAt: new Date(Date.now() - 1500) } }
    );
    expect(await listOffers(h.agent, r1.id, r1.token)).toEqual([]);

    // Non-PENDING offers are filtered out.
    await Offer.updateOne(
      { _id: offer.offer_id },
      { $set: { expiresAt: new Date(Date.now() + 60_000), status: 'EXPIRED' } }
    );
    expect(await listOffers(h.agent, r1.id, r1.token)).toEqual([]);
    await Offer.updateOne({ _id: offer.offer_id }, { $set: { status: 'PENDING' } });
    expect(await listOffers(h.agent, r1.id, r1.token)).toHaveLength(1);

    await cancelOrder(order.id);
  });

  it('accepting an offer atomically assigns rider and order; concurrent accepts succeed exactly once', async () => {
    await resetRiders();
    const r1 = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng });
    const r2 = await addRider({ lat: restLoc.lat + 0.008, lng: restLoc.lng });
    const order = await makeReadyOrder();
    const offer = await waitForOfferTo(r1, order.id);

    // Path / ownership / input protection.
    expectError(
      await acceptOfferRequest(h.agent, r2.id, offer.offer_id, r2.token),
      403,
      'FORBIDDEN'
    );
    expectError(
      await acceptOfferRequest(h.agent, r2.id, offer.offer_id, r1.token),
      403,
      'FORBIDDEN'
    );
    expectError(
      await acceptOfferRequest(h.agent, r1.id, '0000000000000000000000dd', r1.token),
      404,
      'OFFER_NOT_FOUND'
    );
    expectError(await acceptOfferRequest(h.agent, r1.id, 'not-an-id', r1.token), 400, 'VALIDATION_ERROR');
    expectError(
      await acceptOfferRequest(h.agent, 'not-an-id', offer.offer_id, r1.token),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await acceptOfferRequest(h.agent, r1.id, offer.offer_id, customer.token),
      403,
      'FORBIDDEN'
    );
    const noAuth = await h.agent.post(`/api/riders/${r1.id}/offers/${offer.offer_id}/accept`);
    expectError(noAuth, 401, 'UNAUTHORIZED');

    // Concurrent accept race on the same offer: exactly one winner.
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => acceptOfferRequest(h.agent, r1.id, offer.offer_id, r1.token))
    );
    const winners = responses.filter((r) => r.status === 200);
    const losers = responses.filter((r) => r.status !== 200);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(5);
    for (const loser of losers) {
      expectError(loser, 409, 'OFFER_ALREADY_RESOLVED');
    }
    const body = winners[0].body;
    expect(body).toEqual({
      offer_id: offer.offer_id,
      order_id: order.id,
      status: 'ACCEPTED',
      rider_active_count: 1,
      batched: false,
      batch_group_id: null,
    });

    // Durable state after commit.
    const storedOrder = await Order.findById(order.id).lean();
    expect(storedOrder.status).toBe('READY');
    expect(storedOrder.assignedRiderId.toString()).toBe(r1.id);
    expect(storedOrder.assignedAt).toBeInstanceOf(Date);
    const storedOffer = await Offer.findById(offer.offer_id).lean();
    expect(storedOffer.status).toBe('ACCEPTED');
    expect(storedOffer.respondedAt).toBeInstanceOf(Date);
    const rider = await User.findById(r1.id).lean();
    expect(rider.activeOrderCount).toBe(1);
    expect(rider.activeOrderIds.map(String)).toEqual([order.id]);
    expect(await DispatchAssignment.countDocuments({ orderId: order.id, status: 'ACTIVE' })).toBe(1);
    const assignment = await DispatchAssignment.findOne({ orderId: order.id }).lean();
    expect(assignment.riderId.toString()).toBe(r1.id);
    expect(assignment.offerId.toString()).toBe(offer.offer_id);
    expect(assignment.status).toBe('ACTIVE');
    expect(await h.ctx.redis.sismember(REDIS_KEYS.riderActive(r1.id), order.id)).toBe(1);
    expect(await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${offer.offer_id}`)).toBeFalsy();
    const acceptedEvent = await OrderEvent.findOne({ orderId: order.id, type: 'OFFER_ACCEPTED' }).lean();
    expect(acceptedEvent).toBeTruthy();
    expect(acceptedEvent.actorRole).toBe('rider');
    expect(acceptedEvent.metadata.offerId).toBe(offer.offer_id);

    // Second rider cannot be assigned while the order has an ACTIVE assignment (partial unique index).
    await expect(
      DispatchAssignment.create({
        orderId: order.id,
        riderId: r2.id,
        offerId: offer.offer_id,
        status: 'ACTIVE',
      })
    ).rejects.toMatchObject({ code: 11000 });
    const indexes = await DispatchAssignment.collection.indexes();
    const uniqActive = indexes.find((idx) => idx.name === 'uniq_active_assignment_per_order');
    expect(uniqActive).toBeTruthy();
    expect(uniqActive.unique).toBe(true);
    expect(uniqActive.partialFilterExpression).toEqual({ status: 'ACTIVE' });

    // The partial index allows a new ACTIVE assignment only after RELEASED.
    const dummyOrderId = storedOrder._id;
    await DispatchAssignment.updateMany(
      { orderId: dummyOrderId, status: 'ACTIVE' },
      { $set: { status: 'RELEASED', releasedAt: new Date() } }
    );
    const freshActive = await DispatchAssignment.create({
      orderId: dummyOrderId,
      riderId: r2.id,
      offerId: offer.offer_id,
      status: 'ACTIVE',
    });
    expect(freshActive.status).toBe('ACTIVE');
    // Restore rider load for cleanliness.
    await User.updateOne({ _id: r1.id }, { $set: { activeOrderCount: 0, activeOrderIds: [] } });
  });

  it('capacity race: 3 simultaneous accepts with capacity 2 â†’ exactly 2 succeed, 1 gets RIDER_AT_CAPACITY', async () => {
    await resetRiders();
    const rider = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng, capacity: 2 });
    const pairs = [];
    for (let i = 0; i < 3; i += 1) {
      const order = await makeReadyOrder({
        dropoff: { lat: restLoc.lat + 0.02 + i * 0.001, lng: restLoc.lng, text: `Cap ${i}` },
      });
      const offer = await waitForOfferTo(rider, order.id);
      pairs.push({ order, offer });
    }
    expect(await Offer.countDocuments({ orderId: { $in: pairs.map((p) => p.order.id) }, status: 'PENDING' })).toBe(3);

    const responses = await Promise.all(
      pairs.map((p) => acceptOfferRequest(h.agent, rider.id, p.offer.offer_id, rider.token))
    );
    const successes = responses.map((r, i) => ({ r, i })).filter((x) => x.r.status === 200);
    const failures = responses.map((r, i) => ({ r, i })).filter((x) => x.r.status !== 200);
    expect(successes).toHaveLength(2);
    expect(failures).toHaveLength(1);
    expectError(failures[0].r, 409, 'RIDER_AT_CAPACITY');

    const failedPair = pairs[failures[0].i];
    const successfulPairs = successes.map((x) => pairs[x.i]);

    const riderDoc = await User.findById(rider.id).lean();
    expect(riderDoc.activeOrderCount).toBe(2);
    expect(riderDoc.activeOrderIds).toHaveLength(2);
    expect(riderDoc.activeOrderIds.map(String).sort()).toEqual(
      successfulPairs.map((p) => p.order.id).sort()
    );
    expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'ACTIVE' })).toBe(2);
    expect(await Offer.countDocuments({ riderId: rider.id, status: 'ACCEPTED' })).toBe(2);
    expect(await Offer.countDocuments({ riderId: rider.id, status: 'PENDING' })).toBe(1);

    for (const p of successfulPairs) {
      const o = await Order.findById(p.order.id).lean();
      expect(o.assignedRiderId.toString()).toBe(rider.id);
      expect(await DispatchAssignment.countDocuments({ orderId: p.order.id, status: 'ACTIVE' })).toBe(1);
    }
    // Failed transaction rolled back fully: offer still PENDING, order unassigned, no assignment row.
    const failedOrder = await Order.findById(failedPair.order.id).lean();
    expect(failedOrder.assignedRiderId).toBeNull();
    expect((await Offer.findById(failedPair.offer.offer_id).lean()).status).toBe('PENDING');
    expect(await DispatchAssignment.countDocuments({ orderId: failedPair.order.id })).toBe(0);

    // Retrying while still at capacity fails atomically again.
    const retry = await acceptOfferRequest(h.agent, rider.id, failedPair.offer.offer_id, rider.token);
    expectError(retry, 409, 'RIDER_AT_CAPACITY');
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(2);

    // Deliver the two accepted orders: capacity is released exactly twice.
    for (const p of successfulPairs) {
      await deliverOrder(p.order.id, rider);
    }
    const freed = await User.findById(rider.id).lean();
    expect(freed.activeOrderCount).toBe(0);
    expect(freed.activeOrderIds).toHaveLength(0);
    expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'RELEASED' })).toBe(2);

    // The still-valid pending offer can now be accepted.
    const nowAccepted = await acceptOfferRequest(
      h.agent,
      rider.id,
      failedPair.offer.offer_id,
      rider.token
    );
    expect(nowAccepted.status).toBe(200);
    expect(nowAccepted.body.rider_active_count).toBe(1);
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(1);
    await deliverOrder(failedPair.order.id, rider);
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
  });

  it('an offline rider cannot accept an offer (409 RIDER_OFFLINE) until back online', async () => {
    await resetRiders();
    const rider = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng });
    const order = await makeReadyOrder();
    const offer = await waitForOfferTo(rider, order.id);

    await User.updateOne({ _id: rider.id }, { $set: { isOnline: false } });
    const offlineRes = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expectError(offlineRes, 409, 'RIDER_OFFLINE');
    expect((await Offer.findById(offer.offer_id).lean()).status).toBe('PENDING');
    expect((await Order.findById(order.id).lean()).assignedRiderId).toBeNull();
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
    expect(await DispatchAssignment.countDocuments({ orderId: order.id })).toBe(0);

    await User.updateOne({ _id: rider.id }, { $set: { isOnline: true } });
    const ok = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expect(ok.status).toBe(200);
    expect(ok.body.rider_active_count).toBe(1);
  });

  it('accepting an offer past its expiresAt returns 410 OFFER_EXPIRED even before the timeout job runs', async () => {
    await resetRiders();
    const rider = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng });
    const order = await makeReadyOrder();
    const offer = await waitForOfferTo(rider, order.id);

    await Offer.updateOne(
      { _id: offer.offer_id },
      { $set: { expiresAt: new Date(Date.now() - 1500) } }
    );
    const res = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expectError(res, 410, 'OFFER_EXPIRED');
    // Retrying still returns 410: no partial assignment happened.
    const res2 = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expectError(res2, 410, 'OFFER_EXPIRED');
    expect((await Offer.findById(offer.offer_id).lean()).status).toBe('PENDING');
    expect((await Order.findById(order.id).lean()).assignedRiderId).toBeNull();
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
    expect(await DispatchAssignment.countDocuments({ orderId: order.id })).toBe(0);
    expect((await listOffers(h.agent, rider.id, rider.token)).find((o) => o.order_id === order.id)).toBeUndefined();

    await cancelOrder(order.id);
  });

  it('re-dispatching while a PENDING offer exists never creates a second offer', async () => {
    await resetRiders();
    const rider = await addRider({ lat: restLoc.lat + 0.001, lng: restLoc.lng });
    const order = await makeReadyOrder();
    const offer = await waitForOfferTo(rider, order.id);

    await enqueueDispatch(h.ctx, order.id, 9);
    await sleep(500);
    expect(await Offer.countDocuments({ orderId: order.id, status: 'PENDING' })).toBe(1);
    expect(await Offer.countDocuments({ orderId: order.id })).toBe(1);
    expect(await OrderEvent.countDocuments({ orderId: order.id, type: 'OFFER_CREATED' })).toBe(1);
    expect((await Offer.findById(offer.offer_id).lean()).status).toBe('PENDING');

    await cancelOrder(order.id);
    expect((await Offer.findById(offer.offer_id).lean()).status).toBe('CANCELLED');
  });

  it('offer timeout worker expires offers, excludes riders, re-dispatches, then stops at max retries', async () => {
    const h2 = await startTestApp({
      name: 'm4-expiry',
      config: { offerTimeoutMs: 650, dispatchMaxRetries: 2 },
    });
    try {
      const actors = await seedActors(h2.agent, {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];
      const restDoc = await Restaurant.findById(rest.id).lean();
      const loc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };

      const regA = await registerUser(h2.agent, { role: 'rider', capacity: 2 });
      const rA = { id: regA.user.id, token: regA.token };
      const regB = await registerUser(h2.agent, { role: 'rider', capacity: 2 });
      const rB = { id: regB.user.id, token: regB.token };
      expect(
        (
          await h2.agent
            .post(`/api/riders/${rA.id}/location`)
            .set(bearer(rA.token))
            .send({ lat: loc.lat + 0.001, lng: loc.lng, speed_kmh: 0 })
        ).status
      ).toBe(200);
      expect(
        (
          await h2.agent
            .post(`/api/riders/${rB.id}/location`)
            .set(bearer(rB.token))
            .send({ lat: loc.lat + 0.009, lng: loc.lng, speed_kmh: 0 })
        ).status
      ).toBe(200);

      const paid = await createPaidOrder(h2.agent, {
        token: cust.token,
        restaurantId: rest.id,
        items: [{ name: 'Expiry Pizza', price: 200, qty: 1 }],
        dropoff: { lat: loc.lat + 0.02, lng: loc.lng, text: 'Expiry Dropoff' },
      });
      const orderId = paid.order.id;
      const ready = await h2.agent
        .post(`/api/orders/${orderId}/status`)
        .set(bearer(rest.token))
        .send({ status: 'READY' });
      expect(ready.status).toBe(200);

      // Offer #1 â†’ nearest rider rA.
      const offerA = await waitFor(
        async () => Offer.findOne({ orderId, riderId: rA.id }).lean(),
        { timeout: 6000, label: 'offer A created' }
      );
      expect(offerA.status).toBe('PENDING');

      // Timeout worker expires offer A and excludes rA.
      const expiredA = await waitFor(
        async () => {
          const o = await Offer.findById(offerA._id).lean();
          return o.status === 'EXPIRED' ? o : null;
        },
        { timeout: 6000, label: 'offer A expired by worker' }
      );
      expect(expiredA.respondedAt).toBeInstanceOf(Date);
      const expiredEvent = await waitFor(
        () =>
          OrderEvent.findOne({
            orderId,
            type: 'OFFER_EXPIRED',
            'metadata.offerId': String(offerA._id),
          }).lean(),
        { timeout: 4000, label: 'OFFER_EXPIRED audit event for offer A' }
      );
      expect(expiredEvent.reason).toBe('OFFER_TIMEOUT');

      // Offer #2 â†’ rB (rA excluded), same order, new offer id.
      const offerB = await waitFor(
        async () => Offer.findOne({ orderId, riderId: rB.id }).lean(),
        { timeout: 6000, label: 'offer B created' }
      );
      expect(String(offerB._id)).not.toBe(String(offerA._id));
      expect(offerB.attempt).toBe(1);

      const expiredB = await waitFor(
        async () => {
          const o = await Offer.findById(offerB._id).lean();
          return o.status === 'EXPIRED' ? o : null;
        },
        { timeout: 6000, label: 'offer B expired by worker' }
      );
      expect(expiredB.status).toBe('EXPIRED');

      // Both riders excluded â†’ NO_RIDER_AVAILABLE with retryable:false (dispatchMaxRetries=2).
      const noRider = await waitFor(
        async () =>
          OrderEvent.findOne({
            orderId,
            type: 'NO_RIDER_AVAILABLE',
            'metadata.attempt': 2,
          }).lean(),
        { timeout: 8000, label: 'NO_RIDER_AVAILABLE after both riders excluded' }
      );
      expect(noRider.metadata.retryable).toBe(false);
      expect(noRider.metadata.excluded_riders.map(String).sort()).toEqual([rA.id, rB.id].sort());
      expect(await Offer.countDocuments({ orderId })).toBe(2);
      const finalOrder = await Order.findById(orderId).lean();
      expect(finalOrder.status).toBe('READY');
      expect(finalOrder.assignedRiderId).toBeNull();
      expect(finalOrder.excludedRiderIds.map(String).sort()).toEqual([rA.id, rB.id].sort());
      expect(await DispatchAssignment.countDocuments({ orderId })).toBe(0);
      // No pending retry remains for the exhausted order.
      await sleep(300);
      const delayed = await h2.ctx.queues.dispatch.getDelayed();
      expect(delayed.filter((j) => j.data?.orderId === orderId)).toHaveLength(0);
    } finally {
      await h2.close();
    }
  });

  it('no riders available: records diagnostics and retries with 2s/4s backoff up to DISPATCH_MAX_RETRIES', async () => {
    const h2 = await startTestApp({
      name: 'm4-backoff',
      config: { dispatchMaxRetries: 2, offerTimeoutMs: 60_000 },
    });
    try {
      const actors = await seedActors(h2.agent, {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];
      const paid = await createPaidOrder(h2.agent, {
        token: cust.token,
        restaurantId: rest.id,
        items: [{ name: 'No Rider Pizza', price: 200, qty: 1 }],
      });
      const orderId = paid.order.id;
      const startedAt = Date.now();
      const ready = await h2.agent
        .post(`/api/orders/${orderId}/status`)
        .set(bearer(rest.token))
        .send({ status: 'READY' });
      expect(ready.status).toBe(200);

      // Attempt 0 runs immediately, records diagnostics, schedules attempt 1 in 2000ms.
      const ev0 = await waitFor(
        async () => OrderEvent.findOne({ orderId, type: 'NO_RIDER_AVAILABLE', 'metadata.attempt': 0 }).lean(),
        { timeout: 5000, label: 'attempt 0 NO_RIDER_AVAILABLE' }
      );
      expect(ev0.metadata.retryable).toBe(true);
      expect(ev0.metadata.radii_tried).toEqual([2, 4, 8, 15]);
      expect(ev0.metadata.excluded_riders).toEqual([]);
      expect(ev0.metadata.surge_multiplier).toBe(1);

      const job1 = await waitFor(
        async () => {
          const jobs = await h2.ctx.queues.dispatch.getDelayed();
          return jobs.find((j) => j.data?.orderId === orderId && j.data?.attempt === 1) || null;
        },
        { timeout: 1900, interval: 30, label: 'delayed retry attempt 1 (2000ms delay)' }
      );
      expect(job1.opts.delay).toBe(2000);
      expect(job1.id).toBe(`dispatch-${orderId}-1`);
      expect(job1.opts.removeOnComplete).toEqual({ age: 3600, count: 1000 });
      expect(job1.opts.removeOnFail).toEqual({ age: 86400, count: 1000 });

      // Attempt 1 runs ~2s after READY and schedules attempt 2 with 4000ms delay.
      const ev1 = await waitFor(
        async () => OrderEvent.findOne({ orderId, type: 'NO_RIDER_AVAILABLE', 'metadata.attempt': 1 }).lean(),
        { timeout: 5000, label: 'attempt 1 NO_RIDER_AVAILABLE' }
      );
      expect(ev1.metadata.retryable).toBe(true);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1800);

      const job2 = await waitFor(
        async () => {
          const jobs = await h2.ctx.queues.dispatch.getDelayed();
          return jobs.find((j) => j.data?.orderId === orderId && j.data?.attempt === 2) || null;
        },
        { timeout: 1900, interval: 30, label: 'delayed retry attempt 2 (4000ms delay)' }
      );
      expect(job2.opts.delay).toBe(4000);
      expect(job2.id).toBe(`dispatch-${orderId}-2`);

      // Attempt 2 runs ~4s later and is the final one (retryable:false).
      const ev2 = await waitFor(
        async () => OrderEvent.findOne({ orderId, type: 'NO_RIDER_AVAILABLE', 'metadata.attempt': 2 }).lean(),
        { timeout: 7000, label: 'attempt 2 NO_RIDER_AVAILABLE (exhausted)' }
      );
      expect(ev2.metadata.retryable).toBe(false);
      expect(ev2.metadata.radii_tried).toEqual([2, 4, 8, 15]);

      await sleep(300);
      const delayedAfter = await h2.ctx.queues.dispatch.getDelayed();
      expect(delayedAfter.filter((j) => j.data?.orderId === orderId)).toHaveLength(0);
      expect(await OrderEvent.countDocuments({ orderId, type: 'NO_RIDER_AVAILABLE' })).toBe(3);
      const stored = await Order.findById(orderId).lean();
      expect(stored.status).toBe('READY');
      expect(stored.assignedRiderId).toBeNull();
      expect(await Offer.countDocuments({ orderId })).toBe(0);
      expect(await DispatchAssignment.countDocuments({ orderId })).toBe(0);
    } finally {
      await h2.close();
    }
  });
});
