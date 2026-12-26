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
  sleep,
} from './helpers/app.js';
import {
  Restaurant,
  Order,
  Offer,
  OrderEvent,
  DispatchAssignment,
  User,
} from '../src/models/index.js';
import { haversineKm } from '../src/utils/geo.js';
import { geohashZone } from '../src/utils/geohash.js';
import { REDIS_KEYS } from '../src/services/locationService.js';
import { computeSurge } from '../src/services/locationService.js';
import { trackChannel } from '../src/services/trackingService.js';

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(Object.keys(res.body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
}

async function withApp(name, config, fn) {
  const h = await startTestApp({ name, config });
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

describe('Bonus B1 â€” route batching', () => {
  it('batches a second order onto a rider with one active order when restaurants and dropoffs are close', async () => {
    await withApp('b1-batch', { offerTimeoutMs: 60_000 }, async (h) => {
      const actors = await seedActors(h.agent, {
        riders: 0,
        restaurants: 3,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      const [restA, restB, restC] = actors.restaurants;
      const customer = actors.customers[0];
      const restADoc = await Restaurant.findById(restA.id).lean();
      const pA = { lat: restADoc.location.coordinates[1], lng: restADoc.location.coordinates[0] };
      // Deterministic geometry: B is ~466m from A (within 1km), C is ~4.6km away.
      await Restaurant.updateOne(
        { _id: restB.id },
        { $set: { location: { type: 'Point', coordinates: [pA.lng + 0.003, pA.lat + 0.003] } } }
      );
      await Restaurant.updateOne(
        { _id: restC.id },
        { $set: { location: { type: 'Point', coordinates: [pA.lng + 0.03, pA.lat + 0.03] } } }
      );
      const restBDoc = await Restaurant.findById(restB.id).lean();
      const pB = { lat: restBDoc.location.coordinates[1], lng: restBDoc.location.coordinates[0] };
      const restCDoc = await Restaurant.findById(restC.id).lean();
      const pC = { lat: restCDoc.location.coordinates[1], lng: restCDoc.location.coordinates[0] };
      expect(haversineKm(pA, pB)).toBeLessThan(1);
      expect(haversineKm(pA, pC)).toBeGreaterThan(3);

      const reg = await registerUser(h.agent, { role: 'rider', capacity: 2 });
      const rider = { id: reg.user.id, token: reg.token };
      const ping = async (r, loc) => {
        const res = await h.agent
          .post(`/api/riders/${r.id}/location`)
          .set(bearer(r.token))
          .send({ lat: loc.lat, lng: loc.lng, speed_kmh: 0 });
        expect(res.status).toBe(200);
      };
      await ping(rider, pA);

      const waitOffer = (orderId) =>
        waitFor(
          async () => {
            const offers = await listOffers(h.agent, rider.id, rider.token);
            return offers.find((o) => o.order_id === orderId) || null;
          },
          { timeout: 8000, label: `offer for ${orderId}` }
        );

      // Order 1 at restaurant A â†’ rider R has exactly one active order.
      const drop1 = { lat: pA.lat + 0.02, lng: pA.lng, text: 'Batch D1' };
      const paid1 = await createPaidOrder(h.agent, {
        token: customer.token,
        restaurantId: restA.id,
        items: [{ name: 'Batch One', price: 200, qty: 1 }],
        dropoff: drop1,
      });
      const order1 = paid1.order.id;
      expect(
        (await h.agent.post(`/api/orders/${order1}/status`).set(bearer(restA.token)).send({ status: 'READY' })).status
      ).toBe(200);
      const offer1 = await waitOffer(order1);
      expect(offer1.batched).toBe(false);
      const accept1 = await acceptOfferRequest(h.agent, rider.id, offer1.offer_id, rider.token);
      expect(accept1.status).toBe(200);
      expect(accept1.body.rider_active_count).toBe(1);
      expect(accept1.body.batched).toBe(false);

      // Subscribe to order1's tracking channel to observe `batch_updated`.
      const subscriber = h.ctx.redis.duplicate();
      const messages = [];
      subscriber.on('message', (_ch, msg) => {
        try {
          messages.push(JSON.parse(msg));
        } catch {
          /* ignore */
        }
      });
      await subscriber.subscribe(trackChannel(order1));
      try {
        // Order 2 at restaurant B (~466m from A) with nearby dropoff (~0.56km detour).
        const drop2 = { lat: pA.lat + 0.025, lng: pA.lng, text: 'Batch D2' };
        expect(haversineKm(drop1, drop2)).toBeLessThan(2);
        const paid2 = await createPaidOrder(h.agent, {
          token: customer.token,
          restaurantId: restB.id,
          items: [{ name: 'Batch Two', price: 200, qty: 1 }],
          dropoff: drop2,
        });
        const order2 = paid2.order.id;
        expect(
          (await h.agent.post(`/api/orders/${order2}/status`).set(bearer(restB.token)).send({ status: 'READY' })).status
        ).toBe(200);

        const offer2 = await waitOffer(order2);
        expect(offer2.batched).toBe(true);
        const offer2Doc = await Offer.findById(offer2.offer_id).lean();
        expect(offer2Doc.batched).toBe(true);
        expect(offer2Doc.status).toBe('PENDING');
        const offerCreated2 = await OrderEvent.findOne({
          orderId: order2,
          type: 'OFFER_CREATED',
          'metadata.offerId': offer2.offer_id,
        }).lean();
        expect(offerCreated2.metadata.batched).toBe(true);
        expect(offerCreated2.metadata.riderId).toBe(rider.id);

        const accept2 = await acceptOfferRequest(h.agent, rider.id, offer2.offer_id, rider.token);
        expect(accept2.status).toBe(200);
        expect(accept2.body.offer_id).toBe(offer2.offer_id);
        expect(accept2.body.order_id).toBe(order2);
        expect(accept2.body.status).toBe('ACCEPTED');
        expect(accept2.body.batched).toBe(true);
        expect(accept2.body.batch_group_id).toBeTypeOf('string');
        expect(accept2.body.batch_group_id).toMatch(/^[0-9a-f]{24}$/);
        expect(accept2.body.rider_active_count).toBe(2);
        const batchGroupId = accept2.body.batch_group_id;

        // Both orders share the batch group and are assigned to the same rider.
        const [o1, o2] = await Promise.all([
          Order.findById(order1).lean(),
          Order.findById(order2).lean(),
        ]);
        expect(o1.batchGroupId).toBe(batchGroupId);
        expect(o2.batchGroupId).toBe(batchGroupId);
        expect(o1.assignedRiderId.toString()).toBe(rider.id);
        expect(o2.assignedRiderId.toString()).toBe(rider.id);
        expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'ACTIVE' })).toBe(2);
        const riderDoc = await User.findById(rider.id).lean();
        expect(riderDoc.activeOrderCount).toBe(2);
        expect(riderDoc.activeOrderIds.map(String).sort()).toEqual([order1, order2].sort());

        // Audit trail: OFFER_ACCEPTED on order2 + ORDER_BATCHED on the paired order1.
        const acceptedEvent = await OrderEvent.findOne({ orderId: order2, type: 'OFFER_ACCEPTED' }).lean();
        expect(acceptedEvent.metadata.batched).toBe(true);
        expect(acceptedEvent.metadata.batchGroupId).toBe(batchGroupId);
        const batchedEvent = await OrderEvent.findOne({ orderId: order1, type: 'ORDER_BATCHED' }).lean();
        expect(batchedEvent).toBeTruthy();
        expect(batchedEvent.metadata.batchGroupId).toBe(batchGroupId);
        expect(batchedEvent.metadata.pairedWith).toBe(order2);

        // Live tracking for the paired order gets `batch_updated`.
        const batchMsg = await waitFor(
          () => messages.find((m) => m.event === 'batch_updated' && m.data?.order_id === order1) || null,
          { timeout: 4000, label: 'batch_updated tracking message on paired order' }
        );
        expect(batchMsg.data.batch_group_id).toBe(batchGroupId);
        expect(batchMsg.data.paired_with).toBe(order2);

        // REST views expose batch_group_id on both orders.
        const view1 = await h.agent.get(`/api/orders/${order1}`).set(bearer(customer.token));
        const view2 = await h.agent.get(`/api/orders/${order2}`).set(bearer(customer.token));
        expect(view1.status).toBe(200);
        expect(view2.status).toBe(200);
        expect(view1.body.batch_group_id).toBe(batchGroupId);
        expect(view2.body.batch_group_id).toBe(batchGroupId);

        // Deliver both orders (batch preserved through pickup/delivery) and free capacity.
        for (const oid of [order1, order2]) {
          expect(
            (await h.agent.post(`/api/orders/${oid}/status`).set(bearer(rider.token)).send({ status: 'PICKED_UP' })).status
          ).toBe(200);
          expect(
            (await h.agent.post(`/api/orders/${oid}/status`).set(bearer(rider.token)).send({ status: 'DELIVERED' })).status
          ).toBe(200);
        }
        const freed = await User.findById(rider.id).lean();
        expect(freed.activeOrderCount).toBe(0);
        expect(freed.activeOrderIds).toHaveLength(0);
        expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'ACTIVE' })).toBe(0);
      } finally {
        subscriber.removeAllListeners('message');
        await subscriber.unsubscribe(trackChannel(order1)).catch(() => {});
        subscriber.disconnect();
      }
    });
  });

  it('does not batch when the restaurant gap exceeds 1km or the dropoff detour exceeds 2km', async () => {
    await withApp('b1-neg', { offerTimeoutMs: 60_000 }, async (h) => {
      const actors = await seedActors(h.agent, {
        riders: 0,
        restaurants: 3,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      const [restA, restB, restC] = actors.restaurants;
      const customer = actors.customers[0];
      const restADoc = await Restaurant.findById(restA.id).lean();
      const pA = { lat: restADoc.location.coordinates[1], lng: restADoc.location.coordinates[0] };
      await Restaurant.updateOne(
        { _id: restB.id },
        { $set: { location: { type: 'Point', coordinates: [pA.lng + 0.003, pA.lat + 0.003] } } }
      );
      await Restaurant.updateOne(
        { _id: restC.id },
        { $set: { location: { type: 'Point', coordinates: [pA.lng + 0.03, pA.lat + 0.03] } } }
      );
      const restBDoc = await Restaurant.findById(restB.id).lean();
      const pB = { lat: restBDoc.location.coordinates[1], lng: restBDoc.location.coordinates[0] };
      const restCDoc = await Restaurant.findById(restC.id).lean();
      const pC = { lat: restCDoc.location.coordinates[1], lng: restCDoc.location.coordinates[0] };

      const regR = await registerUser(h.agent, { role: 'rider', capacity: 2 });
      const r = { id: regR.user.id, token: regR.token };
      const regR2 = await registerUser(h.agent, { role: 'rider', capacity: 2 });
      const r2 = { id: regR2.user.id, token: regR2.token };
      const ping = async (rider, loc) => {
        const res = await h.agent
          .post(`/api/riders/${rider.id}/location`)
          .set(bearer(rider.token))
          .send({ lat: loc.lat, lng: loc.lng, speed_kmh: 0 });
        expect(res.status).toBe(200);
      };
      const waitOffer = (rider, orderId) =>
        waitFor(
          async () => {
            const offers = await listOffers(h.agent, rider.id, rider.token);
            return offers.find((o) => o.order_id === orderId) || null;
          },
          { timeout: 8000, label: `offer to rider ${rider.id} for ${orderId}` }
        );
      const ready = async (orderId, restToken) => {
        const res = await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restToken))
          .send({ status: 'READY' });
        expect(res.status).toBe(200);
      };
      const cancel = async (orderId, restToken) => {
        const res = await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restToken))
          .send({ status: 'CANCELLED', reason: 'b1 negative cleanup' });
        expect(res.status).toBe(200);
      };

      // --- Restaurant gap > 1km: R already has an active order at A; order4 is at C (~4.6km away).
      await ping(r, pA);
      const baseA = await createPaidOrder(h.agent, {
        token: customer.token,
        restaurantId: restA.id,
        items: [{ name: 'Base A', price: 200, qty: 1 }],
        dropoff: { lat: pA.lat + 0.02, lng: pA.lng, text: 'Base A Dropoff' },
      });
      await ready(baseA.order.id, restA.token);
      const baseOffer = await waitOffer(r, baseA.order.id);
      expect((await acceptOfferRequest(h.agent, r.id, baseOffer.offer_id, r.token)).status).toBe(200);
      expect((await User.findById(r.id).lean()).activeOrderCount).toBe(1);

      // R sits right at C (nearest), R2 ~440m away and free.
      await ping(r, pC);
      await ping(r2, { lat: pC.lat + 0.004, lng: pC.lng });
      const farRestOrder = await createPaidOrder(h.agent, {
        token: customer.token,
        restaurantId: restC.id,
        items: [{ name: 'Far Rest Order', price: 200, qty: 1 }],
        dropoff: { lat: pC.lat + 0.02, lng: pC.lng, text: 'Far Rest Dropoff' },
      });
      await ready(farRestOrder.order.id, restC.token);
      const r2Offer = await waitOffer(r2, farRestOrder.order.id);
      expect(r2Offer.batched).toBe(false);
      expect((await Offer.findById(r2Offer.offer_id).lean()).batched).toBe(false);
      // R (the batch candidate) was rejected for the >1km restaurant gap and got no offer.
      expect(
        (await listOffers(h.agent, r.id, r.token)).find((o) => o.order_id === farRestOrder.order.id)
      ).toBeUndefined();
      const acceptR2 = await acceptOfferRequest(h.agent, r2.id, r2Offer.offer_id, r2.token);
      expect(acceptR2.status).toBe(200);
      expect(acceptR2.body.batched).toBe(false);
      expect(acceptR2.body.batch_group_id).toBeNull();
      expect((await Order.findById(farRestOrder.order.id).lean()).batchGroupId).toBeNull();
      expect((await User.findById(r2.id).lean()).activeOrderCount).toBe(1);

      // Cleanup (cancel READY orders releases both riders).
      await cancel(baseA.order.id, restA.token);
      await cancel(farRestOrder.order.id, restC.token);
      expect((await User.findById(r.id).lean()).activeOrderCount).toBe(0);
      expect((await User.findById(r2.id).lean()).activeOrderCount).toBe(0);

      // --- Dropoff detour > 2km: R has an active order at A with dropoff near A;
      //     new order at B (within 1km of A) has a dropoff ~5.5km from the existing dropoff.
      await ping(r, pA);
      const nearDrop = { lat: pA.lat + 0.02, lng: pA.lng, text: 'Detour Base' };
      const baseDetour = await createPaidOrder(h.agent, {
        token: customer.token,
        restaurantId: restA.id,
        items: [{ name: 'Detour Base', price: 200, qty: 1 }],
        dropoff: nearDrop,
      });
      await ready(baseDetour.order.id, restA.token);
      const detourBaseOffer = await waitOffer(r, baseDetour.order.id);
      expect((await acceptOfferRequest(h.agent, r.id, detourBaseOffer.offer_id, r.token)).status).toBe(200);
      expect((await User.findById(r.id).lean()).activeOrderCount).toBe(1);

      await ping(r, pB);
      await ping(r2, { lat: pB.lat + 0.004, lng: pB.lng });
      const farDrop = { lat: pA.lat - 0.03, lng: pA.lng, text: 'Detour Far Dropoff' };
      expect(haversineKm(nearDrop, farDrop)).toBeGreaterThan(2);
      const detourOrder = await createPaidOrder(h.agent, {
        token: customer.token,
        restaurantId: restB.id,
        items: [{ name: 'Detour Order', price: 200, qty: 1 }],
        dropoff: farDrop,
      });
      await ready(detourOrder.order.id, restB.token);
      const r2DetourOffer = await waitOffer(r2, detourOrder.order.id);
      expect(r2DetourOffer.batched).toBe(false);
      expect(
        (await listOffers(h.agent, r.id, r.token)).find((o) => o.order_id === detourOrder.order.id)
      ).toBeUndefined();
      const acceptDetour = await acceptOfferRequest(h.agent, r2.id, r2DetourOffer.offer_id, r2.token);
      expect(acceptDetour.status).toBe(200);
      expect(acceptDetour.body.batched).toBe(false);
      expect(acceptDetour.body.batch_group_id).toBeNull();
      const detourOrderDoc = await Order.findById(detourOrder.order.id).lean();
      expect(detourOrderDoc.batchGroupId).toBeNull();
      expect(detourOrderDoc.assignedRiderId.toString()).toBe(r2.id);
      // R keeps only its own original order and never got batched.
      expect((await User.findById(r.id).lean()).activeOrderIds.map(String)).toEqual([baseDetour.order.id]);
      expect(await OrderEvent.countDocuments({ orderId: baseDetour.order.id, type: 'ORDER_BATCHED' })).toBe(0);

      await cancel(baseDetour.order.id, restA.token);
      await cancel(detourOrder.order.id, restB.token);
    });
  });
});

