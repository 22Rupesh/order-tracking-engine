#!/usr/bin/env node
/**
 * Tomato Live load simulator (G2 / CP-10).
 *
 * Drives a RUNNING Tomato Live API over real HTTP:
 *   - seeds riders / restaurants / customers through POST /api/eval/actors
 *   - creates orders at a steady pace with Idempotency-Key headers
 *   - signs and sends payment webhooks
 *   - marks orders READY (restaurant), polls rider offers, accepts them
 *   - advances READY -> PICKED_UP -> DELIVERED as the assigned rider
 *   - sends periodic rider location pings on the hot path
 *   - audits every created order after drain
 *
 * It asserts that no order is double-assigned, no rider exceeds capacity and
 * no unexpected HTTP/network error occurs. The JSON summary is printed to
 * stdout; the process exits with code 1 if any invariant or completion check
 * fails.
 *
 * Prerequisites:
 *   - server running with ENABLE_EVAL_ACTORS=true
 *   - PAYMENT_WEBHOOK_SECRET matching the server (--webhook-secret overrides)
 *
 * Example (as documented in README/PRD):
 *   npm run simulate -- --riders 100 --orders 300 --duration 120
 */
import 'dotenv/config';
import { createHmac, randomBytes } from 'node:crypto';

// Default center used by eval actors; a run without explicit --near-lat/lng
// picks a fresh area at least ~65 km away so stale, still-online actors from
// earlier runs can never intercept this run's offers.
const DEFAULT_CENTER = { lat: 12.9716, lng: 77.5946 };

const DEFAULTS = {
  url: process.env.SIM_URL || process.env.BASE_URL || 'http://127.0.0.1:4000',
  riders: 20,
  restaurants: 10,
  customers: 30,
  capacity: 2,
  orders: 60,
  duration: 30,
  pollIntervalMs: 600,
  locationIntervalMs: 5000,
  pickupDelayMs: 600,
  deliverDelayMs: 900,
  drainTimeoutSeconds: 45,
  nearLat: null,
  nearLng: null,
  verbose: false,
};

const INT_OPTIONS = {
  '--riders': 'riders',
  '--restaurants': 'restaurants',
  '--customers': 'customers',
  '--capacity': 'capacity',
  '--orders': 'orders',
  '--duration': 'duration',
  '--poll-interval-ms': 'pollIntervalMs',
  '--location-interval-ms': 'locationIntervalMs',
  '--pickup-delay-ms': 'pickupDelayMs',
  '--deliver-delay-ms': 'deliverDelayMs',
  '--drain-timeout-seconds': 'drainTimeoutSeconds',
};

const FLOAT_OPTIONS = {
  '--near-lat': 'nearLat',
  '--near-lng': 'nearLng',
};

const STRING_OPTIONS = {
  '--url': 'url',
  '--webhook-secret': 'webhookSecret',
};

const USAGE = `Tomato Live load simulator

Usage:
  npm run simulate -- [options]

Options:
  --url <base-url>                 API base URL (default: $SIM_URL or http://127.0.0.1:4000)
  --riders <n>                     seeded online riders (default: ${DEFAULTS.riders})
  --restaurants <n>                seeded restaurants (default: ${DEFAULTS.restaurants})
  --customers <n>                  seeded customers (default: ${DEFAULTS.customers})
  --capacity <n>                   rider capacity (default: ${DEFAULTS.capacity})
  --orders <n>                     orders to create during the run (default: ${DEFAULTS.orders})
  --duration <seconds>             order-production window (default: ${DEFAULTS.duration})
  --webhook-secret <secret>        payment webhook HMAC secret (default: $PAYMENT_WEBHOOK_SECRET)
  --poll-interval-ms <ms>          rider offer poll interval (default: ${DEFAULTS.pollIntervalMs})
  --location-interval-ms <ms>      rider location ping interval (default: ${DEFAULTS.locationIntervalMs})
  --pickup-delay-ms <ms>           base delay before READY -> PICKED_UP (default: ${DEFAULTS.pickupDelayMs})
  --deliver-delay-ms <ms>          base delay before PICKED_UP -> DELIVERED (default: ${DEFAULTS.deliverDelayMs})
  --drain-timeout-seconds <seconds> max time to wait for in-flight orders (default: ${DEFAULTS.drainTimeoutSeconds})
  --near-lat <lat>                 simulation center latitude (default: fresh area per run)
  --near-lng <lng>                 simulation center longitude (must be paired with --near-lat)
  --verbose                        print per-request failure details to stderr
  --help                           show this help
`;

