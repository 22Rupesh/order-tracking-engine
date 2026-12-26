import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import IORedis from 'ioredis';
import request from 'supertest';
import { createRuntime, closeRuntime } from '../../src/runtime.js';
import { buildApp } from '../../src/app.js';

// Mongoose models bind to the default connection, so test apps that share a
// process share that connection. `activeDbName` tracks which app owns it.
let activeDbName = null;

const HOT_KEY_PATTERNS = [
  'riders:*',
  'rider:meta:*',
  'rider:active:*',
  'surge:zone:*',
  'lock:dispatch:*',
  'sse:loc:throttle:*',
];

/**
 * Removes cross-test hot-path state from the shared Redis instance. Called
 * before a new app boots (tests run sequentially in a single fork).
 */
async function resetRedisHotState(redisUrl) {
  const client = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  try {
    for (const pattern of HOT_KEY_PATTERNS) {
      let cursor = '0';
      do {
        const [next, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        if (keys.length > 0) {
          await client.del(...keys);
        }
      } while (cursor !== '0');
    }
  } finally {
    try {
      await client.quit();
    } catch {
      client.disconnect();
    }
  }
}

export const TEST_JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long';
export const TEST_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls `fn` until it returns truthy or the timeout elapses.
 */
export async function waitFor(fn, { timeout = 8000, interval = 40, label = 'condition' } = {}) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  const detail = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeout}ms waiting for ${label}${detail}`);
}

function uniqueDbUri(dbName) {
  const base =
    process.env.TEST_MONGODB_URI ||
    process.env.MONGODB_URI ||
    'mongodb://localhost:27017/tomato_live?replicaSet=rs0';
  const url = new URL(base);
  url.pathname = `/${dbName}`;
  // Keep replicaSet / auth / other query options from the base URI.
  if (!url.searchParams.has('replicaSet') && !url.searchParams.has('directConnection')) {
    url.searchParams.set('replicaSet', 'rs0');
  }
  return url.toString();
}

/**
 * Boots an isolated runtime per test file:
 *  - unique MongoDB database (dropped on close)
 *  - unique BullMQ queue prefix (workers + delayed jobs isolated)
 *  - high default rate limits (bonus tests override them)
 *  - maintenance schedulers pushed far into the future so tests drive the
 *    flusher/sweeper/surge functions deterministically
 */
export async function startTestApp({ name = 'test', config = {}, startWorkers = true } = {}) {
  const suffix = randomBytes(4).toString('hex');
  const safeName = String(name).replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 24);
  const dbName = `tomato_test_${safeName}_${suffix}`;
  const queuePrefix = `t-${safeName}-${suffix}`.slice(0, 50);
  const redisUrl =
    process.env.TEST_REDIS_URL || process.env.REDIS_URL || 'redis://127.0.0.1:6379';

  // Point the default Mongoose connection at this app's own database even if a
  // previous test app in the same process is still open.
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await resetRedisHotState(redisUrl);

  const ctx = await createRuntime({
    startWorkers,
    config: {
      nodeEnv: 'test',
      jwtSecret: TEST_JWT_SECRET,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      enableEvalActors: true,
      rateLimitEnabled: true,
      rateLimitAuthPerMin: 100000,
      rateLimitOrdersPerMin: 100000,
      rateLimitSupportPerMin: 100000,
      rateLimitLocationPerMin: 100000,
      locFlushIntervalMs: 3_600_000,
      offlineSweepIntervalMs: 3_600_000,
      surgeCalcIntervalMs: 3_600_000,
      llmApiKey: '',
      queuePrefix,
      mongoUri: uniqueDbUri(dbName),
      redisUrl,
      ...config,
    },
  });
  activeDbName = dbName;

  const app = buildApp(ctx);
  const agent = request(app);
  const httpServers = [];

  async function startHttp() {
    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    httpServers.push(server);
    const { port } = server.address();
    return {
      server,
      url: `http://127.0.0.1:${port}`,
      close: () =>
        new Promise((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    };
  }

  async function close() {
    for (const server of httpServers.splice(0)) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    // Only drop/disconnect when this app still owns the shared Mongoose
    // connection (a later test app may have taken it over).
    if (activeDbName === dbName) {
      try {
        if (mongoose.connection.readyState === 1) {
          await mongoose.connection.dropDatabase();
        }
      } catch {
        /* ignore cleanup errors */
      }
      try {
        await closeRuntime(ctx);
      } catch {
        /* ignore cleanup errors */
      }
      activeDbName = null;
    } else {
      // Close only this app's own Redis/BullMQ resources without touching the
      // shared Mongoose connection now owned by a later test app.
      try {
        await closeRuntime(ctx, { disconnectDb: false });
      } catch {
        /* ignore cleanup errors */
      }
    }
  }

  return { ctx, app, agent, close, startHttp, config: ctx.config };
}