describe('Bonus B2 â€” surge pricing and widened dispatch radius', () => {
  it('computes demand/supply surge per geohash5 zone, clamps 1.0â€“2.0, applies totals, and widens dispatch radius', async () => {
    await withApp(
      'b2',
      {
        offerTimeoutMs: 60_000,
        dispatchRadiiKm: [0.5, 2, 8, 15],
        dispatchMaxRetries: 0,
        surgeCalcIntervalMs: 3_600_000,
      },
      async (h) => {
        const actors = await seedActors(h.agent, {
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
        });
        const rider = actors.riders[0];
        const restaurant = actors.restaurants[0];
        const customer = actors.customers[0];
        const restDoc = await Restaurant.findById(restaurant.id).lean();
        const restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
        const zone = geohashZone(restLoc.lat, restLoc.lng);
        const surgeKey = `surge:zone:${zone}`;

        // Place the seeded rider exactly in the restaurant's geohash5 zone with a fresh heartbeat.
        const ping = async (riderId, token, lat, lng) => {
          const res = await h.agent
            .post(`/api/riders/${riderId}/location`)
            .set(bearer(token))
            .send({ lat, lng, speed_kmh: 0 });
          expect(res.status).toBe(200);
        };
        await ping(rider.id, rider.token, restLoc.lat, restLoc.lng);

        // 3 active orders, 1 online rider in the zone â†’ ratio 3 â†’ 1 + (3-1)*0.25 = 1.5.
        for (let i = 0; i < 3; i += 1) {
          const paid = await createPaidOrder(h.agent, {
            token: customer.token,
            restaurantId: restaurant.id,
            items: [{ name: `Demand ${i}`, price: 100, qty: 1 }],
          });
          expect(paid.order.surge_multiplier).toBe(1);
          const paidView = await h.agent.get(`/api/orders/${paid.order.id}`).set(bearer(customer.token));
          expect(paidView.status).toBe(200);
          expect(paidView.body.status).toBe('ACCEPTED');
        }
        const first = await computeSurge(h.ctx);
        expect(first.zones[zone]).toEqual({ demand: 3, supply: 1, multiplier: 1.5 });
        expect(await h.ctx.redis.get(surgeKey)).toBe('1.5');
        const ttlMs = await h.ctx.redis.pttl(surgeKey);
        expect(ttlMs).toBeGreaterThan(0);
        expect(ttlMs).toBeLessThanOrEqual(120_000);

        // New order created under surge: total = subtotal * surge_multiplier + delivery fee.
        const surged = await createOrderRequest(h.agent, {
          token: customer.token,
          restaurantId: restaurant.id,
          items: [{ name: 'Surged Pizza', price: 200, qty: 1 }],
        });
        expect(surged.status).toBe(201);
        expect(surged.body.subtotal).toBe(200);
        expect(surged.body.surge_multiplier).toBe(1.5);
        expect(surged.body.delivery_fee).toBe(2.99);
        expect(surged.body.total).toBeCloseTo(200 * 1.5 + 2.99, 2);
        const surgedView = await h.agent.get(`/api/orders/${surged.body.id}`).set(bearer(customer.token));
        expect(surgedView.status).toBe(200);
        expect(surgedView.body.surge_multiplier).toBe(1.5);
        expect(surgedView.body.total).toBeCloseTo(302.99, 2);

        // Demand is now 4; add one more order (still priced at stored 1.5) â†’ demand 5 â†’ hits clamp at 2.0.
        const fifth = await createOrderRequest(h.agent, {
          token: customer.token,
          restaurantId: restaurant.id,
          items: [{ name: 'Demand Four', price: 100, qty: 1 }],
        });
        expect(fifth.status).toBe(201);
        const second = await computeSurge(h.ctx);
        expect(second.zones[zone]).toEqual({ demand: 5, supply: 1, multiplier: 2 });
        expect(await h.ctx.redis.get(surgeKey)).toBe('2');

        const capped = await createOrderRequest(h.agent, {
          token: customer.token,
          restaurantId: restaurant.id,
          items: [{ name: 'Capped Pizza', price: 200, qty: 1 }],
        });
        expect(capped.status).toBe(201);
        expect(capped.body.surge_multiplier).toBe(2);
        expect(capped.body.total).toBeCloseTo(200 * 2 + 2.99, 2);

        // Stale-heartbeat riders do not count as supply.
        const reg2 = await registerUser(h.agent, { role: 'rider', capacity: 2 });
        await ping(reg2.user.id, reg2.token, restLoc.lat, restLoc.lng);
        await h.ctx.redis.zadd(REDIS_KEYS.lastSeen, Date.now() - 120_000, reg2.user.id);
        const withStale = await computeSurge(h.ctx);
        expect(withStale.zones[zone].supply).toBe(1);
        expect(withStale.zones[zone].multiplier).toBe(2);

        // Under surge (2.0 > 1.05) dispatch skips the first radius: no eligible rider â‡’ radii_tried [2,8,15].
        await User.updateOne({ _id: rider.id }, { $set: { isOnline: false } });
        const noRiderOrder = await createPaidOrder(h.agent, {
          token: customer.token,
          restaurantId: restaurant.id,
          items: [{ name: 'Surge No Rider', price: 200, qty: 1 }],
        });
        expect(noRiderOrder.order.surge_multiplier).toBe(2);
        expect(
          (
            await h.agent
              .post(`/api/orders/${noRiderOrder.order.id}/status`)
              .set(bearer(restaurant.token))
              .send({ status: 'READY' })
          ).status
        ).toBe(200);
        const surgedNoRider = await waitFor(
          () =>
            OrderEvent.findOne({
              orderId: noRiderOrder.order.id,
              type: 'NO_RIDER_AVAILABLE',
              'metadata.attempt': 0,
            }).lean(),
          { timeout: 8000, label: 'surge NO_RIDER_AVAILABLE diagnostics' }
        );
        expect(surgedNoRider.metadata.surge_multiplier).toBe(2);
        expect(surgedNoRider.metadata.radii_tried).toEqual([2, 8, 15]);
        expect(surgedNoRider.metadata.retryable).toBe(false);

        // Without surge the same empty search tries all radii starting from 0.5km.
        await h.ctx.redis.del(surgeKey);
        const noSurgeOrder = await createPaidOrder(h.agent, {
          token: customer.token,
          restaurantId: restaurant.id,
          items: [{ name: 'Plain No Rider', price: 200, qty: 1 }],
        });
        expect(noSurgeOrder.order.surge_multiplier).toBe(1);
        expect(noSurgeOrder.order.total).toBeCloseTo(202.99, 2);
        expect(
          (
            await h.agent
              .post(`/api/orders/${noSurgeOrder.order.id}/status`)
              .set(bearer(restaurant.token))
              .send({ status: 'READY' })
          ).status
        ).toBe(200);
        const plainNoRider = await waitFor(
          () =>
            OrderEvent.findOne({
              orderId: noSurgeOrder.order.id,
              type: 'NO_RIDER_AVAILABLE',
              'metadata.attempt': 0,
            }).lean(),
          { timeout: 8000, label: 'plain NO_RIDER_AVAILABLE diagnostics' }
        );
        expect(plainNoRider.metadata.surge_multiplier).toBe(1);
        expect(plainNoRider.metadata.radii_tried).toEqual([0.5, 2, 8, 15]);

        // Cleanup: bring the rider back and cancel the READY orders.
        await User.updateOne({ _id: rider.id }, { $set: { isOnline: true } });
        await ping(rider.id, rider.token, restLoc.lat, restLoc.lng);
        for (const oid of [noRiderOrder.order.id, noSurgeOrder.order.id]) {
          const res = await h.agent
            .post(`/api/orders/${oid}/status`)
            .set(bearer(restaurant.token))
            .send({ status: 'CANCELLED', reason: 'b2 cleanup' });
          expect(res.status).toBe(200);
        }
      }
    );
  });
});