function fail(message, code = 2) {
  console.error(`[simulator] ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test' };
  const takeValue = (flag, inline, index) => {
    if (inline !== undefined) return { value: inline, nextIndex: index };
    if (index + 1 >= argv.length) fail(`Missing value for ${flag}`);
    return { value: argv[index + 1], nextIndex: index + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === '--help' || flag === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (flag === '--verbose') {
      opts.verbose = true;
    } else if (flag in INT_OPTIONS) {
      const { value, nextIndex } = takeValue(flag, inline, i);
      i = nextIndex;
      if (!/^\d+$/.test(value)) fail(`${flag} must be a non-negative integer, got "${value}"`);
      opts[INT_OPTIONS[flag]] = Number(value);
    } else if (flag in FLOAT_OPTIONS) {
      const { value, nextIndex } = takeValue(flag, inline, i);
      i = nextIndex;
      const num = Number(value);
      if (!Number.isFinite(num)) fail(`${flag} must be a number, got "${value}"`);
      opts[FLOAT_OPTIONS[flag]] = num;
    } else if (flag in STRING_OPTIONS) {
      const { value, nextIndex } = takeValue(flag, inline, i);
      i = nextIndex;
      opts[STRING_OPTIONS[flag]] = value;
    } else {
      fail(`Unknown option: ${raw}\n\n${USAGE}`);
    }
  }
  for (const key of [
    'riders',
    'restaurants',
    'customers',
    'capacity',
    'orders',
    'duration',
    'drainTimeoutSeconds',
  ]) {
    if (!(opts[key] > 0)) fail(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be > 0`);
  }
  if (opts.riders > 500) fail('--riders must be <= 500 (eval actors limit)');
  if (opts.restaurants > 200) fail('--restaurants must be <= 200 (eval actors limit)');
  if (opts.customers > 1000) fail('--customers must be <= 1000 (eval actors limit)');
  if (opts.capacity > 20) fail('--capacity must be <= 20');
  if ((opts.nearLat === null) !== (opts.nearLng === null)) {
    fail('--near-lat and --near-lng must be provided together');
  }
  if (opts.nearLat === null) {
    // Fresh area >= ~65 km from the default eval-actor center, in a random
    // direction, so stale online riders from other runs are outside every
    // dispatch radius and cannot receive (and time out) this run's offers.
    const angle = Math.random() * Math.PI * 2;
    const radiusDeg = 0.6 + Math.random() * 2.4;
    opts.nearLat = roundTo(DEFAULT_CENTER.lat + Math.sin(angle) * radiusDeg, 6);
    opts.nearLng = roundTo(DEFAULT_CENTER.lng + Math.cos(angle) * radiusDeg, 6);
  }
  opts.url = String(opts.url).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(opts.url)) opts.url = `http://${opts.url}`;
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const randBetween = (min, max) => min + Math.random() * (max - min);
const roundTo = (value, digits) => Number(value.toFixed(digits));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Sleeps in small chunks so a stop flag interrupts long intervals promptly. */
async function sleepInterruptible(state, ms) {
  const until = Date.now() + ms;
  while (!state.stop && Date.now() < until) {
    await sleep(Math.min(100, until - Date.now()));
  }
}

function recordError(state, entry) {
  state.errors += 1;
  if (state.errorSamples.length < 25) {
    state.errorSamples.push({ ...entry, at_elapsed_ms: Date.now() - state.startedAt });
  }
  if (state.config.verbose) {
    console.error(`[simulator] ERROR ${JSON.stringify(entry)}`);
  }
}

