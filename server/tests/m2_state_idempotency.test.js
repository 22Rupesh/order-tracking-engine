import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startTestApp,
  seedActors,
  registerUser,
  bearer,
  createOrderRequest,
  createPaidOrder,
  listOffers,
  acceptOfferRequest,
  waitFor,
  DEFAULT_ITEMS,
} from './helpers/app.js';
import {
  Order,
  OrderEvent,
  Offer,
  IdempotencyKey,
  DispatchAssignment,
  Restaurant,
  User,
} from '../src/models/index.js';
import { geohashZone } from '../src/utils/geohash.js';
import { REDIS_KEYS } from '../src/services/locationService.js';
import { computeEta } from '../src/services/etaService.js';

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
}

describe('M2 — order creation idempotency and order state machine', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let rider;
  let restaurantA;
  let restaurantB;
  let customerA;
  let customerB;
  let admin;
  let rest0Loc;
  let firstOrder;
  let firstKey;
  let firstPayload;

  async function waitForOrderOffer(orderId, { riderId = rider.id, minCount = 1 } = {}) {
    return waitFor(
      async () => {
        const offers = await listOffers(h.agent, riderId, rider.token);
        const matching = offers.filter((o) => o.order_id === orderId);
        return matching.length >= minCount ? matching : null;
      },
      { timeout: 8000, label: `offer for order ${orderId}` }
    );
  }

  beforeAll(async () => {
    h = await startTestApp({ name: 'm2', config: { offerTimeoutMs: 25_000 } });
    const actors = await seedActors(h.agent, {
      riders: 1,
      restaurants: 2,
      customers: 2,
      rider_capacity: 2,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    rider = actors.riders[0];
    restaurantA = actors.restaurants[0];
    restaurantB = actors.restaurants[1];
    customerA = actors.customers[0];
    customerB = actors.customers[1];
    const adminReg = await registerUser(h.agent, { role: 'admin', email: 'admin-m2@example.test' });
    admin = { id: adminReg.user.id, token: adminReg.token };
    const restDoc = await Restaurant.findById(restaurantA.id).lean();
    rest0Loc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
    // Make sure no surge key from another run affects the deterministic totals.
    await h.ctx.redis.del(`surge:zone:${geohashZone(rest0Loc.lat, rest0Loc.lng)}`);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('creates an order with server-computed totals and replays identical JSON', async () => {
    firstKey = `idem-${randomUUID()}`;
    firstPayload = {
      restaurant_id: restaurantA.id,
      items: [
        { name: 'Margherita Pizza', price: 250, qty: 2 },
        { name: 'Coke', price: 60, qty: 1 },
      ],
      delivery_address: { lat: 12.98, lng: 77.61, text: '12 Test Street' },
      total: 1, // must be ignored: totals are server-computed
      subtotal: 99999,
      sabotage: true,
    };
    const created = await createOrderRequest(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      items: firstPayload.items,
      deliveryAddress: firstPayload.delivery_address,
      idempotencyKey: firstKey,
      extra: { total: 1, subtotal: 99999, sabotage: true },
    });
    expect(created.status).toBe(201);
    expect(created.headers['x-idempotent-replay']).toBeUndefined();
    firstOrder = created.body;
    expect(firstOrder.id).toMatch(/^[0-9a-f]{24}$/);
    expect(typeof firstOrder.id).toBe('string');
    expect(firstOrder.status).toBe('PLACED');
    expect(firstOrder.payment_status).toBe('PENDING');
    expect(firstOrder.subtotal).toBe(560);
    expect(firstOrder.delivery_fee).toBe(2.99);
    expect(firstOrder.surge_multiplier).toBe(1);
    expect(typeof firstOrder.total).toBe('number');
    expect(firstOrder.total).toBeCloseTo(562.99, 2);
    expect(firstOrder.assigned_rider_id).toBeNull();
    expect(firstOrder.batch_group_id).toBeNull();
    expect(firstOrder.customer_id).toBe(customerA.id);
    expect(firstOrder.restaurant_id).toBe(restaurantA.id);
    expect(firstOrder.dropoff).toEqual({ lat: 12.98, lng: 77.61, text: '12 Test Street' });
    expect(firstOrder.delivery_address).toEqual(firstOrder.dropoff);
    expect(typeof firstOrder.eta_seconds).toBe('number');
    expect(typeof firstOrder.eta_iso).toBe('string');
    expect(firstOrder.rider_location).toBeNull();
    expect(Array.isArray(firstOrder.events)).toBe(true);
    expect(firstOrder.events.map((e) => e.type)).toContain('ORDER_PLACED');

    // Replay with the same key + identical payload.
    const replay = await h.agent
      .post('/api/orders')
      .set(bearer(customerA.token))
      .set('Idempotency-Key', firstKey)
      .send({ ...firstPayload });
    expect(replay.status).toBe(200);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body).toEqual(firstOrder);

    // Exactly one order and one stored idempotency record.
    const orders = await Order.find({ customerId: customerA.id, 'dropoff.text': '12 Test Street' }).lean();
    expect(orders).toHaveLength(1);
    expect(String(orders[0]._id)).toBe(firstOrder.id);
    const keyDoc = await IdempotencyKey.findOne({ key: firstKey, userId: customerA.id }).lean();
    expect(keyDoc.status).toBe('COMPLETED');
    expect(keyDoc.statusCode).toBe(201);
    expect(await OrderEvent.countDocuments({ orderId: firstOrder.id, type: 'ORDER_PLACED' })).toBe(1);

    // GET /api/orders/:id returns the same contract.
    const fetched = await h.agent.get(`/api/orders/${firstOrder.id}`).set(bearer(customerA.token));
    expect(fetched.status).toBe(200);
    expect(fetched.body.id).toBe(firstOrder.id);
    expect(fetched.body.total).toBe(firstOrder.total);
    expect(fetched.body.status).toBe('PLACED');
    expect(fetched.body.payment_status).toBe('PENDING');
    expect(fetched.body).toHaveProperty('assigned_rider_id');
    expect(fetched.body).toHaveProperty('eta_seconds');
    expect(fetched.body).toHaveProperty('eta_iso');
    expect(fetched.body).toHaveProperty('rider_location');
    expect(fetched.body).toHaveProperty('batch_group_id');
    expect(Array.isArray(fetched.body.events)).toBe(true);
  });

  it('falls back to restaurant menu prices when item price is omitted', async () => {
    const created = await createOrderRequest(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      items: [{ name: 'Coke', qty: 3 }],
    });
    expect(created.status).toBe(201);
    expect(created.body.subtotal).toBe(180);
    expect(created.body.items).toEqual([{ name: 'Coke', price: 60, qty: 3 }]);
    expect(created.body.total).toBeCloseTo(182.99, 2);
  });

  it('applies a surge multiplier from surge:zone:<geohash5> (clamped at 2.0)', async () => {
    const zone = geohashZone(rest0Loc.lat, rest0Loc.lng);
    await h.ctx.redis.set(`surge:zone:${zone}`, '1.5', 'EX', 120);
    try {
      const created = await createOrderRequest(h.agent, {
        token: customerA.token,
        restaurantId: restaurantA.id,
        items: [{ name: 'Surge Special', price: 500, qty: 1 }],
      });
      expect(created.status).toBe(201);
      expect(created.body.surge_multiplier).toBe(1.5);
      expect(created.body.subtotal).toBe(500);
      expect(created.body.total).toBeCloseTo(752.99, 2);

      await h.ctx.redis.set(`surge:zone:${zone}`, '9', 'EX', 120);
      const clamped = await createOrderRequest(h.agent, {
        token: customerA.token,
        restaurantId: restaurantA.id,
        items: [{ name: 'Cap Special', price: 500, qty: 1 }],
      });
      expect(clamped.status).toBe(201);
      expect(clamped.body.surge_multiplier).toBe(2);
      expect(clamped.body.total).toBeCloseTo(1002.99, 2);
    } finally {
      await h.ctx.redis.del(`surge:zone:${zone}`);
    }
  });

  it('rejects reusing an Idempotency-Key with a different payload (409) and missing key (400)', async () => {
    const conflict = await createOrderRequest(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      items: [{ name: 'Margherita Pizza', price: 250, qty: 3 }],
      deliveryAddress: { lat: 12.98, lng: 77.61, text: '12 Test Street' },
      idempotencyKey: firstKey,
    });
    expectError(conflict, 409, 'IDEMPOTENCY_CONFLICT');

    const missing = await h.agent
      .post('/api/orders')
      .set(bearer(customerA.token))
      .send({ restaurant_id: restaurantA.id, items: DEFAULT_ITEMS });
    expectError(missing, 400, 'MISSING_IDEMPOTENCY_KEY');

    const blank = await h.agent
      .post('/api/orders')
      .set(bearer(customerA.token))
      .set('Idempotency-Key', '   ')
      .send({ restaurant_id: restaurantA.id, items: DEFAULT_ITEMS });
    expectError(blank, 400, 'MISSING_IDEMPOTENCY_KEY');

    // First order is untouched by the rejected conflict.
    const stored = await Order.findById(firstOrder.id).lean();
    expect(stored.status).toBe('PLACED');
    expect(stored.total).toBeCloseTo(562.99, 2);
  });

  it('concurrent identical POSTs with one Idempotency-Key create exactly one order', async () => {
    const key = `idem-race-${randomUUID()}`;
    const text = `Race Address ${randomUUID()}`;
    const body = {
      restaurant_id: restaurantA.id,
      items: [{ name: 'Race Pizza', price: 200, qty: 1 }],
      delivery_address: { lat: 12.975, lng: 77.6, text },
    };
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        h.agent
          .post('/api/orders')
          .set(bearer(customerA.token))
          .set('Idempotency-Key', key)
          .send(body)
      )
    );
    const created = responses.filter((r) => r.status === 201);
    const replayed = responses.filter((r) => r.status === 200);
    expect(created).toHaveLength(1);
    expect(replayed).toHaveLength(9);
    expect(created[0].headers['x-idempotent-replay']).toBeUndefined();
    for (const r of replayed) {
      expect(r.headers['x-idempotent-replay']).toBe('true');
      expect(r.body).toEqual(created[0].body);
    }
    const orders = await Order.find({ customerId: customerA.id, 'dropoff.text': text }).lean();
    expect(orders).toHaveLength(1);
    expect(String(orders[0]._id)).toBe(created[0].body.id);
    expect(await IdempotencyKey.countDocuments({ key, userId: customerA.id })).toBe(1);
    expect(await OrderEvent.countDocuments({ orderId: orders[0]._id, type: 'ORDER_PLACED' })).toBe(1);
  });

  it('only customers and admins may create orders', async () => {
    const asRestaurant = await createOrderRequest(h.agent, {
      token: restaurantA.token,
      restaurantId: restaurantB.id,
    });
    expectError(asRestaurant, 403, 'FORBIDDEN');
    const asRider = await createOrderRequest(h.agent, {
      token: rider.token,
      restaurantId: restaurantA.id,
    });
    expectError(asRider, 403, 'FORBIDDEN');
    const asAdmin = await createOrderRequest(h.agent, {
      token: admin.token,
      restaurantId: restaurantA.id,
      items: [{ name: 'Admin Order', price: 100, qty: 1 }],
    });
    expect(asAdmin.status).toBe(201);
    expect(asAdmin.body.customer_id).toBe(admin.id);
  });

  it('GET /api/orders/:id enforces ownership and returns 404/400 correctly', async () => {
    const url = `/api/orders/${firstOrder.id}`;
    expect((await h.agent.get(url).set(bearer(customerA.token))).status).toBe(200);
    expect((await h.agent.get(url).set(bearer(customerB.token))).status).toBe(403);
    expect((await h.agent.get(url).set(bearer(restaurantA.token))).status).toBe(200);
    const otherRest = await h.agent.get(url).set(bearer(restaurantB.token));
    expectError(otherRest, 403, 'FORBIDDEN');
    expect((await h.agent.get(url).set(bearer(admin.token))).status).toBe(200);
    const asRider = await h.agent.get(url).set(bearer(rider.token));
    expectError(asRider, 403, 'FORBIDDEN');

    const badId = await h.agent.get('/api/orders/zzz').set(bearer(customerA.token));
    expectError(badId, 400, 'VALIDATION_ERROR');
    const missing = await h.agent
      .get('/api/orders/0000000000000000000000aa')
      .set(bearer(customerA.token));
    expectError(missing, 404, 'ORDER_NOT_FOUND');
  });

  it('PLACED state: payment gate, role/ownership checks, cancellation and terminal states', async () => {
    const created = await createOrderRequest(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      items: [{ name: 'FSM Item', price: 100, qty: 1 }],
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const status = (token, body) =>
      h.agent.post(`/api/orders/${id}/status`).set(bearer(token)).send(body);

    // Unpaid: restaurant/admin cannot ACCEPT.
    expectError(await status(restaurantA.token, { status: 'ACCEPTED' }), 409, 'PAYMENT_REQUIRED');
    expectError(await status(admin.token, { status: 'ACCEPTED' }), 409, 'PAYMENT_REQUIRED');
    // Role / ownership.
    expectError(await status(customerA.token, { status: 'ACCEPTED' }), 403, 'FORBIDDEN');
    expectError(await status(restaurantB.token, { status: 'ACCEPTED' }), 403, 'FORBIDDEN');
    expectError(await status(restaurantB.token, { status: 'CANCELLED' }), 403, 'FORBIDDEN');
    expectError(await status(customerB.token, { status: 'CANCELLED' }), 403, 'FORBIDDEN');
    expectError(await status(rider.token, { status: 'CANCELLED' }), 403, 'FORBIDDEN');
    // Illegal jumps.
    expectError(await status(restaurantA.token, { status: 'READY' }), 409, 'INVALID_STATE_TRANSITION');
    expectError(await status(admin.token, { status: 'PICKED_UP' }), 409, 'INVALID_STATE_TRANSITION');
    expectError(await status(admin.token, { status: 'DELIVERED' }), 409, 'INVALID_STATE_TRANSITION');
    expectError(await status(restaurantA.token, { status: 'SHIPPED' }), 400, 'VALIDATION_ERROR');
    expectError(await status(restaurantA.token, {}), 400, 'VALIDATION_ERROR');
    // Keep status unchanged after rejected attempts.
    expect((await Order.findById(id).lean()).status).toBe('PLACED');

    // Customer cancels own PLACED order.
    const cancelled = await status(customerA.token, {
      status: 'CANCELLED',
      reason: 'Changed my mind',
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.cancel_reason).toBe('Changed my mind');
    expect(cancelled.body.cancelled_at).toBeTypeOf('string');
    expect(cancelled.body.events.at(-1)).toMatchObject({
      type: 'STATUS_CHANGED',
      from: 'PLACED',
      to: 'CANCELLED',
      reason: 'Changed my mind',
      actor_role: 'customer',
    });

    // Terminal states reject every outgoing transition.
    for (const [token, target] of [
      [admin.token, 'ACCEPTED'],
      [restaurantA.token, 'CANCELLED'],
      [customerA.token, 'CANCELLED'],
      [admin.token, 'DELIVERED'],
    ]) {
      expectError(await status(token, { status: target }), 409, 'INVALID_STATE_TRANSITION');
    }
    expect((await Order.findById(id).lean()).status).toBe('CANCELLED');

    // Restaurant may cancel a PLACED order too.
    const second = await createOrderRequest(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
    });
    const byRestaurant = await h.agent
      .post(`/api/orders/${second.body.id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'CANCELLED', reason: 'Out of stock' });
    expect(byRestaurant.status).toBe(200);
    expect(byRestaurant.body.status).toBe('CANCELLED');
  });

  it('payment webhook moves PLACED→ACCEPTED; ACCEPTED can be cancelled by customer/restaurant/admin', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      items: [{ name: 'Paid Item', price: 150, qty: 1 }],
    });
    expect(paid.paid.payment_status).toBe('PAID');
    expect(paid.paid.status).toBe('ACCEPTED');

    const stored = await Order.findById(paid.order.id).lean();
    expect(stored.status).toBe('ACCEPTED');
    expect(stored.paymentStatus).toBe('PAID');
    expect(stored.paidAt).toBeInstanceOf(Date);
    expect(stored.acceptedAt).toBeInstanceOf(Date);

    const asCustomer = await h.agent
      .post(`/api/orders/${paid.order.id}/status`)
      .set(bearer(customerA.token))
      .send({ status: 'CANCELLED', reason: 'Wrong address' });
    expect(asCustomer.status).toBe(200);
    expect(asCustomer.body.status).toBe('CANCELLED');

    // Restaurant cancels another ACCEPTED order.
    const paid2 = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
    });
    const asRest = await h.agent
      .post(`/api/orders/${paid2.order.id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'CANCELLED' });
    expect(asRest.status).toBe(200);

    // Admin cancels another ACCEPTED order.
    const paid3 = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
    });
    const asAdmin = await h.agent
      .post(`/api/orders/${paid3.order.id}/status`)
      .set(bearer(admin.token))
      .send({ status: 'CANCELLED' });
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.status).toBe('CANCELLED');
  });

  it('ACCEPTED→READY enqueues async dispatch only; READY→CANCELLED cancels pending offers', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      dropoff: { lat: 12.975, lng: 77.6, text: 'Ready Flow' },
    });
    const id = paid.order.id;

    // Wrong roles cannot mark READY.
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(customerA.token)).send({ status: 'READY' }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'READY' }),
      403,
      'FORBIDDEN'
    );

    const startedAt = Date.now();
    const ready = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'READY' });
    const elapsed = Date.now() - startedAt;
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
    expect(ready.body.ready_at).toBeTypeOf('string');
    // Handler returned without doing rider matching inline.
    expect(elapsed).toBeLessThan(1500);

    // Dispatch ran asynchronously in the BullMQ worker and produced one offer.
    const offers = await waitForOrderOffer(id);
    expect(offers).toHaveLength(1);
    expect(offers[0].batched).toBe(false);
    const offerDoc = await Offer.findById(offers[0].offer_id).lean();
    expect(offerDoc.status).toBe('PENDING');
    expect(offerDoc.riderId.toString()).toBe(rider.id);
    expect(offerDoc.orderId.toString()).toBe(id);
    expect(offerDoc.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(offerDoc.distanceKm).toBeGreaterThan(0);
    expect(offerDoc.distanceKm).toBeLessThanOrEqual(2);

    // OrderEvent audit trail for async dispatch.
    const types = (await OrderEvent.find({ orderId: id }).lean()).map((e) => e.type);
    expect(types).toContain('OFFER_CREATED');
    // A delayed offer-timeout job was scheduled for the offer.
    const timeoutJob = await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${offers[0].offer_id}`);
    expect(timeoutJob).toBeTruthy();

    // PICKED_UP while nobody has accepted yet is rejected (even for admin).
    expectError(
      await h.agent
        .post(`/api/orders/${id}/status`)
        .set(bearer(admin.token))
        .send({ status: 'PICKED_UP' }),
      409,
      'NO_RIDER_ASSIGNED'
    );
    // Customer cannot cancel READY (only restaurant/admin); rider cannot either.
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(customerA.token)).send({ status: 'CANCELLED' }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'CANCELLED' }),
      403,
      'FORBIDDEN'
    );

    // Restaurant cancels READY: pending offer is cancelled, timeout job removed.
    const cancelled = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'CANCELLED', reason: 'Kitchen closed' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    const offerAfter = await Offer.findById(offers[0].offer_id).lean();
    expect(offerAfter.status).toBe('CANCELLED');
    expect(offerAfter.respondedAt).toBeInstanceOf(Date);
    const jobAfter = await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${offers[0].offer_id}`);
    expect(jobAfter).toBeFalsy();
    // Offer is no longer listed for the rider.
    const offersAfter = await listOffers(h.agent, rider.id, rider.token);
    expect(offersAfter.find((o) => o.order_id === id)).toBeUndefined();
    // No assignment was created and no rider capacity was consumed.
    const riderDoc = await User.findById(rider.id).lean();
    expect(riderDoc.activeOrderCount).toBe(0);
  });

  it('full rider FSM: READY→PICKED_UP→DELIVERED decrements capacity exactly once; terminal rejects', async () => {
    const otherRider = await registerUser(h.agent, { role: 'rider', capacity: 2 });
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      dropoff: { lat: 12.98, lng: 77.6, text: 'Happy Path' },
    });
    const id = paid.order.id;
    const ready = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    const [offer] = await waitForOrderOffer(id);

    const accept = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expect(accept.status).toBe(200);
    expect(accept.body.rider_active_count).toBe(1);

    // Non-owner rider and non-rider roles cannot mark PICKED_UP.
    expectError(
      await h.agent
        .post(`/api/orders/${id}/status`)
        .set(bearer(otherRider.token))
        .send({ status: 'PICKED_UP' }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent
        .post(`/api/orders/${id}/status`)
        .set(bearer(restaurantA.token))
        .send({ status: 'PICKED_UP' }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent
        .post(`/api/orders/${id}/status`)
        .set(bearer(customerA.token))
        .send({ status: 'PICKED_UP' }),
      403,
      'FORBIDDEN'
    );
    // READY→DELIVERED is not a legal transition for anyone.
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(restaurantA.token)).send({ status: 'DELIVERED' }),
      409,
      'INVALID_STATE_TRANSITION'
    );

    const pickedUp = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(rider.token))
      .send({ status: 'PICKED_UP' });
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');
    expect(pickedUp.body.picked_up_at).toBeTypeOf('string');
    expect(pickedUp.body.assigned_rider_id).toBe(rider.id);
    expect(pickedUp.body.eta_seconds).toBeGreaterThan(0);

    const beforeDelivery = await User.findById(rider.id).lean();
    expect(beforeDelivery.activeOrderCount).toBe(1);
    expect(beforeDelivery.activeOrderIds.map(String)).toContain(id);
    expect(await h.ctx.redis.smembers(REDIS_KEYS.riderActive(rider.id))).toContain(id);

    // Restaurant/customer cannot deliver.
    expectError(
      await h.agent.post(`/api/orders/${id}/status`).set(bearer(restaurantA.token)).send({ status: 'DELIVERED' }),
      403,
      'FORBIDDEN'
    );
    // Admin can deliver too, but here assigned rider delivers.
    const delivered = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(rider.token))
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect(delivered.body.payment_status).toBe('PAID');
    expect(delivered.body.delivered_at).toBeTypeOf('string');
    expect(delivered.body.eta_seconds).toBe(0);
    expect(delivered.body.eta_iso).toBeNull();

    const afterDelivery = await User.findById(rider.id).lean();
    expect(afterDelivery.activeOrderCount).toBe(0);
    expect(afterDelivery.activeOrderIds).toHaveLength(0);
    expect(await h.ctx.redis.smembers(REDIS_KEYS.riderActive(rider.id))).toEqual([]);
    const assignment = await DispatchAssignment.findOne({ orderId: id, riderId: rider.id }).lean();
    expect(assignment.status).toBe('RELEASED');
    expect(assignment.releasedAt).toBeInstanceOf(Date);

    // Terminal DELIVERED rejects every transition (and never double-decrements).
    for (const [token, target] of [
      [rider.token, 'DELIVERED'],
      [admin.token, 'DELIVERED'],
      [admin.token, 'CANCELLED'],
      [rider.token, 'PICKED_UP'],
      [restaurantA.token, 'CANCELLED'],
    ]) {
      expectError(
        await h.agent.post(`/api/orders/${id}/status`).set(bearer(token)).send({ status: target }),
        409,
        'INVALID_STATE_TRANSITION'
      );
    }
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
    expect((await Order.findById(id).lean()).status).toBe('DELIVERED');
  });

  it('PICKED_UP→CANCELLED is admin-only and releases the rider', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      dropoff: { lat: 12.977, lng: 77.605, text: 'Admin Cancel' },
    });
    const id = paid.order.id;
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(restaurantA.token)).send({ status: 'READY' })).status
    ).toBe(200);
    const [offer] = await waitForOrderOffer(id);
    expect((await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token)).status).toBe(200);
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' })).status
    ).toBe(200);
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(1);

    for (const token of [customerA.token, restaurantA.token, rider.token]) {
      expectError(
        await h.agent.post(`/api/orders/${id}/status`).set(bearer(token)).send({ status: 'CANCELLED' }),
        403,
        'FORBIDDEN'
      );
    }
    const cancelled = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(admin.token))
      .send({ status: 'CANCELLED', reason: 'Customer unreachable' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.events.at(-1)).toMatchObject({ from: 'PICKED_UP', to: 'CANCELLED', actor_role: 'admin' });

    const riderAfter = await User.findById(rider.id).lean();
    expect(riderAfter.activeOrderCount).toBe(0);
    expect(riderAfter.activeOrderIds).toHaveLength(0);
    const assignment = await DispatchAssignment.findOne({ orderId: id, riderId: rider.id }).lean();
    expect(assignment.status).toBe('RELEASED');
  });

  it('READY→CANCELLED releases an assigned rider and marks the assignment released', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      dropoff: { lat: 12.981, lng: 77.604, text: 'Release On Cancel' },
    });
    const id = paid.order.id;
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(restaurantA.token)).send({ status: 'READY' })).status
    ).toBe(200);
    const [offer] = await waitForOrderOffer(id);
    expect((await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token)).status).toBe(200);
    expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(1);

    const cancelled = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurantA.token))
      .send({ status: 'CANCELLED', reason: 'Ingredient missing' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.assigned_rider_id).toBe(rider.id);

    const riderAfter = await User.findById(rider.id).lean();
    expect(riderAfter.activeOrderCount).toBe(0);
    expect(riderAfter.activeOrderIds).toHaveLength(0);
    const assignment = await DispatchAssignment.findOne({ orderId: id, riderId: rider.id }).lean();
    expect(assignment.status).toBe('RELEASED');
    expect(await h.ctx.redis.smembers(REDIS_KEYS.riderActive(rider.id))).toEqual([]);
  });

  it('ETA in order views follows the dynamic formula for the current status', async () => {
    const order = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurantA.id,
      dropoff: { lat: 12.99, lng: 77.61, text: 'ETA Formula' },
    });
    const id = order.order.id;
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(restaurantA.token)).send({ status: 'READY' })).status
    ).toBe(200);
    const [offer] = await waitForOrderOffer(id);
    expect((await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token)).status).toBe(200);

    // Move the rider to a known point via the location API.
    const riderLat = 12.975;
    const riderLng = 77.6;
    const ping = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: riderLat, lng: riderLng, speed_kmh: 20 });
    expect(ping.status).toBe(200);

    const orderDoc = await Order.findById(id).lean();
    const restDoc = await Restaurant.findById(restaurantA.id).lean();
    const expectedPre = computeEta({
      order: orderDoc,
      restaurant: restDoc,
      riderLoc: { lat: riderLat, lng: riderLng, speed_kmh: 20 },
      now: Date.now(),
      baseSpeedKmh: 25,
    });
    const view = await h.agent.get(`/api/orders/${id}`).set(bearer(customerA.token));
    expect(view.status).toBe(200);
    expect(Math.abs(view.body.eta_seconds - expectedPre.eta_seconds)).toBeLessThanOrEqual(1);
    expect(view.body.rider_location.lat).toBe(riderLat);
    expect(view.body.rider_location.lng).toBe(riderLng);
    expect(view.body.rider_location.speed_kmh).toBe(20);

    // After PICKED_UP the ETA is rider → dropoff only (no +120 prep buffer).
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' })).status
    ).toBe(200);
    const pickedDoc = await Order.findById(id).lean();
    const expectedPost = computeEta({
      order: pickedDoc,
      restaurant: restDoc,
      riderLoc: { lat: riderLat, lng: riderLng, speed_kmh: 20 },
      now: Date.now(),
      baseSpeedKmh: 25,
    });
    const viewPost = await h.agent.get(`/api/orders/${id}`).set(bearer(customerA.token));
    expect(Math.abs(viewPost.body.eta_seconds - expectedPost.eta_seconds)).toBeLessThanOrEqual(1);
    expect(expectedPost.eta_seconds).toBeLessThan(expectedPre.eta_seconds + 1);

    // Deliver to leave the shared rider free for any later steps.
    expect(
      (await h.agent.post(`/api/orders/${id}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' })).status
    ).toBe(200);
  });
});