export function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

/**
 * Registers a user through the public API and returns { user, token, status }.
 */
export async function registerUser(agent, { email, password = 'secret123', role = 'customer', name, capacity } = {}) {
  const body = {
    email: email || `${role}-${randomUUID().slice(0, 10)}@example.test`,
    password,
    role,
    ...(name ? { name } : {}),
    ...(capacity !== undefined ? { capacity } : {}),
  };
  const res = await agent.post('/api/auth/register').send(body);
  if (res.status !== 201) {
    throw new Error(`registerUser failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return { ...res.body, password, email: body.email, status: res.status };
}

export async function seedActors(agent, body = {}) {
  const res = await agent.post('/api/eval/actors').send({
    riders: 1,
    restaurants: 1,
    customers: 1,
    ...body,
  });
  if (res.status !== 201) {
    throw new Error(`seedActors failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

export function signWebhook(
  rawBody,
  { secret = TEST_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000) } = {}
) {
  const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const sig = createHmac('sha256', secret).update(`${timestamp}.${text}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export function webhookPayload(orderId, amount, eventId = `evt_${randomUUID()}`) {
  return {
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: String(orderId), amount: Number(amount) },
  };
}

/**
 * Sends a signed payment webhook. `rawBody` may be a string to test raw-byte signing.
 */
export function sendSignedWebhook(
  agent,
  payload,
  { secret = TEST_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000), rawBody, signature } = {}
) {
  const text = rawBody ?? JSON.stringify(payload);
  const header = signature ?? signWebhook(text, { secret, timestamp });
  return agent
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', header)
    .send(text);
}

export const DEFAULT_ITEMS = [{ name: 'Margherita Pizza', price: 300, qty: 2 }];

/**
 * Creates an order through the API. Returns the supertest response.
 */
export function createOrderRequest(
  agent,
  { token, restaurantId, items = DEFAULT_ITEMS, dropoff, deliveryAddress, idempotencyKey, extra = {} } = {}
) {
  const key = idempotencyKey || `idem_${randomUUID()}`;
  const body = {
    restaurant_id: String(restaurantId),
    items,
    ...(dropoff ? { dropoff } : {}),
    ...(deliveryAddress ? { delivery_address: deliveryAddress } : {}),
    ...extra,
  };
  return agent
    .post('/api/orders')
    .set(bearer(token))
    .set('Idempotency-Key', key)
    .send(body);
}

/**
 * Creates an order and pays it via a signed webhook. Returns { order, key, eventId }.
 */
export async function createPaidOrder(
  agent,
  { token, restaurantId, items = DEFAULT_ITEMS, dropoff, deliveryAddress, idempotencyKey, secret } = {}
) {
  const key = idempotencyKey || `idem_${randomUUID()}`;
  const created = await createOrderRequest(agent, {
    token,
    restaurantId,
    items,
    dropoff,
    deliveryAddress,
    idempotencyKey: key,
  });
  if (created.status !== 201) {
    throw new Error(`createPaidOrder create failed (${created.status}): ${JSON.stringify(created.body)}`);
  }
  const eventId = `evt_${randomUUID()}`;
  const paid = await sendSignedWebhook(agent, webhookPayload(created.body.id, created.body.total, eventId), { secret });
  if (paid.status !== 200) {
    throw new Error(`createPaidOrder webhook failed (${paid.status}): ${JSON.stringify(paid.body)}`);
  }
  return { order: created.body, key, eventId, paid: paid.body };
}

/**
 * Fetches PENDING offers for a rider via the API.
 */
export async function listOffers(agent, riderId, token) {
  const res = await agent.get(`/api/riders/${riderId}/offers`).set(bearer(token));
  if (res.status !== 200) {
    throw new Error(`listOffers failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return res.body.offers;
}

export function acceptOfferRequest(agent, riderId, offerId, token) {
  return agent.post(`/api/riders/${riderId}/offers/${offerId}/accept`).set(bearer(token));
}

export { mongoose, request };