function recordViolation(state, kind, detail) {
  if (state.violations.length < 25) {
    state.violations.push({ kind, ...detail, at_elapsed_ms: Date.now() - state.startedAt });
  }
  if (state.config.verbose) {
    console.error(`[simulator] VIOLATION ${kind} ${JSON.stringify(detail)}`);
  }
}

/** Raw JSON request; never throws, never counts errors (callers classify statuses). */
async function request(state, method, path, { token, body, rawBody, headers = {}, timeoutMs = 15000 } = {}) {
  const url = `${state.config.url}${path}`;
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    reqHeaders['Content-Type'] = 'application/json';
  }
  try {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, body: parsed, text, networkError: false };
  } catch (err) {
    return {
      status: 0,
      body: null,
      text: '',
      networkError: true,
      message: err?.message || String(err),
    };
  }
}

/** Requests an endpoint and records any status outside `expect` as an error. */
async function expectStatus(state, label, method, path, spec = {}) {
  const { expect = [200], ...rest } = spec;
  const res = await request(state, method, path, rest);
  if (res.networkError) {
    recordError(state, { label, method, path, message: `network: ${res.message}` });
    return null;
  }
  if (!expect.includes(res.status)) {
    recordError(state, {
      label,
      method,
      path,
      status: res.status,
      code: res.body?.error?.code ?? null,
      message: res.body?.error?.message ?? res.text.slice(0, 200),
    });
    return null;
  }
  return res;
}

function signWebhook(rawBody, secret, timestampSeconds) {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

async function seedActors(state) {
  const cfg = state.config;
  const res = await request(state, 'POST', '/api/eval/actors', {
    body: {
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: cfg.nearLat, lng: cfg.nearLng },
      rider_capacity: cfg.capacity,
    },
    timeoutMs: 30000,
  });
  if (res.networkError || res.status !== 201 || !res.body) {
    const detail =
      res.networkError
        ? res.message
        : `HTTP ${res.status} ${res.body?.error?.code ?? ''} ${res.body?.error?.message ?? res.text.slice(0, 200)}`;
    const hint =
      res.status === 404
        ? ' (is the server running with ENABLE_EVAL_ACTORS=true?)'
        : '';
    throw new Error(`Failed to seed eval actors: ${detail}${hint}`);
  }
  return res.body;
}

function buildDropoff(cfg, restaurantIndex) {
  // Dropoffs stay within ~1 km of the simulation center so dispatch radius 2 km
  // finds the seeded riders (and nearby dropoffs exercise batch eligibility).
  const lat = cfg.nearLat + randBetween(-0.006, 0.006);
  const lng = cfg.nearLng + randBetween(-0.006, 0.006);
  return { lat: roundTo(lat, 6), lng: roundTo(lng, 6), text: `Sim dropoff ${restaurantIndex}` };
}

async function createOrderFlow(state, index, actorSets) {
  const cfg = state.config;
  const customer = actorSets.customers[index % actorSets.customers.length];
  const restaurant = actorSets.restaurants[index % actorSets.restaurants.length];
  const qty = 1 + Math.floor(Math.random() * 2);
  const price = 100 + Math.floor(Math.random() * 4) * 50;

  const created = await expectStatus(state, 'order_create', 'POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `sim-${state.runId}-${index}` },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: 'Sim Margherita Pizza', price, qty }],
      dropoff: buildDropoff(cfg, index),
    },
    expect: [201],
  });
  if (!created?.body?.id) return;
  const orderId = created.body.id;
  state.createdOrders += 1;
  state.orderInfo.set(orderId, {
    index,
    customerToken: customer.token,
    acceptedRiderId: null,
  });

  // Signed payment webhook (raw-byte HMAC over the exact JSON string sent).
  const rawBody = JSON.stringify({
    id: `evt_sim_${state.runId}_${index}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: created.body.total },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWebhook(rawBody, cfg.webhookSecret, timestamp);
  const paid = await expectStatus(state, 'payment_webhook', 'POST', '/api/payments/webhook', {
    rawBody,
    headers: { 'X-Signature': signature },
    expect: [200],
  });
  if (!paid?.body?.received) return;
  state.ordersPaid += 1;

  // Brief restaurant prep delay, then ACCEPTED -> READY (enqueues async dispatch).
  await sleep(randBetween(40, 200));
  const ready = await expectStatus(state, 'order_ready', 'POST', `/api/orders/${orderId}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
    expect: [200],
  });
  if (ready?.body?.status === 'READY') state.ordersReady += 1;
}

