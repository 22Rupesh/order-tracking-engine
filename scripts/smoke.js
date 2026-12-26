#!/usr/bin/env node
/**
 * Live end-to-end smoke test for a RUNNING Tomato Live server.
 *
 * It drives the public HTTP API only (no direct MongoDB/Redis access):
 * register -> eval kitchen -> order -> grounded support -> server-signed demo
 * payment -> READY -> rider offer/accept -> SSE snapshot -> location pings ->
 * PICKED_UP -> DELIVERED -> support -> idempotent payment replay.
 *
 * Prerequisites:
 *   - Server running with ENABLE_EVAL_ACTORS=true (website demo gate).
 *   - The server's PAYMENT_WEBHOOK_SECRET must match its .env (the smoke script
 *     never needs the secret itself; payment goes through /api/web/demo/pay/:id).
 *
 * Usage:
 *   npm run smoke
 *   npm run smoke -- --url http://127.0.0.1:4000
 *   SMOKE_URL=https://your-service.onrender.com npm run smoke
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const USAGE = `Tomato Live live smoke test

Usage:
  npm run smoke [-- --url <base_url>]

Options:
  --url <base_url>   Server base URL (default: SMOKE_URL / BASE_URL or http://127.0.0.1:4000)
  --help, -h         Show this help

Requires a running server with ENABLE_EVAL_ACTORS=true and local Redis/Mongo
reachable by that server. Each run seeds its actors in a fresh random area
(>= ~65 km from the eval default center) so stale online riders from earlier
runs cannot intercept offers. Exits 0 only when every check passes.`;

function parseArgs(argv) {
  const out = { url: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--url') {
      out.url = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--url=')) {
      out.url = arg.slice('--url='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
const BASE = (
  args.url ||
  process.env.SMOKE_URL ||
  process.env.BASE_URL ||
  'http://127.0.0.1:4000'
).replace(/\/+$/, '');

let passed = 0;
let failed = 0;

function check(label, condition, extra = '') {
  const ok = Boolean(condition);
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? ` :: ${extra}` : ''}`);
  return ok;
}

async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

/** Reads SSE frames until the initial snapshot arrives, then closes the stream. */
async function checkSseSnapshot(orderId, token, riderId) {
  const res = await fetch(
    `${BASE}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`,
    { headers: { Accept: 'text/event-stream' } }
  );
  check(
    'SSE 200 text/event-stream',
    res.status === 200 && String(res.headers.get('content-type')).includes('text/event-stream'),
    `status=${res.status}`
  );
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !buf.includes('event: snapshot')) {
      const chunk = await Promise.race([
        reader.read(),
        sleep(1000).then(() => ({ timeout: true })),
      ]);
      if (chunk.timeout || chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
    }
    check(
      'SSE snapshot frame received with READY/assigned view',
      /event: snapshot/.test(buf) &&
        /"status":"READY"/.test(buf) &&
        new RegExp(riderId).test(buf),
      buf.slice(0, 120).replace(/\n/g, ' | ')
    );
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function main() {
  const startedAt = Date.now();
  console.log(`Tomato Live smoke test -> ${BASE}`);

  // 1. Register a fresh customer.
  const email = `smoke-${Date.now()}-${randomUUID().slice(0, 6)}@tomato.test`;
  const reg = await call('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'secret123', role: 'customer', name: 'Smoke Foodie' },
  });
  check(
    'register 201 customer + token',
    reg.status === 201 && Boolean(reg.data?.token),
    `status=${reg.status}`
  );
  if (!reg.data?.token) throw new Error('Cannot continue without a customer token');
  const customerToken = reg.data.token;

  // 2. Seed the demo kitchen at a fresh area far from the eval default center,
  //    so stale online riders from earlier runs cannot intercept this order's offer.
  const DEFAULT_CENTER = { lat: 12.9716, lng: 77.5946 };
  const angle = Math.random() * Math.PI * 2;
  const radiusDeg = 0.6 + Math.random() * 2.4;
  const near = {
    lat: Number((DEFAULT_CENTER.lat + Math.sin(angle) * radiusDeg).toFixed(6)),
    lng: Number((DEFAULT_CENTER.lng + Math.cos(angle) * radiusDeg).toFixed(6)),
  };
  const actors = await call('/api/eval/actors', {
    method: 'POST',
    body: { riders: 4, restaurants: 1, customers: 0, near, rider_capacity: 4 },
  });
  check(
    'eval actors 201 (1 restaurant + 4 riders, all with tokens)',
    actors.status === 201 &&
      actors.data?.restaurants?.length === 1 &&
      actors.data?.riders?.length === 4 &&
      actors.data.restaurants.every((r) => r.id && r.token) &&
      actors.data.riders.every((r) => r.id && r.token),
    `status=${actors.status}`
  );
  if (actors.status !== 201) throw new Error('Cannot continue without eval actors');
  const restaurant = actors.data.restaurants[0];
  const riders = actors.data.riders;

  // 3. Place an order using the default menu.
  const items = [
    { name: 'Margherita Pizza', price: 299, qty: 1 },
    { name: 'Garlic Bread', price: 149, qty: 2 },
    { name: 'Coke', price: 60, qty: 1 },
  ];
  const dropoff = {
    lat: near.lat + 0.013,
    lng: near.lng + 0.009,
    text: '221B Tomato Lane, Indiranagar',
  };
  const created = await call('/api/orders', {
    method: 'POST',
    token: customerToken,
    headers: { 'Idempotency-Key': randomUUID() },
    body: {
      restaurant_id: restaurant.id,
      items,
      dropoff,
      delivery_address: dropoff,
    },
  });
  check(
    'order created 201 PLACED/PENDING with server totals',
    created.status === 201 &&
      created.data?.status === 'PLACED' &&
      created.data?.payment_status === 'PENDING' &&
      created.data?.subtotal === 299 + 149 * 2 + 60,
    `status=${created.status} subtotal=${created.data?.subtotal} total=${created.data?.total}`
  );
  if (created.status !== 201) throw new Error('Cannot continue without an order');
  const orderId = created.data.id;
  check(
    'order total = subtotal * surge + delivery fee',
    Math.abs(created.data.total - (created.data.subtotal * created.data.surge_multiplier + 2.99)) <
      0.001,
    `total=${created.data.total} surge=${created.data.surge_multiplier}`
  );

  // 4. Grounded support before payment -> PAYMENT_PENDING.
  const supportPending = await call('/api/support/ask', {
    method: 'POST',
    token: customerToken,
    body: { order_id: orderId, question: 'Where is my order?' },
  });
  check(
    'support while PLACED => PAYMENT_PENDING, grounded, exactly 7 keys',
    supportPending.status === 200 &&
      supportPending.data?.delay_reason === 'PAYMENT_PENDING' &&
      supportPending.data?.grounded === true &&
      Object.keys(supportPending.data || {}).length === 7,
    `status=${supportPending.status} reason=${supportPending.data?.delay_reason}`
  );

  // 5. Demo payment goes through the real signed-webhook pipeline server-side.
  const paid = await call(`/api/web/demo/pay/${orderId}`, {
    method: 'POST',
    token: customerToken,
  });
  check(
    'demo pay 200 => ACCEPTED + PAID + demo:true',
    paid.status === 200 &&
      paid.data?.received === true &&
      paid.data?.duplicate === false &&
      paid.data?.demo === true &&
      paid.data?.status === 'ACCEPTED' &&
      paid.data?.payment_status === 'PAID' &&
      paid.data?.event_id === `evt_demo_${orderId}`,
    `status=${paid.status} body=${JSON.stringify(paid.data)}`
  );
  const paidAgain = await call(`/api/web/demo/pay/${orderId}`, {
    method: 'POST',
    token: customerToken,
  });
  check(
    'demo pay repeat => duplicate:true, still ACCEPTED',
    paidAgain.status === 200 &&
      paidAgain.data?.duplicate === true &&
      paidAgain.data?.status === 'ACCEPTED' &&
      paidAgain.data?.payment_status === 'PAID',
    `status=${paidAgain.status} body=${JSON.stringify(paidAgain.data)}`
  );

  const supportAccepted = await call('/api/support/ask', {
    method: 'POST',
    token: customerToken,
    body: { order_id: orderId, question: 'Why is my order taking so long?' },
  });
  check(
    'support while ACCEPTED => RESTAURANT_PREP_DELAY',
    supportAccepted.status === 200 &&
      supportAccepted.data?.delay_reason === 'RESTAURANT_PREP_DELAY' &&
      supportAccepted.data?.status === 'ACCEPTED',
    `reason=${supportAccepted.data?.delay_reason}`
  );

  // 6. Restaurant READY -> BullMQ dispatch -> offer to nearest rider.
  const ready = await call(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' },
  });
  check(
    'restaurant READY 200',
    ready.status === 200 && ready.data?.status === 'READY',
    `status=${ready.status} body=${JSON.stringify(ready.data?.error || ready.data?.status)}`
  );

  let offer = null;
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline && !offer) {
    for (const rider of riders) {
      const list = await call(`/api/riders/${rider.id}/offers`, { token: rider.token });
      const found = (list.data?.offers || []).find((o) => o.order_id === orderId);
      if (found) {
        offer = { ...found, rider };
        break;
      }
    }
    if (!offer) await sleep(250);
  }
  check(
    'offer appeared for a rider',
    Boolean(offer),
    offer ? `rider=${offer.rider.id.slice(-4)} offer=${offer.offer_id.slice(-4)}` : 'none'
  );

  let accepted = null;
  if (offer) {
    const acc = await call(
      `/api/riders/${offer.rider.id}/offers/${offer.offer_id}/accept`,
      { method: 'POST', token: offer.rider.token }
    );
    check(
      'rider accept 200 ACCEPTED with active count 1',
      acc.status === 200 &&
        acc.data?.status === 'ACCEPTED' &&
        acc.data?.order_id === orderId &&
        acc.data?.rider_active_count === 1,
      `status=${acc.status} body=${JSON.stringify(acc.data)}`
    );
    if (acc.status === 200) accepted = offer.rider;
  }

  // 7. SSE snapshot while READY + assigned.
  if (accepted) {
    await checkSseSnapshot(orderId, customerToken, accepted.id);
  }

  // 8. Rider location pings + PICKED_UP + DELIVERED.
  if (accepted) {
    const start = { lat: near.lat + 0.0005, lng: near.lng + 0.0004 };
    const points = [0.15, 0.3, 0.6, 0.9, 1];
    let pingOk = true;
    for (const t of points) {
      const lat = Number((start.lat + (dropoff.lat - start.lat) * t).toFixed(6));
      const lng = Number((start.lng + (dropoff.lng - start.lng) * t).toFixed(6));
      const ping = await call(`/api/riders/${accepted.id}/location`, {
        method: 'POST',
        token: accepted.token,
        body: { lat, lng, heading: 45, speed_kmh: 22 },
      });
      if (ping.status !== 200 || ping.data?.ok !== true) pingOk = false;
      if (t === 0.3) {
        const picked = await call(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: accepted.token,
          body: { status: 'PICKED_UP' },
        });
        check(
          'rider PICKED_UP 200',
          picked.status === 200 && picked.data?.status === 'PICKED_UP',
          `status=${picked.status}`
        );
      }
      await sleep(120);
    }
    check('all 5 location pings 200 {ok:true}', pingOk);

    const viewPicked = await call(`/api/orders/${orderId}`, { token: customerToken });
    check(
      'order view exposes live rider_location + eta + batch_group_id',
      viewPicked.status === 200 &&
        viewPicked.data?.status === 'PICKED_UP' &&
        Boolean(viewPicked.data?.rider_location) &&
        typeof viewPicked.data.rider_location.lat === 'number' &&
        typeof viewPicked.data?.eta_seconds === 'number' &&
        'batch_group_id' in (viewPicked.data || {}),
      `loc=${JSON.stringify(viewPicked.data?.rider_location)} eta=${viewPicked.data?.eta_seconds}`
    );

    const delivered = await call(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: accepted.token,
      body: { status: 'DELIVERED' },
    });
    check(
      'rider DELIVERED 200 eta 0',
      delivered.status === 200 &&
        delivered.data?.status === 'DELIVERED' &&
        delivered.data?.eta_seconds === 0,
      `status=${delivered.status} eta=${delivered.data?.eta_seconds}`
    );

    const finalView = await call(`/api/orders/${orderId}`, { token: customerToken });
    const types = (finalView.data?.events || []).map((e) => e.type);
    check(
      'final view DELIVERED/PAID with full audit trail',
      finalView.status === 200 &&
        finalView.data?.status === 'DELIVERED' &&
        finalView.data?.payment_status === 'PAID' &&
        ['ORDER_PLACED', 'PAYMENT_RECEIVED', 'STATUS_CHANGED', 'OFFER_CREATED', 'OFFER_ACCEPTED'].every(
          (t) => types.includes(t)
        ),
      `events=${types.join(',')}`
    );

    const supportDelivered = await call('/api/support/ask', {
      method: 'POST',
      token: customerToken,
      body: { order_id: orderId, question: 'When will my food arrive?' },
    });
    check(
      'support after DELIVERED => ON_TIME, grounded',
      supportDelivered.status === 200 &&
        supportDelivered.data?.status === 'DELIVERED' &&
        supportDelivered.data?.grounded === true &&
        supportDelivered.data?.delay_reason === 'ON_TIME',
      `reason=${supportDelivered.data?.delay_reason} eta=${supportDelivered.data?.eta_seconds}`
    );

    const payDelivered = await call(`/api/web/demo/pay/${orderId}`, {
      method: 'POST',
      token: customerToken,
    });
    check(
      'demo pay on already-PAID delivered order => idempotent duplicate (200)',
      payDelivered.status === 200 &&
        payDelivered.data?.duplicate === true &&
        payDelivered.data?.status === 'DELIVERED',
      `status=${payDelivered.status} body=${JSON.stringify(payDelivered.data)}`
    );
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(
    `\n${failed === 0 ? 'SMOKE_RESULT=ALL_PASS' : `SMOKE_RESULT=${failed}_FAILED`} ` +
      `(${passed} passed, ${failed} failed, ${elapsed}s, order=${orderId})`
  );
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`\nSMOKE_RESULT=ERROR: ${err?.message || err}`);
  process.exitCode = 1;
});
