import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  startTestApp,
  registerUser,
  bearer,
  createOrderRequest,
  createPaidOrder,
  sendSignedWebhook,
  signWebhook,
  webhookPayload,
  waitFor,
  TEST_JWT_SECRET,
} from './helpers/app.js';
import { openSse } from './helpers/sse.js';
import {
  Order,
  Offer,
  User,
  Restaurant,
  DispatchAssignment,
  RiderLocationLog,
} from '../src/models/index.js';
import { haversineKm } from '../src/utils/geo.js';
import { REDIS_KEYS } from '../src/services/locationService.js';
import { trackChannel } from '../src/services/trackingService.js';

const EXPECTED_PATHS = [
  '/healthz',
  '/api/auth/register',
  '/api/auth/login',
  '/api/eval/actors',
  '/api/orders',
  '/api/orders/{id}',
  '/api/orders/{id}/status',
  '/api/orders/{id}/track',
  '/api/riders/{id}/location',
  '/api/riders/{id}/offers',
  '/api/riders/{id}/offers/{offerId}/accept',
  '/api/payments/webhook',
  '/api/support/ask',
].sort();

const SUPPORT_KEYS = [
  'answer',
  'delay_reason',
  'eta_seconds',
  'grounded',
  'order_id',
  'status',
  'tool_calls_used',
];
const ALL_TOOLS = [
  'get_order_status',
  'get_order_events',
  'get_rider_eta',
  'classify_delay_reason',
];
const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_PENDING',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_OFFLINE',
  'TRAFFIC_OR_DISTANCE',
  'CANCELLED',
];
const ORDER_VIEW_KEYS = [
  'id',
  'status',
  'total',
  'payment_status',
  'assigned_rider_id',
  'eta_seconds',
  'eta_iso',
  'rider_location',
  'batch_group_id',
  'events',
];

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body).toHaveProperty('error');
  const { error } = res.body;
  expect(Object.keys(error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
  if (code) expect(error.code).toBe(code);
  expect(error.message).toBeTypeOf('string');
  expect(error.request_id).toBe(res.headers['x-request-id']);
  expect(Object.keys(res.body).sort()).toEqual(['error']);
  return error;
}

function expectKeys(obj, keys) {
  expect(Object.keys(obj).sort()).toEqual([...keys].sort());
}

function collectRefs(node, refs) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string' && value.startsWith('#/')) refs.push(value);
    else collectRefs(value, refs);
  }
}

function resolveRef(spec, ref) {
  let cur = spec;
  for (const part of ref.slice(2).split('/')) {
    cur = cur?.[part];
    if (cur === undefined) return undefined;
  }
  return cur;
}