function currentActive(state, riderId) {
  return state.riderActive.get(riderId) || 0;
}

async function fulfillOrder(state, rider, orderId) {
  await sleep(randBetween(state.config.pickupDelayMs * 0.5, state.config.pickupDelayMs * 1.5));
  const picked = await expectStatus(state, 'order_picked_up', 'POST', `/api/orders/${orderId}/status`, {
    token: rider.token,
    body: { status: 'PICKED_UP' },
    expect: [200],
  });
  if (!picked) return;

  await sleep(randBetween(state.config.deliverDelayMs * 0.5, state.config.deliverDelayMs * 1.5));
  const delivered = await expectStatus(state, 'order_delivered', 'POST', `/api/orders/${orderId}/status`, {
    token: rider.token,
    body: { status: 'DELIVERED' },
    expect: [200],
  });
  if (!delivered) return;

  state.ordersDelivered += 1;
  state.deliveredOrders.add(orderId);
  const remaining = Math.max(0, currentActive(state, rider.id) - 1);
  state.riderActive.set(rider.id, remaining);
}

async function attemptAccept(state, rider, offer, attempted) {
  const orderId = String(offer.order_id);
  const offerId = String(offer.offer_id);
  const res = await request(
    state,
    'POST',
    `/api/riders/${rider.id}/offers/${offerId}/accept`,
    { token: rider.token }
  );
  if (res.networkError) {
    recordError(state, { label: 'offer_accept', offer_id: offerId, message: `network: ${res.message}` });
    return;
  }
  // 409/410 are legitimate race outcomes (capacity, already taken, cancelled,
  // expired) and are not errors. Capacity conflicts are retried with backoff;
  // other terminal outcomes stop retrying this offer.
  if (res.status === 409 || res.status === 410) {
    state.acceptConflicts += 1;
    const code = res.body?.error?.code || `HTTP_${res.status}`;
    state.conflictCodes[code] = (state.conflictCodes[code] || 0) + 1;
    if (code !== 'RIDER_AT_CAPACITY') {
      attempted.set(offerId, { at: Infinity, tries: 99 });
    }
    return;
  }
  if (res.status !== 200 || !res.body) {
    recordError(state, {
      label: 'offer_accept',
      offer_id: offer.offer_id,
      order_id: orderId,
      status: res.status,
      code: res.body?.error?.code ?? null,
      message: res.body?.error?.message ?? res.text.slice(0, 200),
    });
    return;
  }

  const body = res.body;
  state.offersAccepted += 1;
  if (body.batched === true) state.batchedAccepts += 1;

  if (String(body.order_id) !== orderId || body.status !== 'ACCEPTED') {
    recordError(state, {
      label: 'offer_accept_contract',
      offer_id: offer.offer_id,
      order_id: orderId,
      message: `unexpected accept body: ${JSON.stringify(body).slice(0, 200)}`,
    });
  }

  const info = state.orderInfo.get(orderId);
  const previousRider = state.orderAssignments.get(orderId);
  if (previousRider !== undefined) {
    // Two successful accepts for one order: the core double-assignment bug.
    state.doubleAssignments += 1;
    recordViolation(state, 'double_assignment', {
      order_id: orderId,
      first_rider_id: previousRider,
      second_rider_id: rider.id,
      offer_id: offer.offer_id,
    });
  } else {
    state.orderAssignments.set(orderId, rider.id);
    state.acceptedOrders.add(orderId);
  }
  if (info) info.acceptedRiderId = info.acceptedRiderId || rider.id;

  // Capacity invariant: both our own bookkeeping and the server-reported
  // active count must stay within the rider's capacity.
  const localActive = currentActive(state, rider.id) + 1;
  state.riderActive.set(rider.id, localActive);
  const reportedActive = Number(body.rider_active_count);
  if (localActive > rider.capacity || (Number.isFinite(reportedActive) && reportedActive > rider.capacity)) {
    state.capacityBreaches += 1;
    recordViolation(state, 'capacity_breach', {
      rider_id: rider.id,
      capacity: rider.capacity,
      local_active: localActive,
      reported_active: reportedActive,
      order_id: orderId,
    });
  }

  // Fulfil READY -> PICKED_UP -> DELIVERED asynchronously (tracked for drain).
  const task = fulfillOrder(state, rider, orderId)
    .catch((err) => {
      recordError(state, { label: 'fulfillment', order_id: orderId, message: err?.message || String(err) });
    })
    .finally(() => {
      state.fulfillments.delete(task);
    });
  state.fulfillments.add(task);
}

