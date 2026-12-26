import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  startTestApp,
  registerUser,
  bearer,
  TEST_JWT_SECRET,
  waitFor,
} from './helpers/app.js';
import { User, Restaurant } from '../src/models/index.js';
import { haversineKm } from '../src/utils/geo.js';
import { REDIS_KEYS } from '../src/services/locationService.js';

function expectErrorEnvelope(res, { status, code }) {
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body).toHaveProperty('error');
  const { error } = res.body;
  expect(error).toBeTypeOf('object');
  expect(error.code).toBe(code);
  expect(error.message).toBeTypeOf('string');
  expect(error.message.length).toBeGreaterThan(0);
  expect(error).toHaveProperty('details');
  expect(error.request_id).toBeTypeOf('string');
  expect(error.request_id.length).toBeGreaterThan(0);
  expect(res.headers['x-request-id']).toBe(error.request_id);
  // Error envelope contains exactly the documented keys.
  expect(Object.keys(error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
}

describe('M1 — auth, error envelope, validation and eval actors', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let harness;

  beforeAll(async () => {
    harness = await startTestApp({ name: 'm1' });
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('GET /healthz reports Mongo, Redis and workers healthy', async () => {
    const res = await harness.agent.get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', mongo: 'connected', redis: 'ready', workers: true });
  });

  it('POST /api/auth/register creates a user and returns an HS256 JWT with sub/role/iat/exp', async () => {
    const res = await harness.agent.post('/api/auth/register').send({
      email: 'Alice@Example.test',
      password: 'password123',
      role: 'customer',
      name: 'Alice',
    });
    expect(res.status).toBe(201);
    expect(res.body.user).toEqual({
      id: expect.any(String),
      role: 'customer',
      email: 'alice@example.test',
    });
    expect(res.body.token).toBeTypeOf('string');

    const decoded = jwt.verify(res.body.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
    expect(decoded.sub).toBe(res.body.user.id);
    expect(decoded.role).toBe('customer');
    expect(typeof decoded.iat).toBe('number');
    expect(typeof decoded.exp).toBe('number');
    expect(decoded.exp).toBeGreaterThan(decoded.iat);

    const header = JSON.parse(Buffer.from(res.body.token.split('.')[0], 'base64url').toString());
    expect(header.alg).toBe('HS256');

    const stored = await User.findOne({ email: 'alice@example.test' }).lean();
    expect(stored).toBeTruthy();
    expect(stored.passwordHash).not.toBe('password123');
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
  });

  it('rejects duplicate email with 409 EMAIL_ALREADY_EXISTS in the canonical envelope', async () => {
    const res = await harness.agent.post('/api/auth/register').send({
      email: 'alice@example.test',
      password: 'password123',
      role: 'customer',
    });
    expectErrorEnvelope(res, { status: 409, code: 'EMAIL_ALREADY_EXISTS' });
  });

  it('rejects invalid registration payloads with 400 VALIDATION_ERROR', async () => {
    const missing = await harness.agent.post('/api/auth/register').send({ email: 'not-an-email' });
    expectErrorEnvelope(missing, { status: 400, code: 'VALIDATION_ERROR' });
    expect(Array.isArray(missing.body.error.details)).toBe(true);
    expect(missing.body.error.details.length).toBeGreaterThan(0);

    const badRole = await harness.agent.post('/api/auth/register').send({
      email: 'badrole@example.test',
      password: 'password123',
      role: 'superuser',
    });
    expectErrorEnvelope(badRole, { status: 400, code: 'VALIDATION_ERROR' });

    const shortPass = await harness.agent.post('/api/auth/register').send({
      email: 'short@example.test',
      password: '123',
      role: 'customer',
    });
    expectErrorEnvelope(shortPass, { status: 400, code: 'VALIDATION_ERROR' });
  });

  it('registers riders with capacity and restaurant owners', async () => {
    const rider = await registerUser(harness.agent, {
      email: 'rider1@example.test',
      role: 'rider',
      capacity: 4,
    });
    expect(rider.user.role).toBe('rider');
    const stored = await User.findById(rider.user.id).lean();
    expect(stored.capacity).toBe(4);
    expect(stored.isOnline).toBe(false);

    const restaurant = await registerUser(harness.agent, {
      email: 'rest1@example.test',
      role: 'restaurant',
    });
    expect(restaurant.user.role).toBe('restaurant');
    const restStored = await User.findById(restaurant.user.id).lean();
    expect(restStored.capacity).toBe(0);
  });

  it('POST /api/auth/login issues a token; wrong credentials return 401 INVALID_CREDENTIALS', async () => {
    const ok = await harness.agent.post('/api/auth/login').send({
      email: 'ALICE@example.test',
      password: 'password123',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe('alice@example.test');
    const decoded = jwt.verify(ok.body.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
    expect(decoded.sub).toBe(ok.body.user.id);
    expect(decoded.role).toBe('customer');

    const badPass = await harness.agent
      .post('/api/auth/login')
      .send({ email: 'alice@example.test', password: 'wrong-password' });
    expectErrorEnvelope(badPass, { status: 401, code: 'INVALID_CREDENTIALS' });

    const unknown = await harness.agent
      .post('/api/auth/login')
      .send({ email: 'nobody@example.test', password: 'password123' });
    expectErrorEnvelope(unknown, { status: 401, code: 'INVALID_CREDENTIALS' });
  });

  it('protected routes reject missing/invalid tokens with the envelope', async () => {
    const noToken = await harness.agent.get('/api/orders/000000000000000000000001');
    expectErrorEnvelope(noToken, { status: 401, code: 'UNAUTHORIZED' });

    const badToken = await harness.agent
      .get('/api/orders/000000000000000000000001')
      .set('Authorization', 'Bearer not.a.jwt');
    expectErrorEnvelope(badToken, { status: 401, code: 'INVALID_TOKEN' });

    const forged = jwt.sign({ role: 'admin' }, 'wrong-secret-wrong-secret', {
      subject: '000000000000000000000001',
      expiresIn: '1h',
    });
    const forgedRes = await harness.agent
      .get('/api/orders/000000000000000000000001')
      .set(bearer(forged));
    expectErrorEnvelope(forgedRes, { status: 401, code: 'INVALID_TOKEN' });

    const expired = jwt.sign({ role: 'customer' }, TEST_JWT_SECRET, {
      subject: '000000000000000000000001',
      expiresIn: -10,
    });
    const expiredRes = await harness.agent
      .get('/api/orders/000000000000000000000001')
      .set(bearer(expired));
    expectErrorEnvelope(expiredRes, { status: 401, code: 'INVALID_TOKEN' });
  });

  it('unknown routes return 404 NOT_FOUND and invalid ObjectIds return 400 (never 500)', async () => {
    const unknown = await harness.agent.get('/api/does-not-exist');
    expectErrorEnvelope(unknown, { status: 404, code: 'NOT_FOUND' });

    const alice = await registerUser(harness.agent, { role: 'customer' });
    const badId = await harness.agent.get('/api/orders/not-an-objectid').set(bearer(alice.token));
    expectErrorEnvelope(badId, { status: 400, code: 'VALIDATION_ERROR' });

    const castLike = await harness.agent.get('/api/orders/12345').set(bearer(alice.token));
    expectErrorEnvelope(castLike, { status: 400, code: 'VALIDATION_ERROR' });

    const missing = await harness.agent
      .get('/api/orders/000000000000000000000009')
      .set(bearer(alice.token));
    expectErrorEnvelope(missing, { status: 404, code: 'ORDER_NOT_FOUND' });
  });

  it('malformed JSON bodies return 400 INVALID_JSON via the error envelope', async () => {
    const res = await harness.agent
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "broken"');
    expectErrorEnvelope(res, { status: 400, code: 'INVALID_JSON' });
  });

  it('respects caller-provided X-Request-Id and echoes generated ids', async () => {
    const supplied = await harness.agent
      .get('/api/nope')
      .set('X-Request-Id', 'req-custom-123');
    expect(supplied.status).toBe(404);
    expect(supplied.headers['x-request-id']).toBe('req-custom-123');
    expect(supplied.body.error.request_id).toBe('req-custom-123');

    const generated = await harness.agent.get('/api/nope');
    expect(generated.headers['x-request-id']).toBe(generated.body.error.request_id);
  });

  it('POST /api/eval/actors is gated by ENABLE_EVAL_ACTORS', async () => {
    const original = harness.ctx.config.enableEvalActors;
    harness.ctx.config.enableEvalActors = false;
    try {
      const disabled = await harness.agent.post('/api/eval/actors').send({ riders: 1 });
      expectErrorEnvelope(disabled, { status: 404, code: 'NOT_FOUND' });
    } finally {
      harness.ctx.config.enableEvalActors = original;
    }
  });

  it('POST /api/eval/actors seeds online riders, restaurants and customers with tokens', async () => {
    const near = { lat: 12.9716, lng: 77.5946 };
    const res = await harness.agent.post('/api/eval/actors').send({
      riders: 3,
      restaurants: 2,
      customers: 2,
      near,
      rider_capacity: 3,
    });
    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);

    const riderIds = [];
    for (const rider of res.body.riders) {
      expect(rider.id).toMatch(/^[0-9a-f]{24}$/);
      expect(rider.token).toBeTypeOf('string');
      expect(rider.capacity).toBe(3);
      const decoded = jwt.verify(rider.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.sub).toBe(rider.id);
      expect(decoded.role).toBe('rider');

      const stored = await User.findById(rider.id).lean();
      expect(stored.isOnline).toBe(true);
      expect(stored.role).toBe('rider');
      expect(stored.capacity).toBe(3);
      expect(stored.activeOrderCount).toBe(0);

      // Seeded online in Redis hot-path structures.
      const geoScore = await harness.ctx.redis.zscore(REDIS_KEYS.geo, rider.id);
      expect(geoScore).not.toBeNull();
      const heartbeat = await harness.ctx.redis.zscore(REDIS_KEYS.lastSeen, rider.id);
      expect(Number(heartbeat)).toBeGreaterThan(Date.now() - 60_000);
      expect(await harness.ctx.redis.sismember(REDIS_KEYS.online, rider.id)).toBe(1);
      const meta = await harness.ctx.redis.hgetall(REDIS_KEYS.riderMeta(rider.id));
      expect(Number.isFinite(Number(meta.lat))).toBe(true);
      expect(Number.isFinite(Number(meta.lng))).toBe(true);

      // 50m - 400m jitter around `near`.
      const distKm = haversineKm(near, { lat: Number(meta.lat), lng: Number(meta.lng) });
      expect(distKm).toBeGreaterThanOrEqual(0.045);
      expect(distKm).toBeLessThanOrEqual(0.405);
      riderIds.push(rider.id);
    }
    expect(new Set(riderIds).size).toBe(3);

    for (const rest of res.body.restaurants) {
      expect(rest.id).toMatch(/^[0-9a-f]{24}$/);
      const decoded = jwt.verify(rest.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.role).toBe('restaurant');
      const storedRestaurant = await Restaurant.findById(rest.id).lean();
      expect(storedRestaurant).toBeTruthy();
      const owner = await User.findById(decoded.sub).lean();
      expect(owner.restaurantId.toString()).toBe(rest.id);
      expect(storedRestaurant.menu.length).toBeGreaterThan(0);
      const [lng, lat] = storedRestaurant.location.coordinates;
      const distKm = haversineKm(near, { lat, lng });
      expect(distKm).toBeGreaterThanOrEqual(0.045);
      expect(distKm).toBeLessThanOrEqual(0.405);
    }

    for (const customer of res.body.customers) {
      expect(customer.id).toMatch(/^[0-9a-f]{24}$/);
      const decoded = jwt.verify(customer.token, TEST_JWT_SECRET, { algorithms: ['HS256'] });
      expect(decoded.role).toBe('customer');
      expect(decoded.sub).toBe(customer.id);
    }

    // Seeded rider token is immediately usable against protected routes.
    const rider = res.body.riders[0];
    const offers = await harness.agent
      .get(`/api/riders/${rider.id}/offers`)
      .set(bearer(rider.token));
    expect(offers.status).toBe(200);
    expect(offers.body).toEqual({ offers: [] });

    const customer = res.body.customers[0];
    const badOrder = await harness.agent
      .post('/api/orders')
      .set(bearer(customer.token))
      .set('Idempotency-Key', 'eval-seed-probe')
      .send({ restaurant_id: res.body.restaurants[0].id, items: [{ name: 'Coke', qty: 1 }] });
    expect(badOrder.status).toBe(201);
    expect(badOrder.body.status).toBe('PLACED');
    await waitFor(async () => Number(await harness.ctx.redis.zscore(REDIS_KEYS.lastSeen, rider.id)) > 0, {
      label: 'rider heartbeat present',
    });
  });
});