describe('Bonus B3 â€” Redis sliding-window rate limits', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let restaurant;
  let customers;
  let rider;
  let createdAuthUser;

  const WINDOW_MS = 1800;
  const AUTH_LIMIT = 3;
  const ORDERS_LIMIT = 3;
  const SUPPORT_LIMIT = 2;
  const LOCATION_LIMIT = 3;

  function expectLimited(res, { limit, code = 'RATE_LIMITED' } = {}) {
    expectError(res, 429, code);
    const retryAfter = Number(res.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(res.headers['ratelimit-limit']).toBe(String(limit));
    expect(res.headers['ratelimit-remaining']).toBe('0');
    expect(res.body.error.details).toEqual({ retry_after_seconds: retryAfter });
  }

  beforeAll(async () => {
    h = await startTestApp({
      name: 'b3',
      config: {
        rateLimitEnabled: true,
        rateLimitWindowMs: WINDOW_MS,
        rateLimitAuthPerMin: AUTH_LIMIT,
        rateLimitOrdersPerMin: ORDERS_LIMIT,
        rateLimitSupportPerMin: SUPPORT_LIMIT,
        rateLimitLocationPerMin: LOCATION_LIMIT,
        offerTimeoutMs: 60_000,
      },
    });
    const actors = await seedActors(h.agent, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      rider_capacity: 2,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    rider = actors.riders[0];
    restaurant = actors.restaurants[0];
    customers = actors.customers;
  });

  afterAll(async () => {
    await h?.close();
  });

  it('enforces sliding-window limits on auth register and login buckets (separately per IP and bucket)', async () => {
    // Fill the register bucket with lightweight invalid-body attempts: the
    // limiter runs before validation, so the window does not depend on bcrypt
    // hashing speed under load. Every attempt still counts for this per-IP bucket.
    for (let i = 0; i < AUTH_LIMIT; i += 1) {
      const res = await h.agent
        .post('/api/auth/register')
        .send({ email: `not-an-email-${i}`, password: 'secret123', role: 'customer' });
      expect(res.status).toBe(400);
      expect(res.headers['ratelimit-limit']).toBe(String(AUTH_LIMIT));
      expect(res.headers['ratelimit-remaining']).toBe(String(AUTH_LIMIT - i - 1));
    }

    const allowedEmail = `b3-auth-allowed-${randomUUID().slice(0, 8)}@example.test`;
    const blockedReg = await h.agent
      .post('/api/auth/register')
      .send({ email: allowedEmail, password: 'secret123', role: 'customer' });
    expectLimited(blockedReg, { limit: AUTH_LIMIT });
    expect(await User.exists({ email: allowedEmail })).toBeFalsy();

    // Once the window slides past the first requests, registration is allowed again.
    await sleep(WINDOW_MS + 150);
    const allowedReg = await h.agent
      .post('/api/auth/register')
      .send({ email: allowedEmail, password: 'secret123', role: 'customer' });
    expect(allowedReg.status).toBe(201);
    createdAuthUser = { email: allowedEmail, password: 'secret123' };

    // Login has its own bucket (and is limited before credential verification).
    const login = (email, password) => h.agent.post('/api/auth/login').send({ email, password });
    for (let i = 0; i < AUTH_LIMIT; i += 1) {
      // Unknown email => fast 401 without password hashing, still counted.
      const res = await login(`unknown-${i}@example.test`, 'wrong-password');
      expect(res.status).toBe(401);
      expect(res.headers['ratelimit-limit']).toBe(String(AUTH_LIMIT));
      expect(res.headers['ratelimit-remaining']).toBe(String(AUTH_LIMIT - i - 1));
    }
    const blockedLogin = await login(createdAuthUser.email, createdAuthUser.password);
    expectLimited(blockedLogin, { limit: AUTH_LIMIT });
    // Wrong credentials within a fresh window still return normal 401 (limit checked first).
    await sleep(WINDOW_MS + 150);
    const wrongLogin = await login(createdAuthUser.email, 'wrong-password');
    expect(wrongLogin.status).toBe(401);
    expect(wrongLogin.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await login(createdAuthUser.email, createdAuthUser.password)).status).toBe(200);
  }, 20_000);

  it('applies a true sliding window to order creation (old requests expire individually)', async () => {
    const customer = customers[0];
    const makeOrder = (label) =>
      createOrderRequest(h.agent, {
        token: customer.token,
        restaurantId: restaurant.id,
        items: [{ name: `Rate ${label}`, price: 100, qty: 1 }],
      });
    const countOrders = () => Order.countDocuments({ customerId: customer.id });

    // tâ‰ˆ0: request 1 allowed.
    const r1 = await makeOrder('r1');
    expect(r1.status).toBe(201);
    expect(r1.headers['ratelimit-limit']).toBe(String(ORDERS_LIMIT));
    expect(r1.headers['ratelimit-remaining']).toBe('2');

    // tâ‰ˆ1000ms: requests 2 and 3 allowed (fills the window with 3).
    await sleep(1000);
    const r2 = await makeOrder('r2');
    const r3 = await makeOrder('r3');
    expect(r2.status).toBe(201);
    expect(r2.headers['ratelimit-remaining']).toBe('1');
    expect(r3.status).toBe(201);
    expect(r3.headers['ratelimit-remaining']).toBe('0');
    expect(await countOrders()).toBe(3);

    // 4th request is blocked; no order row is created.
    const r4 = await makeOrder('r4');
    expectLimited(r4, { limit: ORDERS_LIMIT });
    expect(await countOrders()).toBe(3);

    // tâ‰ˆ2000ms: request 1 has aged out of the 1800ms window, while r2/r3 remain.
    // A sliding window allows one more request now (a fixed window would not reset yet).
    await sleep(1000);
    const r5 = await makeOrder('r5');
    expect(r5.status).toBe(201);
    expect(r5.headers['ratelimit-remaining']).toBe('0');
    expect(await countOrders()).toBe(4);

    // r2/r3 are still inside the window, so the next immediate request is blocked
    // even though only ~0ms passed since r5.
    const r6 = await makeOrder('r6');
    expectLimited(r6, { limit: ORDERS_LIMIT });
    expect(await countOrders()).toBe(4);

    // Once r2/r3 age out (~2800ms â†’ wait 1000ms more), requests are allowed again.
    await sleep(1000);
    const r7 = await makeOrder('r7');
    expect(r7.status).toBe(201);
    expect(await countOrders()).toBe(5);
  }, 20_000);

  it('limits support questions per user with 429 + Retry-After and resets after the window', async () => {
    const customer = customers[1];
    const created = await createOrderRequest(h.agent, {
      token: customer.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Support Rate', price: 100, qty: 1 }],
    });
    expect(created.status).toBe(201);
    const ask = () =>
      h.agent
        .post('/api/support/ask')
        .set(bearer(customer.token))
        .send({ order_id: created.body.id, question: 'Where is my order?' });

    const first = await ask();
    expect(first.status).toBe(200);
    expect(first.headers['ratelimit-limit']).toBe(String(SUPPORT_LIMIT));
    expect(first.headers['ratelimit-remaining']).toBe('1');
    const second = await ask();
    expect(second.status).toBe(200);
    expect(second.headers['ratelimit-remaining']).toBe('0');

    const third = await ask();
    expectLimited(third, { limit: SUPPORT_LIMIT });

    // Another user's support bucket is unaffected.
    const other = await h.agent
      .post('/api/support/ask')
      .set(bearer(customers[0].token))
      .send({ order_id: created.body.id, question: 'Not my order?' });
    // (customers[0] does not own this order â†’ 403, not 429: different user bucket.)
    expectError(other, 403, 'FORBIDDEN');

    await sleep(WINDOW_MS + 150);
    const afterWindow = await ask();
    expect(afterWindow.status).toBe(200);
    // The rejected 429 request was never added to the window.
    const next = await ask();
    expect(next.status).toBe(200);
    const thirdAfter = await ask();
    expectLimited(thirdAfter, { limit: SUPPORT_LIMIT });
  }, 20_000);

  it('limits rider location pings per rider with 429 + Retry-After and rejects without side effects', async () => {
    const ping = (lat) =>
      h.agent
        .post(`/api/riders/${rider.id}/location`)
        .set(bearer(rider.token))
        .send({ lat, lng: 77.59, speed_kmh: 10 });

    for (let i = 0; i < LOCATION_LIMIT; i += 1) {
      const res = await ping(12.9801 + i * 0.0001);
      expect(res.status).toBe(200);
      expect(res.headers['ratelimit-limit']).toBe(String(LOCATION_LIMIT));
    }
    expect((await h.ctx.redis.hget(REDIS_KEYS.riderMeta(rider.id), 'lat'))).toBe('12.9803');

    const blocked = await ping(12.9899);
    expectLimited(blocked, { limit: LOCATION_LIMIT });
    // The rate-limited ping never reached the Redis hot path.
    expect(await h.ctx.redis.hget(REDIS_KEYS.riderMeta(rider.id), 'lat')).toBe('12.9803');

    await sleep(WINDOW_MS + 150);
    const afterWindow = await ping(12.9805);
    expect(afterWindow.status).toBe(200);
    expect(await h.ctx.redis.hget(REDIS_KEYS.riderMeta(rider.id), 'lat')).toBe('12.9805');
  }, 20_000);
});
