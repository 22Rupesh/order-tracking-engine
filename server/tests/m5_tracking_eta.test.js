import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startTestApp,
  seedActors,
  bearer,
  createPaidOrder,
  listOffers,
  acceptOfferRequest,
  waitFor,
  sleep,
} from './helpers/app.js';
import { openSse } from './helpers/sse.js';
import { Restaurant, Order } from '../src/models/index.js';
import { computeEta } from '../src/services/etaService.js';
import { haversineKm } from '../src/utils/geo.js';
import { trackChannel } from '../src/services/trackingService.js';

function expectErrorBody(state, status, code) {
  expect(state.status).toBe(status);
  const body = JSON.parse(state.body);
  expect(body.error?.code).toBe(code);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
  expect(state.headers['x-request-id']).toBe(body.error.request_id);
  return body;
}

describe('M5 â€” ETA formula and SSE live tracking gateway', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let http;
  let rider;
  let restaurant;
  let customerA;
  let customerB;
  let restLoc;

  const trackUrl = (orderId) => `${http.url}/api/orders/${orderId}/track`;

  async function numSub(channel) {
    const res = await h.ctx.redis.pubsub('NUMSUB', channel);
    return Number(res?.[1] ?? 0);
  }

  async function waitNumSub(channel, expected, label) {
    await waitFor(async () => (await numSub(channel)) === expected, {
      timeout: 4000,
      label: `${label} (numsub=${expected})`,
    });
  }

  async function paidReadyOrder(text) {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Tracker Pizza', price: 200, qty: 1 }],
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng + 0.005, text },
    });
    const id = paid.order.id;
    const ready = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    return id;
  }

  async function offerFor(riderId, token, orderId, timeout = 8000) {
    return waitFor(
      async () => {
        const offers = await listOffers(h.agent, riderId, token);
        return offers.find((o) => o.order_id === orderId) || null;
      },
      { timeout, label: `offer for order ${orderId}` }
    );
  }

  beforeAll(async () => {
    h = await startTestApp({
      name: 'm5',
      config: { sseKeepaliveMs: 250, sseLocationThrottleMs: 2000, offerTimeoutMs: 60_000 },
    });
    http = await h.startHttp();
    const actors = await seedActors(h.agent, {
      riders: 1,
      restaurants: 1,
      customers: 2,
      rider_capacity: 2,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    rider = actors.riders[0];
    restaurant = actors.restaurants[0];
    customerA = actors.customers[0];
    customerB = actors.customers[1];
    const restDoc = await Restaurant.findById(restaurant.id).lean();
    restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('computeEta follows the dynamic pre-pickup / post-pickup formula with speed clamping', () => {
    const now = 1_800_000_000_000;
    const drop = { lat: 12.98, lng: 77.6 };
    const restaurantDoc = { location: { coordinates: [restLoc.lng, restLoc.lat] } };
    const restDropKm = haversineKm(restLoc, drop);

    // No rider location yet: restaurant â†’ customer + 120s prep buffer at base speed.
    const noRider = computeEta({
      order: { status: 'ACCEPTED', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: null,
      now,
      baseSpeedKmh: 25,
    });
    expect(noRider.distance_km).toBe(Math.round(restDropKm * 100) / 100);
    expect(noRider.speed_kmh).toBe(25);
    expect(noRider.eta_seconds).toBe(Math.round(restDropKm / 25 * 3600) + 120);
    expect(noRider.eta_iso).toBe(new Date(now + noRider.eta_seconds * 1000).toISOString());

    // Rider at the restaurant: leg1 = 0, still +120 before pickup.
    const atRest = computeEta({
      order: { status: 'READY', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: { lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 0 },
      now,
      baseSpeedKmh: 25,
    });
    expect(atRest.eta_seconds).toBe(Math.round(restDropKm / 25 * 3600) + 120);

    // After pickup: rider â†’ customer only, no +120 buffer, rider speed applies.
    const halfway = {
      lat: (restLoc.lat + drop.lat) / 2,
      lng: (restLoc.lng + drop.lng) / 2,
    };
    const halfKm = haversineKm(halfway, drop);
    const postPickup = computeEta({
      order: { status: 'PICKED_UP', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: { ...halfway, speed_kmh: 20 },
      now,
      baseSpeedKmh: 25,
    });
    expect(postPickup.distance_km).toBe(Math.round(halfKm * 100) / 100);
    expect(postPickup.speed_kmh).toBe(20);
    expect(postPickup.eta_seconds).toBe(Math.round(halfKm / 20 * 3600));
    expect(postPickup.eta_seconds).toBeLessThan(atRest.eta_seconds);

    // Rolling speed clamped into [10, 45]; <= 3 km/h falls back to base speed.
    const tooFast = computeEta({
      order: { status: 'PICKED_UP', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: { ...halfway, speed_kmh: 80 },
      now,
    });
    expect(tooFast.speed_kmh).toBe(45);
    const tooSlow = computeEta({
      order: { status: 'PICKED_UP', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: { ...halfway, speed_kmh: 5 },
      now,
    });
    expect(tooSlow.speed_kmh).toBe(10);
    const stopped = computeEta({
      order: { status: 'PICKED_UP', dropoff: drop },
      restaurant: restaurantDoc,
      riderLoc: { ...halfway, speed_kmh: 2 },
      now,
      baseSpeedKmh: 25,
    });
    expect(stopped.speed_kmh).toBe(25);
    expect(stopped.eta_seconds).toBe(Math.round(halfKm / 25 * 3600));

    // Terminal states: ETA 0 and null eta_iso.
    for (const status of ['DELIVERED', 'CANCELLED']) {
      const done = computeEta({
        order: { status, dropoff: drop },
        restaurant: restaurantDoc,
        riderLoc: { ...halfway, speed_kmh: 20 },
        now,
      });
      expect(done.eta_seconds).toBe(0);
      expect(done.eta_iso).toBeNull();
      expect(done.distance_km).toBe(0);
    }
  });

  it('SSE auth accepts Bearer or ?token= and rejects bad auth/ownership/ids with the error envelope', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurant.id,
    });
    const id = paid.order.id;

    const noAuth = await openSse(trackUrl(id)).ready;
    expectErrorBody(noAuth, 401, 'UNAUTHORIZED');

    const badToken = await openSse(trackUrl(id), { token: 'not.a.jwt' }).ready;
    expectErrorBody(badToken, 401, 'INVALID_TOKEN');

    const otherCustomer = await openSse(trackUrl(id), { token: customerB.token }).ready;
    expectErrorBody(otherCustomer, 403, 'FORBIDDEN');

    const missingOrder = await openSse(trackUrl('0000000000000000000000aa'), {
      token: customerA.token,
    }).ready;
    expectErrorBody(missingOrder, 404, 'ORDER_NOT_FOUND');

    const badId = await openSse(`${http.url}/api/orders/not-an-objectid/track`, {
      token: customerA.token,
    }).ready;
    expectErrorBody(badId, 400, 'VALIDATION_ERROR');

    const queryBad = await openSse(`${trackUrl(id)}?token=garbage`).ready;
    expectErrorBody(queryBad, 401, 'INVALID_TOKEN');

    // Restaurant owner and admin may also subscribe; rider (unassigned) may not.
    const asRestaurant = openSse(trackUrl(id), { token: restaurant.token });
    expect((await asRestaurant.ready).status).toBe(200);
    await asRestaurant.waitForEvent('snapshot');
    asRestaurant.close();
    await waitNumSub(trackChannel(id), 0, 'restaurant stream closed');

    const asRider = await openSse(trackUrl(id), { token: rider.token }).ready;
    expectErrorBody(asRider, 403, 'FORBIDDEN');
  });

  it('emits an initial snapshot over Bearer and ?token= streams with SSE headers and keepalives', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurant.id,
    });
    const id = paid.order.id;
    const channel = trackChannel(id);

    const bearerStream = openSse(trackUrl(id), { token: customerA.token });
    const bearerState = await bearerStream.ready;
    expect(bearerState.status).toBe(200);
    expect(bearerState.headers['content-type']).toMatch(/text\/event-stream/);
    expect(bearerState.headers['cache-control']).toMatch(/no-cache/);
    const snap1 = await bearerStream.waitForEvent('snapshot');
    expect(snap1.id).toBe('1');
    expect(snap1.data.id).toBe(id);
    expect(snap1.data.status).toBe('ACCEPTED');
    expect(snap1.data.payment_status).toBe('PAID');
    expect(typeof snap1.data.total).toBe('number');
    expect(snap1.data.total).toBeCloseTo(paid.order.total, 2);
    expect(typeof snap1.data.eta_seconds).toBe('number');
    expect(snap1.data.eta_iso).toBeTypeOf('string');

    const queryStream = openSse(`${trackUrl(id)}?token=${encodeURIComponent(customerA.token)}`);
    const queryState = await queryStream.ready;
    expect(queryState.status).toBe(200);
    const snap2 = await queryStream.waitForEvent('snapshot');
    expect(snap2.data.id).toBe(snap1.data.id);
    expect(snap2.data.status).toBe(snap1.data.status);
    expect(snap2.data.payment_status).toBe(snap1.data.payment_status);
    expect(snap2.data.total).toBe(snap1.data.total);
    expect(snap2.data.eta_seconds).toBe(snap1.data.eta_seconds);
    expect(snap2.data.assigned_rider_id).toBeNull();
    expect(snap2.data.eta_iso).toBeTypeOf('string');
    expect(snap2.id).toBe('1');

    // Keepalive comment frames every SSE_KEEPALIVE_MS (250ms in this test app).
    await bearerStream.waitForComment('keepalive', 3000);
    await queryStream.waitForComment('keepalive', 3000);
    // Keepalives are comments, not data events.
    expect(bearerStream.state.events.every((ev) => ev.event !== 'keepalive')).toBe(true);

    expect(await numSub(channel)).toBe(2);
    bearerStream.close();
    queryStream.close();
    await waitNumSub(channel, 0, 'both streams unsubscribed');
  });

  it('streams status, offer, assignment, location and eta events with monotonic ids through delivery', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Tracker Pizza', price: 200, qty: 1 }],
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng + 0.005, text: 'Live Lifecycle' },
    });
    const orderId = paid.order.id;
    const stream = openSse(trackUrl(orderId), { token: customerA.token });
    expect((await stream.ready).status).toBe(200);
    const snapshot = await stream.waitForEvent('snapshot');
    expect(snapshot.data.status).toBe('ACCEPTED');

    expect(
      (
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'READY' })
      ).status
    ).toBe(200);

    // READY transition â†’ status + eta events.
    const readyStatus = await stream.waitForEvent('status', (ev) => ev.data.status === 'READY');
    expect(readyStatus.data.order_id).toBe(orderId);
    expect(readyStatus.data.previous_status).toBe('ACCEPTED');
    expect(readyStatus.data.payment_status).toBe('PAID');
    await stream.waitForEvent('eta', (ev) => ev.data.status === 'READY');

    // Dispatch worker publishes offer_created on the tracking channel.
    const offerEvent = await stream.waitForEvent('offer_created', (ev) => ev.data.order_id === orderId);
    expect(offerEvent.data.rider_id).toBe(rider.id);
    expect(offerEvent.data.batched).toBe(false);
    expect(offerEvent.data.offer_id).toMatch(/^[0-9a-f]{24}$/);

    const offer = await offerFor(rider.id, rider.token, orderId);
    const accepted = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expect(accepted.status).toBe(200);

    const assignment = await stream.waitForEvent('assignment', (ev) => ev.data.order_id === orderId);
    expect(assignment.data.rider_id).toBe(rider.id);
    expect(assignment.data.assigned_at).toBeTypeOf('string');
    expect(assignment.data.eta_seconds).toBeGreaterThan(0);
    expect(assignment.data.rider_location).toBeTruthy();
    expect(assignment.data.rider_location.lat).toBeCloseTo(12.9716, 1);
    await stream.waitForEvent('eta', (ev) => ev.data.status === 'READY' && ev.data.eta_seconds > 0);

    // Rider pings a new location: throttled location + eta events fan out.
    const pingLat = 12.9755;
    const pingLng = 77.5985;
    const ping = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: pingLat, lng: pingLng, heading: 70, speed_kmh: 18 });
    expect(ping.status).toBe(200);
    const loc = await stream.waitForEvent(
      'location',
      (ev) => ev.data.lat === pingLat && ev.data.lng === pingLng
    );
    expect(loc.data.order_id).toBe(orderId);
    expect(loc.data.rider_id).toBe(rider.id);
    expect(loc.data.heading).toBe(70);
    expect(loc.data.speed_kmh).toBe(18);
    expect(loc.data.status).toBe('READY');
    expect(loc.data.eta_iso).toBeTypeOf('string');
    const locEta = await stream.waitForEvent(
      'eta',
      (ev) => ev.data.eta_seconds === loc.data.eta_seconds
    );
    expect(locEta.data.rider_id).toBe(rider.id);

    // PICKED_UP â†’ status + eta.
    expect(
      (
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(rider.token))
          .send({ status: 'PICKED_UP' })
      ).status
    ).toBe(200);
    const picked = await stream.waitForEvent(
      'status',
      (ev) => ev.data.status === 'PICKED_UP'
    );
    expect(picked.data.previous_status).toBe('READY');
    await stream.waitForEvent('eta', (ev) => ev.data.status === 'PICKED_UP');

    // DELIVERED â†’ status + eta with 0 ETA.
    expect(
      (
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(rider.token))
          .send({ status: 'DELIVERED' })
      ).status
    ).toBe(200);
    const delivered = await stream.waitForEvent(
      'status',
      (ev) => ev.data.status === 'DELIVERED'
    );
    expect(delivered.data.previous_status).toBe('PICKED_UP');
    const finalEta = await stream.waitForEvent(
      'eta',
      (ev) => ev.data.status === 'DELIVERED' && ev.data.eta_seconds === 0
    );
    expect(finalEta.data.eta_seconds).toBe(0);

    // Event ids are strictly monotonic (1, 2, 3, ...) with no duplicates or gaps.
    const ids = stream.state.events.map((ev) => Number(ev.id));
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(ids).toEqual(ids.map((_, idx) => idx + 1));
    expect(stream.state.events[0].event).toBe('snapshot');
    expect(stream.countEvents('status')).toBe(3);

    stream.close();
    await waitNumSub(trackChannel(orderId), 0, 'lifecycle stream closed');
  });

  it('fans out rider location to tracking subscribers at most once per throttle window', async () => {
    const orderId = await paidReadyOrder('Throttle Order');
    const offer = await offerFor(rider.id, rider.token, orderId);
    expect((await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token)).status).toBe(200);

    const stream = openSse(trackUrl(orderId), { token: customerA.token });
    await stream.ready;
    await stream.waitForEvent('snapshot');
    // Drain the assignment eta published before the subscription connected.
    const baselineLocations = stream.countEvents('location');

    const pings = [
      { lat: 12.973, lng: 77.595 },
      { lat: 12.974, lng: 77.596 },
      { lat: 12.975, lng: 77.597 },
      { lat: 12.976, lng: 77.598 },
      { lat: 12.977, lng: 77.599 },
    ];
    for (const p of pings) {
      const res = await h.agent
        .post(`/api/riders/${rider.id}/location`)
        .set(bearer(rider.token))
        .send({ ...p, speed_kmh: 15 });
      expect(res.status).toBe(200);
    }

    const first = await stream.waitForEvent('location', (ev) => ev.data.lat === pings[0].lat);
    expect(first.data.lng).toBe(pings[0].lng);
    // Allow any (incorrect) extra publishes to arrive before asserting the count.
    await sleep(350);
    const locations = stream.state.events.filter((ev) => ev.event === 'location');
    expect(locations.length - baselineLocations).toBe(1);
    expect(stream.countEvents('location', (ev) => ev.data.lat === pings[1].lat)).toBe(0);

    // After the 2s throttle window, the next ping fans out again.
    await sleep(2100);
    const late = { lat: 12.979, lng: 77.601 };
    const latePing = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ ...late, speed_kmh: 15 });
    expect(latePing.status).toBe(200);
    await stream.waitForEvent('location', (ev) => ev.data.lat === late.lat, 3000);
    const locationsAfter = stream.state.events.filter((ev) => ev.event === 'location');
    expect(locationsAfter.length - baselineLocations).toBe(2);
    // Location data always includes its ETA context.
    expect(locationsAfter.at(-1).data.eta_seconds).toBeGreaterThan(0);

    stream.close();
    await waitNumSub(trackChannel(orderId), 0, 'throttle stream closed');

    // Clean up the assigned order so the seeded rider is free for later tests.
    expect(
      (await h.agent.post(`/api/orders/${orderId}/status`).set(bearer(restaurant.token)).send({ status: 'CANCELLED' })).status
    ).toBe(200);
  });

  it('isolates subscribers and cleans up Redis subscriptions with zero leaks on disconnect', async () => {
    const paid = await createPaidOrder(h.agent, {
      token: customerA.token,
      restaurantId: restaurant.id,
    });
    const id = paid.order.id;
    const channel = trackChannel(id);
    expect(await numSub(channel)).toBe(0);

    const stream1 = openSse(trackUrl(id), { token: customerA.token });
    const stream2 = openSse(`${trackUrl(id)}?token=${encodeURIComponent(customerA.token)}`);
    expect((await stream1.ready).status).toBe(200);
    expect((await stream2.ready).status).toBe(200);
    await stream1.waitForEvent('snapshot');
    await stream2.waitForEvent('snapshot');
    expect(await numSub(channel)).toBe(2);

    // Closing one stream must not disturb the other subscriber.
    stream1.close();
    await waitNumSub(channel, 1, 'one subscriber left');

    expect(
      (
        await h.agent
          .post(`/api/orders/${id}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'READY' })
      ).status
    ).toBe(200);
    const live = await stream2.waitForEvent('status', (ev) => ev.data.status === 'READY');
    expect(live.data.order_id).toBe(id);
    // The closed stream received nothing further after its snapshot.
    expect(stream1.countEvents('status')).toBe(0);

    stream2.close();
    await waitNumSub(channel, 0, 'all subscribers removed after disconnect');
    await sleep(150);
    expect(await numSub(channel)).toBe(0);

    // Cancel the READY order (offer cancelled, timeout job removed).
    expect(
      (
        await h.agent
          .post(`/api/orders/${id}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'CANCELLED', reason: 'cleanup' })
      ).status
    ).toBe(200);
    const stored = await Order.findById(id).lean();
    expect(stored.status).toBe('CANCELLED');
  });
});