async function riderOfferLoop(state, rider) {
  const attempted = new Map(); // offer_id -> { at, tries }
  const cfg = state.config;
  while (!state.stop) {
    const started = Date.now();
    const res = await request(state, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    if (state.stop) break;
    if (res.networkError) {
      recordError(state, { label: 'offers_list', rider_id: rider.id, message: `network: ${res.message}` });
    } else if (res.status !== 200 || !Array.isArray(res.body?.offers)) {
      recordError(state, {
        label: 'offers_list',
        rider_id: rider.id,
        status: res.status,
        code: res.body?.error?.code ?? null,
        message: res.body?.error?.message ?? res.text.slice(0, 200),
      });
    } else {
      state.offerPolls += 1;
      state.offersSeen += res.body.offers.length;
      const liveIds = new Set(res.body.offers.map((o) => String(o.offer_id)));
      for (const id of attempted.keys()) {
        if (!liveIds.has(id)) attempted.delete(id);
      }
      // Only act on orders created by this simulation run. Leftover READY
      // orders from earlier runs may be offered to seeded riders; ignoring
      // them keeps the run isolated from stale database state.
      const ownOffers = res.body.offers.filter((o) => state.orderInfo.has(String(o.order_id)));
      state.offersIgnored += res.body.offers.length - ownOffers.length;
      const now = Date.now();
      const due = ownOffers.filter((offer) => {
        const id = String(offer.offer_id);
        const rec = attempted.get(id);
        const tries = rec?.tries ?? 0;
        // Terminal outcomes are parked at Infinity; capacity conflicts back off
        // 600ms -> 1.2s -> 2s so a full rider never storms the accept endpoint.
        const cooldown = tries === 0 ? 0 : Math.min(2000, 600 * 2 ** (tries - 1));
        if (rec && now - rec.at < cooldown) return false;
        attempted.set(id, { at: now, tries: tries + 1 });
        return true;
      });
      if (due.length > 0) {
        await Promise.all(due.map((offer) => attemptAccept(state, rider, offer, attempted)));
      }
    }
    const elapsed = Date.now() - started;
    await sleepInterruptible(state, Math.max(50, cfg.pollIntervalMs + randBetween(0, 150) - elapsed));
  }
}

async function riderLocationLoop(state, rider) {
  const cfg = state.config;
  const homeLat = cfg.nearLat + randBetween(-0.004, 0.004);
  const homeLng = cfg.nearLng + randBetween(-0.004, 0.004);
  let lat = homeLat;
  let lng = homeLng;
  let heading = Math.floor(randBetween(0, 360));
  while (!state.stop) {
    lat = roundTo(clamp(lat + randBetween(-0.0007, 0.0007), cfg.nearLat - 0.006, cfg.nearLat + 0.006), 6);
    lng = roundTo(clamp(lng + randBetween(-0.0007, 0.0007), cfg.nearLng - 0.006, cfg.nearLng + 0.006), 6);
    heading = (heading + Math.floor(randBetween(5, 35))) % 360;
    const res = await expectStatus(state, 'location_ping', 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: {
        lat,
        lng,
        heading,
        speed_kmh: Math.round(randBetween(8, 28)),
      },
      expect: [200],
    });
    if (res?.body?.ok === true) state.locationPings += 1;
    await sleepInterruptible(state, cfg.locationIntervalMs + randBetween(0, 400));
  }
}