describe('Evaluation contract (black-box acceptance)', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let http;
  let admin;
  let actors;
  let restaurant;
  let restLoc;
  let customer;
  let otherCustomer;
  let firstOrder;
  let paidAcceptedOrderId;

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

  async function setAllRidersOffline() {
    await User.updateMany({ role: 'rider' }, { $set: { isOnline: false } });
    const ids = await h.ctx.redis.smembers(REDIS_KEYS.online);
    if (ids.length > 0) await h.ctx.redis.srem(REDIS_KEYS.online, ...ids);
  }

  async function makeOnlineRider(capacity, loc) {
    const reg = await registerUser(h.agent, { role: 'rider', capacity });
    const rider = { id: reg.user.id, token: reg.token, capacity };
    const res = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: loc.lat, lng: loc.lng, speed_kmh: 0 });
    expect(res.status).toBe(200);
    expect(res.body.online).toBe(true);
    return rider;
  }

  async function paidOrderId() {
    const paid = await createPaidOrder(h.agent, {
      token: customer.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Contract Pizza', price: 100, qty: 1 }],
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng, text: 'Contract dropoff' },
    });
    return paid.order.id;
  }

  async function readyOrderId() {
    const id = await paidOrderId();
    const res = await h.agent
      .post(`/api/orders/${id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY');
    return id;
  }

  async function offerForOrder(rider, orderId) {
    return waitFor(
      async () => {
        const res = await h.agent.get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token));
        if (res.status !== 200) return null;
        return res.body.offers.find((o) => o.order_id === orderId) || null;
      },
      { timeout: 8000, label: `offer for order ${orderId}` }
    );
  }

  async function cancelReadyOrder(orderId, token) {
    const res = await h.agent
      .post(`/api/orders/${orderId}/status`)
      .set(bearer(token))
      .send({ status: 'CANCELLED', reason: 'contract test cleanup' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    return res;
  }

  beforeAll(async () => {
    h = await startTestApp({
      name: 'evalcontract',
      config: { sseKeepaliveMs: 200, sseLocationThrottleMs: 2000, offerTimeoutMs: 60_000 },
    });
    http = await h.startHttp();
    const adminReg = await registerUser(h.agent, {
      role: 'admin',
      email: 'contract-admin@example.test',
    });
    admin = { id: adminReg.user.id, token: adminReg.token };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('CP-0: /healthz reports connected services and /docs serves a resolvable OpenAPI 3.1 spec', async () => {
    const health = await h.agent.get('/healthz');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      status: 'ok',
      mongo: 'connected',
      redis: 'ready',
      workers: true,
    });

    const docs = await h.agent.get('/docs');
    expect(docs.status).toBe(200);
    expect(docs.headers['content-type']).toMatch(/text\/html/);
    expect(docs.text.toLowerCase()).toContain('swagger');

    // Root URL serves the built website (client/dist) when present, otherwise
    // redirects to the docs UI — never a 404 JSON error.
    const root = await h.agent.get('/');
    const spaBuilt = fs.existsSync(new URL('../../client/dist/index.html', import.meta.url));
    if (spaBuilt) {
      expect(root.status).toBe(200);
      expect(root.headers['content-type']).toMatch(/text\/html/);
      expect(root.text).toContain('<div id="root">');
      const spaRoute = await h.agent.get('/demo');
      expect(spaRoute.status).toBe(200);
      expect(spaRoute.headers['content-type']).toMatch(/text\/html/);
      // Unknown API routes still return the canonical JSON 404 envelope.
      const unknownApi = await h.agent.get('/api/definitely-not-a-route');
      expect(unknownApi.status).toBe(404);
      expect(unknownApi.body.error.code).toBe('NOT_FOUND');
    } else {
      expect(root.status).toBe(302);
      expect(root.headers.location).toBe('/docs');
    }

    const specRes = await h.agent.get('/docs/openapi.json');
    expect(specRes.status).toBe(200);
    expect(specRes.headers['content-type']).toMatch(/application\/json/);
    const spec = specRes.body;
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths).sort()).toEqual(EXPECTED_PATHS);

    const refs = [];
    collectRefs(spec, refs);
    expect(refs.length).toBeGreaterThan(25);
    for (const ref of refs) {
      expect(resolveRef(spec, ref), `unresolved $ref ${ref}`).toBeTruthy();
    }

    const supportResponse = spec.components.schemas.SupportAskResponse;
    expectKeys(supportResponse.properties, SUPPORT_KEYS);
    expect(supportResponse.properties.delay_reason.enum).toEqual(DELAY_REASONS);
    expect(supportResponse.properties.tool_calls_used.items).toEqual({ type: 'string' });
  });

  it('eval actors hook seeds online riders in Mongo + Redis GEO with tokens (ENABLE_EVAL_ACTORS=true)', async () => {
    const near = { lat: 12.9716, lng: 77.5946 };
    const res = await h.agent
      .post('/api/eval/actors')
      .send({ riders: 3, restaurants: 2, customers: 2, near, rider_capacity: 3 });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);
    actors = res.body;

    for (const rider of actors.riders) {
      expectKeys(rider, ['id', 'token', 'capacity']);
      expect(rider.id).toMatch(/^[0-9a-f]{24}$/);
      expect(rider.capacity).toBe(3);
      const decoded = jwt.verify(rider.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.sub).toBe(rider.id);
      expect(decoded.role).toBe('rider');
      expect(typeof decoded.iat).toBe('number');
      expect(decoded.exp).toBeGreaterThan(decoded.iat);

      const doc = await User.findById(rider.id).lean();
      expect(doc.role).toBe('rider');
      expect(doc.isOnline).toBe(true);
      expect(doc.capacity).toBe(3);
      expect(doc.activeOrderCount).toBe(0);

      expect(await h.ctx.redis.sismember(REDIS_KEYS.online, rider.id)).toBe(1);
      expect(await h.ctx.redis.sismember(REDIS_KEYS.dirty, rider.id)).toBe(1);
      const hb = Number(await h.ctx.redis.zscore(REDIS_KEYS.lastSeen, rider.id));
      expect(Math.abs(Date.now() - hb)).toBeLessThan(10_000);
      const pos = await h.ctx.redis.geopos(REDIS_KEYS.geo, rider.id);
      expect(pos?.[0]).toBeTruthy();
      const distKm = haversineKm(near, { lat: Number(pos[0][1]), lng: Number(pos[0][0]) });
      expect(distKm).toBeGreaterThanOrEqual(0.045);
      expect(distKm).toBeLessThanOrEqual(0.42);
      const meta = await h.ctx.redis.hgetall(REDIS_KEYS.riderMeta(rider.id));
      expect(Number(meta.lat)).toBeCloseTo(doc.lastLocation.lat, 5);
      expect(Number(meta.lng)).toBeCloseTo(doc.lastLocation.lng, 5);
    }

    for (const rest of actors.restaurants) {
      expectKeys(rest, ['id', 'token']);
      const decoded = jwt.verify(rest.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.role).toBe('restaurant');
      const owner = await User.findById(decoded.sub).lean();
      expect(owner.role).toBe('restaurant');
      expect(owner.restaurantId.toString()).toBe(rest.id);
      const restDoc = await Restaurant.findById(rest.id).lean();
      expect(restDoc.ownerId.toString()).toBe(decoded.sub);
      expect(Array.isArray(restDoc.menu)).toBe(true);
      expect(restDoc.menu.length).toBeGreaterThan(0);
      const distKm = haversineKm(near, {
        lat: restDoc.location.coordinates[1],
        lng: restDoc.location.coordinates[0],
      });
      expect(distKm).toBeGreaterThanOrEqual(0.045);
      expect(distKm).toBeLessThanOrEqual(0.42);
    }

    for (const cust of actors.customers) {
      expectKeys(cust, ['id', 'token']);
      const decoded = jwt.verify(cust.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.role).toBe('customer');
      expect(decoded.sub).toBe(cust.id);
      expect((await User.findById(cust.id).lean()).isOnline).toBe(false);
    }

    // Defaults: 1 rider with the default capacity of 2 when fields are omitted.
    const defaults = await h.agent.post('/api/eval/actors').send({ riders: 1, restaurants: 0, customers: 0 });
    expect(defaults.status).toBe(201);
    expect(defaults.body.riders).toHaveLength(1);
    expect(defaults.body.riders[0].capacity).toBe(2);
    expect(defaults.body.restaurants).toEqual([]);
    expect(defaults.body.customers).toEqual([]);

    restaurant = actors.restaurants[0];
    customer = actors.customers[0];
    otherCustomer = actors.customers[1];
    const restDoc = await Restaurant.findById(restaurant.id).lean();
    restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
  }, 20_000);

  it('order creation is idempotent, server-priced and shaped with top-level id/status/total', async () => {
    const items = [{ name: 'Contract Pizza', price: 250, qty: 2 }];
    const payload = {
      restaurant_id: restaurant.id,
      items,
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng + 0.01, text: 'Contract home' },
    };

    const before = await Order.countDocuments({});
    const missing = await h.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .send(payload);
    expectError(missing, 400, 'MISSING_IDEMPOTENCY_KEY');
    expect(await Order.countDocuments({})).toBe(before);

    const key = `contract-${randomUUID()}`;
    const first = await h.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', key)
      .send(payload);
    expect(first.status).toBe(201);
    expect(first.headers['x-idempotent-replay']).toBeUndefined();
    const order = first.body;
    expect(order.id).toMatch(/^[0-9a-f]{24}$/);
    expect(order.status).toBe('PLACED');
    expect(order.payment_status).toBe('PENDING');
    expect(order.subtotal).toBe(500);
    expect(order.surge_multiplier).toBe(1);
    expect(order.delivery_fee).toBe(2.99);
    expect(order.total).toBe(502.99);
    expect(typeof order.total).toBe('number');
    expect(order.assigned_rider_id).toBeNull();
    expect(order.batch_group_id).toBeNull();
    expect(order.rider_location).toBeNull();
    expect(typeof order.eta_seconds).toBe('number');
    expect(order.eta_seconds).toBeGreaterThan(0);
    expect(order.eta_iso).toBeTypeOf('string');
    for (const k of ORDER_VIEW_KEYS) expect(order).toHaveProperty(k);
    expect(order.events.map((e) => e.type)).toEqual(['ORDER_PLACED']);

    // Exact replay: 200 + X-Idempotent-Replay + byte-identical canonical body.
    const replay = await h.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', key)
      .send(payload);
    expect(replay.status).toBe(200);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body).toEqual(order);
    expect(await Order.countDocuments({ _id: order.id })).toBe(1);
    expect(await Order.countDocuments({})).toBe(before + 1);

    // Same key, different payload => 409 IDEMPOTENCY_CONFLICT.
    const conflict = await h.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', key)
      .send({ ...payload, items: [{ name: 'Contract Pizza', price: 250, qty: 3 }] });
    expectError(conflict, 409, 'IDEMPOTENCY_CONFLICT');

    const view = await h.agent.get(`/api/orders/${order.id}`).set(bearer(customer.token));
    expect(view.status).toBe(200);
    expect(view.body.id).toBe(order.id);
    expect(view.body.total).toBe(502.99);
    for (const k of ORDER_VIEW_KEYS) expect(view.body).toHaveProperty(k);

    firstOrder = order;
  }, 20_000);

  it('malformed ObjectIds return 400 envelopes and auth/ownership failures use the canonical error format', async () => {
    const keyBad = await h.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', `bad-${randomUUID()}`)
      .send({ restaurant_id: 'not-an-objectid', items: [{ name: 'Bad' }] });
    expectError(keyBad, 400, 'VALIDATION_ERROR');

    expectError(await h.agent.get('/api/orders/not-an-objectid').set(bearer(customer.token)), 400, 'VALIDATION_ERROR');
    expectError(
      await h.agent
        .post('/api/orders/not-an-objectid/status')
        .set(bearer(admin.token))
        .send({ status: 'READY' }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent.get('/api/orders/not-an-objectid/track').set(bearer(customer.token)),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent
        .post('/api/riders/not-an-objectid/location')
        .set(bearer(admin.token))
        .send({ lat: 12.97, lng: 77.59 }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent.get('/api/riders/not-an-objectid/offers').set(bearer(admin.token)),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent
        .post('/api/riders/not-an-objectid/offers/also-bad/accept')
        .set(bearer(admin.token)),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent
        .post('/api/support/ask')
        .set(bearer(customer.token))
        .send({ order_id: 'not-an-objectid', question: 'Status?' }),
      400,
      'VALIDATION_ERROR'
    );

    // Valid but unknown ids => 404.
    expectError(
      await h.agent.get('/api/orders/000000000000000000000000').set(bearer(customer.token)),
      404,
      'ORDER_NOT_FOUND'
    );
    expectError(
      await h.agent.get('/api/riders/0000000000000000000000ab/offers').set(bearer(admin.token)),
      404,
      'RIDER_NOT_FOUND'
    );
    expectError(
      await h.agent
        .post('/api/riders/0000000000000000000000ab/location')
        .set(bearer(admin.token))
        .send({ lat: 12.97, lng: 77.59 }),
      404,
      'RIDER_NOT_FOUND'
    );
    expectError(await h.agent.get('/api/does-not-exist').set(bearer(customer.token)), 404, 'NOT_FOUND');

    // Auth, ownership and role gates.
    expectError(await h.agent.get(`/api/orders/${firstOrder.id}`), 401, 'UNAUTHORIZED');
    expectError(
      await h.agent.get(`/api/orders/${firstOrder.id}`).set(bearer(otherCustomer.token)),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent.get(`/api/orders/${firstOrder.id}`).set(bearer('garbage.token.value')),
      401,
      'INVALID_TOKEN'
    );
    expectError(
      await h.agent
        .post('/api/orders')
        .set(bearer(actors.riders[0].token))
        .set('Idempotency-Key', `rider-${randomUUID()}`)
        .send({ restaurant_id: restaurant.id, items: [{ name: 'No', price: 10, qty: 1 }] }),
      403,
      'FORBIDDEN'
    );
    // Admin can read any order.
    const asAdmin = await h.agent.get(`/api/orders/${firstOrder.id}`).set(bearer(admin.token));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.id).toBe(firstOrder.id);
    // Restaurant owner, but wrong restaurant, cannot read.
    expectError(
      await h.agent.get(`/api/orders/${firstOrder.id}`).set(bearer(actors.restaurants[1].token)),
      403,
      'FORBIDDEN'
    );
  });

  it('payment webhook verifies raw-byte HMAC, is idempotent, rejects amount mismatches and pays + accepts atomically', async () => {
    const created = await createOrderRequest(h.agent, {
      token: customer.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Webhook Pizza', price: 200, qty: 1 }],
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng, text: 'Webhook dropoff' },
    });
    expect(created.status).toBe(201);
    const orderId = created.body.id;
    const total = created.body.total;
    expect(total).toBe(202.99);

    // Unpaid PLACED -> ACCEPTED is blocked by the payment gate.
    expectError(
      await h.agent
        .post(`/api/orders/${orderId}/status`)
        .set(bearer(restaurant.token))
        .send({ status: 'ACCEPTED' }),
      409,
      'PAYMENT_REQUIRED'
    );

    const eventId = `evt_${randomUUID()}`;
    const payload = webhookPayload(orderId, total, eventId);

    // Missing / malformed / wrong-secret signatures.
    const noSig = await h.agent.post('/api/payments/webhook').send(payload);
    expectError(noSig, 401, 'INVALID_SIGNATURE');
    const badSig = await h.agent
      .post('/api/payments/webhook')
      .set('X-Signature', 't=123,v1=deadbeef')
      .send(payload);
    expectError(badSig, 401, 'INVALID_SIGNATURE');
    const wrongSecret = await sendSignedWebhook(h.agent, payload, { secret: 'whsec_not_the_right_secret' });
    expectError(wrongSecret, 401, 'INVALID_SIGNATURE');

    // Correctly signed but stale timestamp (> 300s tolerance).
    const stale = await sendSignedWebhook(h.agent, payload, {
      timestamp: Math.floor(Date.now() / 1000) - 1000,
    });
    expectError(stale, 401, 'WEBHOOK_TIMESTAMP_EXPIRED');

    // Correctly signed wrong amount.
    const mismatch = await sendSignedWebhook(h.agent, webhookPayload(orderId, total + 5, eventId));
    expectError(mismatch, 400, 'AMOUNT_MISMATCH');

    // Still unpaid after all rejected attempts.
    const stillPlaced = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
    expect(stillPlaced.body.status).toBe('PLACED');
    expect(stillPlaced.body.payment_status).toBe('PENDING');

    // Valid signature computed over the exact raw bytes (with unusual spacing).
    const rawBody = `{ "id": "${eventId}",  "type": "payment.succeeded",\n "data": { "order_id": "${orderId}", "amount": ${total} } }`;
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signWebhook(rawBody, { timestamp });
    const paid = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signature)
      .send(rawBody);
    expect(paid.status).toBe(200);
    expect(paid.body).toEqual({
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: orderId,
      status: 'ACCEPTED',
      payment_status: 'PAID',
    });

    const view = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('ACCEPTED');
    expect(view.body.payment_status).toBe('PAID');
    expect(view.body.accepted_at).toBeTypeOf('string');
    expect(view.body.paid_at).toBeTypeOf('string');
    const types = view.body.events.map((e) => e.type);
    expect(types).toContain('ORDER_PLACED');
    expect(types).toContain('PAYMENT_RECEIVED');
    expect(types).toContain('STATUS_CHANGED');
    const statusEvent = view.body.events.find((e) => e.type === 'STATUS_CHANGED');
    expect(statusEvent.reason).toBe('PAYMENT_SUCCEEDED');
    expect(statusEvent.from).toBe('PLACED');
    expect(statusEvent.to).toBe('ACCEPTED');
    const eventCount = view.body.events.length;

    // Duplicate delivery of the exact same event id is a 200 no-op.
    const dup = await sendSignedWebhook(
      h.agent,
      webhookPayload(orderId, total, eventId),
      { rawBody, timestamp }
    );
    expect(dup.status).toBe(200);
    expect(dup.body).toEqual({ received: true, duplicate: true });
    const afterDup = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
    expect(afterDup.body.events).toHaveLength(eventCount);
    expect(afterDup.body.status).toBe('ACCEPTED');
    expect(afterDup.body.payment_status).toBe('PAID');

    paidAcceptedOrderId = orderId;
  }, 20_000);

  it('support agent returns the exact grounded answer shape from deterministic tools when no LLM key is set', async () => {
    expect(h.config.llmApiKey).toBe('');

    // ACCEPTED + PAID order, no rider yet -> RESTAURANT_PREP_DELAY.
    const accepted = await h.agent
      .post('/api/support/ask')
      .set(bearer(customer.token))
      .send({ order_id: paidAcceptedOrderId, question: 'Why is my order taking so long?' });
    expect(accepted.status).toBe(200);
    expectKeys(accepted.body, SUPPORT_KEYS);
    expect(accepted.body.order_id).toBe(paidAcceptedOrderId);
    expect(accepted.body.status).toBe('ACCEPTED');
    expect(accepted.body.delay_reason).toBe('RESTAURANT_PREP_DELAY');
    expect(DELAY_REASONS).toContain(accepted.body.delay_reason);
    expect(typeof accepted.body.eta_seconds).toBe('number');
    expect(accepted.body.eta_seconds).toBeGreaterThan(0);
    expect(accepted.body.grounded).toBe(true);
    expect(accepted.body.tool_calls_used).toEqual(ALL_TOOLS);
    expect(accepted.body.answer).toContain(paidAcceptedOrderId);
    expect(accepted.body.answer).toContain('ACCEPTED');
    expect(accepted.body.answer).toContain('RESTAURANT_PREP_DELAY');
    expect(accepted.body.source).toBeUndefined();

    // PLACED + PENDING order -> PAYMENT_PENDING.
    const pending = await h.agent
      .post('/api/support/ask')
      .set(bearer(customer.token))
      .send({ order_id: firstOrder.id, question: 'Has the restaurant accepted my order?' });
    expect(pending.status).toBe(200);
    expectKeys(pending.body, SUPPORT_KEYS);
    expect(pending.body.order_id).toBe(firstOrder.id);
    expect(pending.body.status).toBe('PLACED');
    expect(pending.body.delay_reason).toBe('PAYMENT_PENDING');
    expect(pending.body.grounded).toBe(true);
    expect(pending.body.tool_calls_used).toEqual(ALL_TOOLS);

    // Only the owning customer or an admin may ask; other customers and riders are forbidden.
    expectError(
      await h.agent
        .post('/api/support/ask')
        .set(bearer(otherCustomer.token))
        .send({ order_id: paidAcceptedOrderId, question: 'Where is it?' }),
      403,
      'FORBIDDEN'
    );
    expectError(
      await h.agent
        .post('/api/support/ask')
        .set(bearer(actors.riders[0].token))
        .send({ order_id: paidAcceptedOrderId, question: 'Where is it?' }),
      403,
      'FORBIDDEN'
    );
    const asAdmin = await h.agent
      .post('/api/support/ask')
      .set(bearer(admin.token))
      .send({ order_id: paidAcceptedOrderId, question: 'Status please' });
    expect(asAdmin.status).toBe(200);
    expectKeys(asAdmin.body, SUPPORT_KEYS);
    expect(asAdmin.body.delay_reason).toBe('RESTAURANT_PREP_DELAY');

    expectError(
      await h.agent.post('/api/support/ask').send({ order_id: paidAcceptedOrderId, question: 'Status?' }),
      401,
      'UNAUTHORIZED'
    );
    expectError(
      await h.agent
        .post('/api/support/ask')
        .set(bearer(customer.token))
        .send({ order_id: paidAcceptedOrderId, question: '   ' }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await h.agent
        .post('/api/support/ask')
        .set(bearer(customer.token))
        .send({ order_id: '000000000000000000000000', question: 'Status?' }),
      404,
      'ORDER_NOT_FOUND'
    );
  }, 20_000);

  describe('async dispatch, offer races, live SSE tracking and maintenance contract', () => {
    let riderA;

    beforeAll(async () => {
      await setAllRidersOffline();
      riderA = await makeOnlineRider(3, restLoc);
    });

    it('queues bounded BullMQ jobs, creates one PENDING unexpired offer and lists offers filtered by expiry', async () => {
      expect(h.ctx.queueConn.options.maxRetriesPerRequest).toBeNull();

      const orderId = await readyOrderId();
      const readyView = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
      expect(readyView.body.status).toBe('READY');
      expect(readyView.body.assigned_rider_id).toBeNull();

      const offer = await offerForOrder(riderA, orderId);
      expectKeys(offer, ['offer_id', 'order_id', 'expires_at', 'distance_km', 'batched']);

      // GET offers shape + ownership.
      const list = await h.agent.get(`/api/riders/${riderA.id}/offers`).set(bearer(riderA.token));
      expect(list.status).toBe(200);
      expect(Object.keys(list.body)).toEqual(['offers']);
      expect(list.body.offers.find((o) => o.order_id === orderId)).toEqual(offer);
      expectError(
        await h.agent.get(`/api/riders/${riderA.id}/offers`).set(bearer(actors.riders[0].token)),
        403,
        'FORBIDDEN'
      );
      const adminList = await h.agent.get(`/api/riders/${riderA.id}/offers`).set(bearer(admin.token));
      expect(adminList.status).toBe(200);
      expect(adminList.body.offers.some((o) => o.order_id === orderId)).toBe(true);

      const offerDoc = await Offer.findById(offer.offer_id).lean();
      expect(offerDoc.status).toBe('PENDING');
      expect(offerDoc.orderId.toString()).toBe(orderId);
      expect(offerDoc.riderId.toString()).toBe(riderA.id);

      // The offer timeout job is delayed by OFFER_TIMEOUT_SECONDS and has bounded cleanup opts.
      const timeoutJob = await h.ctx.queues.offerTimeout.getJob(`offer-timeout-${offer.offer_id}`);
      expect(timeoutJob).toBeTruthy();
      expect(timeoutJob.opts.delay).toBe(60_000);
      expect(timeoutJob.opts.removeOnComplete).toBeTruthy();
      expect(timeoutJob.opts.removeOnFail).toBeTruthy();
      const dispatchJob = await h.ctx.queues.dispatch.getJob(`dispatch-${orderId}-0`);
      expect(dispatchJob).toBeTruthy();
      expect(dispatchJob.opts.removeOnComplete).toBeTruthy();
      expect(dispatchJob.opts.removeOnFail).toBeTruthy();

      // Expired offers are filtered out of the list and rejected with 410.
      const expiringOrderId = await readyOrderId();
      const expiringOffer = await offerForOrder(riderA, expiringOrderId);
      expect(expiringOffer.order_id).toBe(expiringOrderId);
      await Offer.updateOne(
        { _id: expiringOffer.offer_id },
        { $set: { expiresAt: new Date(Date.now() - 1500) } }
      );
      const filtered = await h.agent.get(`/api/riders/${riderA.id}/offers`).set(bearer(riderA.token));
      expect(filtered.status).toBe(200);
      expect(filtered.body.offers.some((o) => o.order_id === expiringOrderId)).toBe(false);
      expect(filtered.body.offers.some((o) => o.order_id === orderId)).toBe(true);

      const expiredAccept = await h.agent
        .post(`/api/riders/${riderA.id}/offers/${expiringOffer.offer_id}/accept`)
        .set(bearer(riderA.token));
      expectError(expiredAccept, 410, 'OFFER_EXPIRED');
      expect((await Order.findById(expiringOrderId).lean()).status).toBe('READY');
      await cancelReadyOrder(expiringOrderId, restaurant.token);
      expect((await Offer.findById(expiringOffer.offer_id).lean()).status).toBe('CANCELLED');

      // O1's offer is still live for the lifecycle test.
      const stillThere = await h.agent.get(`/api/riders/${riderA.id}/offers`).set(bearer(riderA.token));
      expect(stillThere.body.offers.find((o) => o.order_id === orderId)).toBeTruthy();
    }, 20_000);

    it('accepts atomically, streams SSE events with monotonic ids, ingests hot-path locations and delivers via FSM', async () => {
      const orderId = await readyOrderId();
      const offer = await offerForOrder(riderA, orderId);

      // Open a Bearer stream first to verify header auth + snapshot, then close it cleanly.
      const bearerStream = openSse(trackUrl(orderId), { token: customer.token });
      const bearerState = await bearerStream.ready;
      expect(bearerState.status).toBe(200);
      expect(bearerState.headers['content-type']).toMatch(/text\/event-stream/);
      const bearerSnap = await bearerStream.waitForEvent('snapshot');
      expect(bearerSnap.id).toBe('1');
      expect(bearerSnap.event).toBe('snapshot');
      expect(bearerSnap.data.id).toBe(orderId);
      expect(bearerSnap.data.status).toBe('READY');
      for (const k of ORDER_VIEW_KEYS.filter((k) => k !== 'events')) {
        expect(bearerSnap.data).toHaveProperty(k);
      }
      bearerStream.close();
      await waitNumSub(trackChannel(orderId), 0, 'bearer stream unsubscribed');

      // Query-token stream for the whole lifecycle.
      const stream = openSse(trackUrl(orderId), { token: customer.token, queryToken: true });
      expect((await stream.ready).status).toBe(200);
      const snap = await stream.waitForEvent('snapshot');
      expect(snap.id).toBe('1');
      expect(snap.data.id).toBe(orderId);
      expect(snap.data.status).toBe('READY');
      expect(snap.data.rider_location).toBeNull();
      expect(snap.data.batch_group_id).toBeNull();
      await stream.waitForComment('keepalive', 3000);
      expect(await numSub(trackChannel(orderId))).toBe(1);

      // Wrong rider cannot accept (ownership enforced on the route).
      expectError(
        await h.agent
          .post(`/api/riders/${riderA.id}/offers/${offer.offer_id}/accept`)
          .set(bearer(actors.riders[0].token)),
        403,
        'FORBIDDEN'
      );

      // Atomic acceptance.
      const accepted = await h.agent
        .post(`/api/riders/${riderA.id}/offers/${offer.offer_id}/accept`)
        .set(bearer(riderA.token));
      expect(accepted.status).toBe(200);
      expectKeys(accepted.body, ['offer_id', 'order_id', 'status', 'rider_active_count', 'batched', 'batch_group_id']);
      expect(accepted.body).toEqual({
        offer_id: offer.offer_id,
        order_id: orderId,
        status: 'ACCEPTED',
        rider_active_count: 1,
        batched: false,
        batch_group_id: null,
      });
      expect((await Offer.findById(offer.offer_id).lean()).status).toBe('ACCEPTED');
      const assignedOrder = await Order.findById(orderId).lean();
      expect(assignedOrder.assignedRiderId.toString()).toBe(riderA.id);
      expect(assignedOrder.batchGroupId).toBeNull();
      const riderAfterAccept = await User.findById(riderA.id).lean();
      expect(riderAfterAccept.activeOrderCount).toBe(1);
      expect(riderAfterAccept.activeOrderIds.map(String)).toEqual([orderId]);
      expect(await DispatchAssignment.countDocuments({ orderId, riderId: riderA.id, status: 'ACTIVE' })).toBe(1);

      // Re-accepting the same offer conflicts.
      const again = await h.agent
        .post(`/api/riders/${riderA.id}/offers/${offer.offer_id}/accept`)
        .set(bearer(riderA.token));
      expectError(again, 409, 'OFFER_ALREADY_RESOLVED');

      // SSE: assignment + refreshed eta.
      const assignmentEv = await stream.waitForEvent('assignment', (ev) => ev.data.order_id === orderId);
      expect(assignmentEv.data.rider_id).toBe(riderA.id);
      expect(assignmentEv.data.assigned_at).toBeTypeOf('string');
      expect(assignmentEv.data.eta_seconds).toBeGreaterThan(0);
      expect(assignmentEv.data.eta_iso).toBeTypeOf('string');
      expect(assignmentEv.data.rider_location).toBeTruthy();
      await stream.waitForEvent('eta', (ev) => ev.data.status === 'READY' && ev.data.eta_seconds > 0);

      // Hot-path location ping: one Redis pipeline, throttled SSE, zero Mongo location writes.
      const pingLoc = { lat: restLoc.lat + 0.004, lng: restLoc.lng + 0.003, heading: 123, speed_kmh: 22 };
      const pingRes = await h.agent
        .post(`/api/riders/${riderA.id}/location`)
        .set(bearer(riderA.token))
        .send(pingLoc);
      expect(pingRes.status).toBe(200);
      expect(pingRes.body.ok).toBe(true);
      expect(pingRes.body.rider_id).toBe(riderA.id);
      expect(pingRes.body.online).toBe(true);

      const pos = await h.ctx.redis.geopos(REDIS_KEYS.geo, riderA.id);
      expect(Number(pos[0][0])).toBeCloseTo(pingLoc.lng, 5);
      expect(Number(pos[0][1])).toBeCloseTo(pingLoc.lat, 5);
      const meta = await h.ctx.redis.hgetall(REDIS_KEYS.riderMeta(riderA.id));
      expect(Number(meta.lat)).toBeCloseTo(pingLoc.lat, 5);
      expect(Number(meta.lng)).toBeCloseTo(pingLoc.lng, 5);
      expect(Number(meta.heading)).toBe(123);
      expect(Number(meta.speed)).toBe(22);
      expect(Date.now() - Number(meta.updatedAt)).toBeLessThan(5000);
      const lastSeen = Number(await h.ctx.redis.zscore(REDIS_KEYS.lastSeen, riderA.id));
      expect(Date.now() - lastSeen).toBeLessThan(5000);
      expect(await h.ctx.redis.sismember(REDIS_KEYS.dirty, riderA.id)).toBe(1);
      expect(await h.ctx.redis.sismember(REDIS_KEYS.online, riderA.id)).toBe(1);
      // No per-ping Mongo write: no location log, User.lastLocation untouched (flusher not run).
      expect(await RiderLocationLog.countDocuments({ riderId: riderA.id })).toBe(0);
      const riderDb = await User.findById(riderA.id).lean();
      expect(riderDb.lastLocation.lat).toBeNull();
      expect(riderDb.lastLocation.lng).toBeNull();
      expect(riderDb.lastLocation.updatedAt).toBeNull();
      expect(await Order.findById(orderId).then((o) => o.status)).toBe('READY');

      const locEv = await stream.waitForEvent(
        'location',
        (ev) => ev.data.order_id === orderId && ev.data.lat === pingLoc.lat
      );
      expect(locEv.data.rider_id).toBe(riderA.id);
      expect(locEv.data.lng).toBe(pingLoc.lng);
      expect(locEv.data.heading).toBe(123);
      expect(locEv.data.speed_kmh).toBe(22);
      expect(locEv.data.status).toBe('READY');
      expect(locEv.data.eta_seconds).toBeGreaterThan(0);
      expect(locEv.data.eta_iso).toBeTypeOf('string');
      await stream.waitForEvent('eta', (ev) => ev.data.eta_seconds === locEv.data.eta_seconds);

      // Admin may ingest for a rider; non-assigned riders may not.
      expectError(
        await h.agent
          .post(`/api/riders/${riderA.id}/location`)
          .set(bearer(actors.riders[1].token))
          .send({ lat: restLoc.lat, lng: restLoc.lng }),
        403,
        'FORBIDDEN'
      );
      const adminPing = await h.agent
        .post(`/api/riders/${riderA.id}/location`)
        .set(bearer(admin.token))
        .send({ lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 20 });
      expect(adminPing.status).toBe(200);
      expect(adminPing.body.rider_id).toBe(riderA.id);

      // FSM role scoping: only the assigned rider can advance READY -> PICKED_UP.
      expectError(
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(actors.riders[2].token))
          .send({ status: 'PICKED_UP' }),
        403,
        'FORBIDDEN'
      );
      expectError(
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'PICKED_UP' }),
        403,
        'FORBIDDEN'
      );
      expectError(
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(customer.token))
          .send({ status: 'PICKED_UP' }),
        403,
        'FORBIDDEN'
      );
      const picked = await h.agent
        .post(`/api/orders/${orderId}/status`)
        .set(bearer(riderA.token))
        .send({ status: 'PICKED_UP' });
      expect(picked.status).toBe(200);
      expect(picked.body.status).toBe('PICKED_UP');
      expect((await User.findById(riderA.id).lean()).activeOrderCount).toBe(1);
      await stream.waitForEvent('status', (ev) => ev.data.order_id === orderId && ev.data.status === 'PICKED_UP');
      await stream.waitForEvent('eta', (ev) => ev.data.status === 'PICKED_UP');

      // Only the assigned rider/admin can deliver.
      expectError(
        await h.agent
          .post(`/api/orders/${orderId}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'DELIVERED' }),
        403,
        'FORBIDDEN'
      );
      const delivered = await h.agent
        .post(`/api/orders/${orderId}/status`)
        .set(bearer(riderA.token))
        .send({ status: 'DELIVERED' });
      expect(delivered.status).toBe(200);
      expect(delivered.body.status).toBe('DELIVERED');
      expect(delivered.body.eta_seconds).toBe(0);
      expect(delivered.body.eta_iso).toBeNull();
      const freed = await User.findById(riderA.id).lean();
      expect(freed.activeOrderCount).toBe(0);
      expect(freed.activeOrderIds).toEqual([]);
      expect(await DispatchAssignment.countDocuments({ orderId, riderId: riderA.id, status: 'ACTIVE' })).toBe(0);
      expect(await DispatchAssignment.countDocuments({ orderId, riderId: riderA.id, status: 'RELEASED' })).toBe(1);
      await stream.waitForEvent('status', (ev) => ev.data.order_id === orderId && ev.data.status === 'DELIVERED');
      const terminalEta = await stream.waitForEvent(
        'eta',
        (ev) => ev.data.order_id === orderId && ev.data.status === 'DELIVERED'
      );
      expect(terminalEta.data.eta_seconds).toBe(0);

      // Terminal states reject every outgoing transition.
      for (const next of ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) {
        expectError(
          await h.agent
            .post(`/api/orders/${orderId}/status`)
            .set(bearer(admin.token))
            .send({ status: next }),
          409,
          'INVALID_STATE_TRANSITION'
        );
      }

      // SSE ids are strictly monotonic from 1 with no gaps, starting with snapshot.
      const events = stream.state.events;
      expect(events[0].event).toBe('snapshot');
      expect(events[0].id).toBe('1');
      expect(events.map((ev) => Number(ev.id))).toEqual(events.map((_, idx) => idx + 1));
      const names = events.map((ev) => ev.event);
      for (const required of ['snapshot', 'assignment', 'eta', 'location', 'status']) {
        expect(names).toContain(required);
      }
      expect(names.filter((n) => n === 'keepalive')).toHaveLength(0);
      expect(stream.state.comments.filter((c) => c === 'keepalive').length).toBeGreaterThanOrEqual(1);

      // Final REST view: delivered order exposes full contract shape + audit trail.
      const finalView = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
      expect(finalView.status).toBe(200);
      for (const k of ORDER_VIEW_KEYS) expect(finalView.body).toHaveProperty(k);
      expect(finalView.body.id).toBe(orderId);
      expect(finalView.body.status).toBe('DELIVERED');
      expect(finalView.body.payment_status).toBe('PAID');
      expect(finalView.body.assigned_rider_id).toBe(riderA.id);
      expect(finalView.body.rider_location.lat).toBeCloseTo(restLoc.lat, 3);
      expect(finalView.body.eta_seconds).toBe(0);
      expect(finalView.body.eta_iso).toBeNull();
      expect(finalView.body.total).toBe(102.99);
      expect(finalView.body.events.map((e) => e.type)).toEqual(
        expect.arrayContaining([
          'ORDER_PLACED',
          'PAYMENT_RECEIVED',
          'STATUS_CHANGED',
          'OFFER_CREATED',
          'OFFER_ACCEPTED',
        ])
      );

      // Clean disconnect removes the Redis subscription with zero leaks.
      expect(await numSub(trackChannel(orderId))).toBe(1);
      stream.close();
      await waitNumSub(trackChannel(orderId), 0, 'lifecycle stream closed');
    }, 30_000);

    it('capacity race: 3 simultaneous accepts on a capacity-2 rider yield exactly 2 success and 1 RIDER_AT_CAPACITY', async () => {
      await setAllRidersOffline();
      const rider = await makeOnlineRider(2, restLoc);

      const orderIds = [await readyOrderId(), await readyOrderId(), await readyOrderId()];
      const offers = [];
      for (const orderId of orderIds) {
        offers.push(await offerForOrder(rider, orderId));
      }

      const results = await Promise.all(
        offers.map((offer) =>
          h.agent.post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`).set(bearer(rider.token))
        )
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 409]);
      const rejected = results.find((r) => r.status === 409);
      expect(rejected.body.error.code).toBe('RIDER_AT_CAPACITY');
      expect(rejected.body.error.request_id).toBe(rejected.headers['x-request-id']);

      const riderDoc = await User.findById(rider.id).lean();
      expect(riderDoc.activeOrderCount).toBe(2);
      expect(riderDoc.activeOrderIds).toHaveLength(2);
      expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'ACTIVE' })).toBe(2);
      expect(
        await Offer.countDocuments({ riderId: rider.id, status: 'ACCEPTED' })
      ).toBe(2);
      expect(await Offer.countDocuments({ riderId: rider.id, status: 'PENDING' })).toBe(1);

      // Exactly one sequential winner and two conflicts for one of the accepted offers.
      for (const offer of offers) {
        const winner = await DispatchAssignment.findOne({ offerId: offer.offer_id }).lean();
        if (winner) expect(winner.status).toBe('ACTIVE');
      }

      // Cancel all three READY orders: rider capacity is fully released and offers cancelled.
      for (const orderId of orderIds) {
        await cancelReadyOrder(orderId, restaurant.token);
      }
      expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
      expect(await DispatchAssignment.countDocuments({ riderId: rider.id, status: 'ACTIVE' })).toBe(0);
      expect(await Offer.countDocuments({ riderId: rider.id, status: 'PENDING' })).toBe(0);
      expect(await Offer.countDocuments({ riderId: rider.id, status: 'CANCELLED' })).toBe(1);
      expect(await Offer.countDocuments({ riderId: rider.id, status: 'ACCEPTED' })).toBe(2);
    }, 20_000);

    it('enforces cancellation role matrix and terminal immutability across PLACED/ACCEPTED/READY/PICKED_UP', async () => {
      await setAllRidersOffline();
      const rider = await makeOnlineRider(2, restLoc);

      // PLACED -> CANCELLED by owning customer.
      const unpaid = await createOrderRequest(h.agent, {
        token: customer.token,
        restaurantId: restaurant.id,
        items: [{ name: 'Cancel Me', price: 100, qty: 1 }],
      });
      expect(unpaid.status).toBe(201);
      const placedCancel = await h.agent
        .post(`/api/orders/${unpaid.body.id}/status`)
        .set(bearer(customer.token))
        .send({ status: 'CANCELLED', reason: 'changed mind' });
      expect(placedCancel.status).toBe(200);
      expect(placedCancel.body.status).toBe('CANCELLED');
      expect(placedCancel.body.cancel_reason).toBe('changed mind');
      expectError(
        await h.agent
          .post(`/api/orders/${unpaid.body.id}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'ACCEPTED' }),
        409,
        'INVALID_STATE_TRANSITION'
      );

      // ACCEPTED -> CANCELLED by owning customer.
      const acceptedId = await paidOrderId();
      const acceptedCancel = await h.agent
        .post(`/api/orders/${acceptedId}/status`)
        .set(bearer(customer.token))
        .send({ status: 'CANCELLED' });
      expect(acceptedCancel.status).toBe(200);
      expect(acceptedCancel.body.status).toBe('CANCELLED');

      // READY -> CANCELLED: role matrix (restaurant/admin only; customer + rider forbidden).
      const readyId = await readyOrderId();
      const pendingOffer = await offerForOrder(rider, readyId);
      expectError(
        await h.agent
          .post(`/api/orders/${readyId}/status`)
          .set(bearer(customer.token))
          .send({ status: 'CANCELLED' }),
        403,
        'FORBIDDEN'
      );
      expectError(
        await h.agent
          .post(`/api/orders/${readyId}/status`)
          .set(bearer(otherCustomer.token))
          .send({ status: 'CANCELLED' }),
        403,
        'FORBIDDEN'
      );
      expectError(
        await h.agent
          .post(`/api/orders/${readyId}/status`)
          .set(bearer(actors.riders[0].token))
          .send({ status: 'CANCELLED' }),
        403,
        'FORBIDDEN'
      );
      const readyCancel = await cancelReadyOrder(readyId, restaurant.token);
      expect(readyCancel.body.status).toBe('CANCELLED');
      expect((await Offer.findById(pendingOffer.offer_id).lean()).status).toBe('CANCELLED');
      expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
      expectError(
        await h.agent
          .post(`/api/riders/${rider.id}/offers/${pendingOffer.offer_id}/accept`)
          .set(bearer(rider.token)),
        409,
        'OFFER_CANCELLED'
      );

      // READY -> PICKED_UP -> CANCELLED (admin only) releases the rider once.
      const pickedId = await readyOrderId();
      const offer = await offerForOrder(rider, pickedId);
      const accepted = await h.agent
        .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
        .set(bearer(rider.token));
      expect(accepted.status).toBe(200);
      expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(1);

      expectError(
        await h.agent
          .post(`/api/orders/${pickedId}/status`)
          .set(bearer(otherCustomer.token))
          .send({ status: 'PICKED_UP' }),
        403,
        'FORBIDDEN'
      );
      const picked = await h.agent
        .post(`/api/orders/${pickedId}/status`)
        .set(bearer(rider.token))
        .send({ status: 'PICKED_UP' });
      expect(picked.status).toBe(200);
      expect(picked.body.status).toBe('PICKED_UP');

      for (const actor of [customer, rider, restaurant, otherCustomer]) {
        expectError(
          await h.agent
            .post(`/api/orders/${pickedId}/status`)
            .set(bearer(actor.token))
            .send({ status: 'CANCELLED', reason: 'not allowed' }),
          403,
          'FORBIDDEN'
        );
      }
      const adminCancel = await h.agent
        .post(`/api/orders/${pickedId}/status`)
        .set(bearer(admin.token))
        .send({ status: 'CANCELLED', reason: 'admin cancel' });
      expect(adminCancel.status).toBe(200);
      expect(adminCancel.body.status).toBe('CANCELLED');
      expect((await User.findById(rider.id).lean()).activeOrderCount).toBe(0);
      expect(await DispatchAssignment.countDocuments({ orderId: pickedId, status: 'ACTIVE' })).toBe(0);
      expect(await DispatchAssignment.countDocuments({ orderId: pickedId, status: 'RELEASED' })).toBe(1);
      expectError(
        await h.agent
          .post(`/api/orders/${pickedId}/status`)
          .set(bearer(admin.token))
          .send({ status: 'DELIVERED' }),
        409,
        'INVALID_STATE_TRANSITION'
      );

      // No rider assigned => READY -> PICKED_UP is rejected even for admin.
      const unassignedId = await readyOrderId();
      await offerForOrder(rider, unassignedId);
      expectError(
        await h.agent
          .post(`/api/orders/${unassignedId}/status`)
          .set(bearer(admin.token))
          .send({ status: 'PICKED_UP' }),
        409,
        'NO_RIDER_ASSIGNED'
      );
      await cancelReadyOrder(unassignedId, restaurant.token);
    }, 20_000);
  });

  it('disables the eval actor hook with 404 when ENABLE_EVAL_ACTORS is not true', async () => {
    const gated = await startTestApp({ name: 'eval-gate', config: { enableEvalActors: false } });
    try {
      const res = await gated.agent.post('/api/eval/actors').send({ riders: 1 });
      expectError(res, 404, 'NOT_FOUND');
      const health = await gated.agent.get('/healthz');
      expect(health.status).toBe(200);
      expect(health.body.workers).toBe(true);
      expect(await gated.agent.get('/docs/openapi.json').then((r) => r.status)).toBe(200);
    } finally {
      await gated.close();
    }
  });
});