async function auditOrders(state) {
  const entries = [...state.orderInfo.entries()];
  let cursor = 0;
  const workerCount = Math.min(10, entries.length);
  const workers = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (cursor < entries.length) {
          const entry = entries[cursor];
          cursor += 1;
          const [orderId, info] = entry;
          const res = await expectStatus(state, 'order_audit', 'GET', `/api/orders/${orderId}`, {
            token: info.customerToken,
            expect: [200],
          });
          if (!res?.body) continue;
          if (res.body.status === 'DELIVERED') state.auditDelivered += 1;
          else state.auditUnfinished += 1;

          const acceptedRider = state.orderAssignments.get(orderId) || null;
          const finalRider = res.body.assigned_rider_id ? String(res.body.assigned_rider_id) : null;
          if (acceptedRider && finalRider !== acceptedRider) {
            state.assignmentMismatches += 1;
            recordViolation(state, 'assignment_mismatch', {
              order_id: orderId,
              accepted_rider_id: acceptedRider,
              final_assigned_rider_id: finalRider,
            });
          } else if (!acceptedRider && finalRider) {
            state.assignmentMismatches += 1;
            recordViolation(state, 'unexpected_assignment', {
              order_id: orderId,
              final_assigned_rider_id: finalRider,
            });
          }
        }
      })()
    );
  }
  await Promise.allSettled(workers);
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const state = {
    config: cfg,
    runId: `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`,
    startedAt: Date.now(),
    stop: false,
    errors: 0,
    errorSamples: [],
    violations: [],
    doubleAssignments: 0,
    capacityBreaches: 0,
    assignmentMismatches: 0,
    createdOrders: 0,
    ordersPaid: 0,
    ordersReady: 0,
    offersAccepted: 0,
    batchedAccepts: 0,
    acceptConflicts: 0,
    conflictCodes: {},
    offerPolls: 0,
    offersSeen: 0,
    offersIgnored: 0,
    locationPings: 0,
    ordersDelivered: 0,
    auditDelivered: 0,
    auditUnfinished: 0,
    deliveredOrders: new Set(),
    acceptedOrders: new Set(),
    orderAssignments: new Map(),
    orderInfo: new Map(),
    riderActive: new Map(),
    fulfillments: new Set(),
  };

  // 1. Connectivity + seed.
  const health = await request(state, 'GET', '/healthz');
  if (health.networkError || health.status !== 200) {
    throw new Error(
      `API is not reachable at ${cfg.url}: ${health.networkError ? health.message : `HTTP ${health.status}`}`
    );
  }
  let actors;
  try {
    actors = await seedActors(state);
  } catch (err) {
    fail(err.message, 1);
  }
  const riders = (actors.riders || []).map((r) => ({
    id: r.id,
    token: r.token,
    capacity: Number(r.capacity ?? cfg.capacity),
  }));
  const restaurants = actors.restaurants || [];
  const customers = actors.customers || [];
  if (riders.length === 0 || restaurants.length === 0 || customers.length === 0) {
    fail('Eval actors response did not include riders, restaurants and customers', 1);
  }

  // 2. Start rider loops (offer polling + location pings) right away.
  const riderTasks = [];
  for (const rider of riders) {
    riderTasks.push(riderOfferLoop(state, rider).catch((err) => {
      recordError(state, { label: 'rider_offer_loop', rider_id: rider.id, message: err?.message || String(err) });
    }));
    riderTasks.push(riderLocationLoop(state, rider).catch((err) => {
      recordError(state, { label: 'rider_location_loop', rider_id: rider.id, message: err?.message || String(err) });
    }));
  }

  const progressTimer = setInterval(() => {
    const elapsed = ((Date.now() - state.startedAt) / 1000).toFixed(1);
    console.error(
      `[simulator] t=${elapsed}s created=${state.createdOrders}/${cfg.orders} paid=${state.ordersPaid} ready=${state.ordersReady} accepted=${state.offersAccepted} delivered=${state.ordersDelivered} errors=${state.errors} double_assignments=${state.doubleAssignments} capacity_breaches=${state.capacityBreaches}`
    );
  }, 15000);
  progressTimer.unref?.();

  // 3. Produce orders at a steady pace across the configured duration.
  const produceStart = Date.now();
  const produceEnd = produceStart + cfg.duration * 1000;
  const flows = new Set();
  for (let i = 0; i < cfg.orders; i += 1) {
    const target = produceStart + Math.floor((i / cfg.orders) * cfg.duration * 1000);
    const wait = target - Date.now();
    if (wait > 0) await sleep(wait);
    const task = createOrderFlow(state, i, { restaurants, customers })
      .catch((err) => {
        recordError(state, { label: 'order_flow', index: i, message: err?.message || String(err) });
      })
      .finally(() => flows.delete(task));
    flows.add(task);
  }
  await Promise.allSettled([...flows]);

  // 4. Drain: keep riders polling until every created order is delivered (or timeout).
  const drainDeadline = produceEnd + cfg.drainTimeoutSeconds * 1000;
  while (Date.now() < drainDeadline) {
    if (
      state.createdOrders >= cfg.orders &&
      state.deliveredOrders.size >= state.createdOrders &&
      state.fulfillments.size === 0
    ) {
      break;
    }
    await sleep(200);
  }
  state.stop = true;
  await Promise.allSettled(riderTasks);
  if (state.fulfillments.size > 0) {
    await Promise.race([Promise.allSettled([...state.fulfillments]), sleep(5000)]);
  }
  clearInterval(progressTimer);

  // 5. Black-box audit of final order state.
  await auditOrders(state);

  const unfinished = Math.max(0, state.createdOrders - state.deliveredOrders.size);
  const ok =
    state.errors === 0 &&
    state.doubleAssignments === 0 &&
    state.capacityBreaches === 0 &&
    state.assignmentMismatches === 0 &&
    state.createdOrders === cfg.orders &&
    state.deliveredOrders.size === cfg.orders;

  const summary = {
    ok,
    scenario: {
      url: cfg.url,
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      rider_capacity: cfg.capacity,
      orders: cfg.orders,
      duration_seconds: cfg.duration,
      near: { lat: cfg.nearLat, lng: cfg.nearLng },
      webhook_secret_source: process.env.PAYMENT_WEBHOOK_SECRET ? 'env' : 'default',
    },
    elapsed_seconds: roundTo((Date.now() - state.startedAt) / 1000, 2),
    orders_created: state.createdOrders,
    orders_paid: state.ordersPaid,
    orders_ready: state.ordersReady,
    offers_polled: state.offerPolls,
    offers_seen: state.offersSeen,
    offers_ignored_foreign: state.offersIgnored,
    offers_accepted: state.offersAccepted,
    batched_accepts: state.batchedAccepts,
    accept_conflicts: state.acceptConflicts,
    accept_conflicts_by_code: state.conflictCodes,
    location_pings: state.locationPings,
    orders_delivered: state.deliveredOrders.size,
    orders_unfinished: unfinished,
    audit: {
      checked: state.orderInfo.size,
      delivered: state.auditDelivered,
      unfinished: state.auditUnfinished,
    },
    double_assignments: state.doubleAssignments,
    capacity_breaches: state.capacityBreaches,
    assignment_mismatches: state.assignmentMismatches,
    errors: state.errors,
    violations: state.violations,
    error_samples: state.errorSamples,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  console.error(`[simulator] fatal: ${err?.stack || err}`);
  process.exit(1);
});
