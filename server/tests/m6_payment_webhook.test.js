import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startTestApp,
  seedActors,
  registerUser,
  bearer,
  createOrderRequest,
  sendSignedWebhook,
  signWebhook,
  webhookPayload,
  waitFor,
} from './helpers/app.js';
import { Order, OrderEvent, ProcessedWebhookEvent } from '../src/models/index.js';

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
  expect(Object.keys(res.body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
}

describe('M6 — signed payment webhook (raw bytes, HMAC, idempotency, amount check)', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let restaurant;
  let customer;
  let admin;

  async function newOrder(price = 200) {
    const res = await createOrderRequest(h.agent, {
      token: customer.token,
      restaurantId: restaurant.id,
      items: [{ name: 'Webhook Pizza', price, qty: 1 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PLACED');
    expect(res.body.payment_status).toBe('PENDING');
    expect(res.body.total).toBeCloseTo(price + 2.99, 2);
    return res.body;
  }

  beforeAll(async () => {
    h = await startTestApp({ name: 'm6' });
    const actors = await seedActors(h.agent, {
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    restaurant = actors.restaurants[0];
    customer = actors.customers[0];
    const adminReg = await registerUser(h.agent, { role: 'admin', email: 'admin-m6@example.test' });
    admin = { id: adminReg.user.id, token: adminReg.token };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('rejects missing, malformed and bad signatures with 401 INVALID_SIGNATURE (no state change)', async () => {
    const order = await newOrder();
    const payload = webhookPayload(order.id, order.total);

    const missing = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(payload));
    expectError(missing, 401, 'INVALID_SIGNATURE');

    for (const header of ['garbage', 't=12345', 'v1=deadbeef', 't=abc,v1=deadbeef', 't=12345,v1=nothex', '']) {
      const res = await h.agent
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', header)
        .send(JSON.stringify(payload));
      expectError(res, 401, 'INVALID_SIGNATURE');
    }

    // Signed with the wrong secret.
    const wrongSecret = await sendSignedWebhook(h.agent, payload, { secret: 'whsec_wrong_secret' });
    expectError(wrongSecret, 401, 'INVALID_SIGNATURE');

    // Tampered payload: signature was computed over a different amount.
    const otherBody = JSON.stringify({
      ...payload,
      data: { ...payload.data, amount: order.total - 50 },
    });
    const tampered = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(otherBody))
      .send(JSON.stringify(payload));
    expectError(tampered, 401, 'INVALID_SIGNATURE');

    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('PLACED');
    expect(stored.paymentStatus).toBe('PENDING');
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: payload.id })).toBe(0);
    expect(await OrderEvent.countDocuments({ orderId: order.id, type: 'PAYMENT_RECEIVED' })).toBe(0);
  });

  it('rejects timestamps outside the tolerance window with 401 WEBHOOK_TIMESTAMP_EXPIRED', async () => {
    const order = await newOrder();
    const payload = webhookPayload(order.id, order.total);
    const nowSec = Math.floor(Date.now() / 1000);

    const old = await sendSignedWebhook(h.agent, payload, { timestamp: nowSec - 305 });
    expectError(old, 401, 'WEBHOOK_TIMESTAMP_EXPIRED');
    const future = await sendSignedWebhook(h.agent, payload, { timestamp: nowSec + 305 });
    expectError(future, 401, 'WEBHOOK_TIMESTAMP_EXPIRED');

    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('PLACED');
    expect(stored.paymentStatus).toBe('PENDING');
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: payload.id })).toBe(0);

    // Within tolerance (e.g. 250s old) is still accepted.
    const within = await sendSignedWebhook(h.agent, payload, { timestamp: nowSec - 250 });
    expect(within.status).toBe(200);
    expect(within.body.duplicate).toBe(false);
  });

  it('verifies the exact raw request bytes (whitespace-sensitive) and accepts multiple v1 signatures', async () => {
    // Pretty-printed raw body signed byte-for-byte is accepted.
    const order1 = await newOrder();
    const payload1 = webhookPayload(order1.id, order1.total);
    const pretty = JSON.stringify(payload1, null, 2) + '\n';
    const okPretty = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json; charset=utf-8')
      .set('X-Signature', signWebhook(pretty))
      .send(pretty);
    expect(okPretty.status).toBe(200);
    expect(okPretty.body.duplicate).toBe(false);
    expect((await Order.findById(order1.id).lean()).status).toBe('ACCEPTED');

    // Signature over the compact JSON does NOT verify a whitespace-modified body.
    const order2 = await newOrder();
    const payload2 = webhookPayload(order2.id, order2.total);
    const compact = JSON.stringify(payload2);
    const pretty2 = JSON.stringify(payload2, null, 2);
    const mismatch = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(compact))
      .send(pretty2);
    expectError(mismatch, 401, 'INVALID_SIGNATURE');
    const stored2 = await Order.findById(order2.id).lean();
    expect(stored2.status).toBe('PLACED');
    expect(stored2.paymentStatus).toBe('PENDING');

    // Signature rotation: one bad v1 + one good v1 in the same header is valid.
    const order3 = await newOrder();
    const payload3 = webhookPayload(order3.id, order3.total);
    const raw3 = JSON.stringify(payload3);
    const t = Math.floor(Date.now() / 1000);
    const good = signWebhook(raw3, { timestamp: t }).split(',')[1];
    const rotated = `t=${t},v1=${'0'.repeat(64)},${good}`;
    const okRotated = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', rotated)
      .send(raw3);
    expect(okRotated.status).toBe(200);
    expect(okRotated.body.duplicate).toBe(false);
    expect((await Order.findById(order3.id).lean()).paymentStatus).toBe('PAID');
  });

  it('atomically marks payment PAID and transitions PLACED→ACCEPTED with audit events', async () => {
    const order = await newOrder(250);
    const eventId = `evt_${randomUUID()}`;
    const payload = webhookPayload(order.id, order.total, eventId);
    const res = await sendSignedWebhook(h.agent, payload);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: order.id,
      status: 'ACCEPTED',
      payment_status: 'PAID',
    });

    const stored = await Order.findById(order.id).lean();
    expect(stored.paymentStatus).toBe('PAID');
    expect(stored.status).toBe('ACCEPTED');
    expect(stored.paidAt).toBeInstanceOf(Date);
    expect(stored.acceptedAt).toBeInstanceOf(Date);

    const processed = await ProcessedWebhookEvent.findOne({ eventId }).lean();
    expect(processed).toBeTruthy();
    expect(processed.orderId.toString()).toBe(order.id);
    expect(processed.amount).toBe(order.total);
    expect(processed.type).toBe('payment.succeeded');
    expect(processed.processedAt).toBeInstanceOf(Date);

    const events = await OrderEvent.find({ orderId: order.id }).sort({ createdAt: 1 }).lean();
    const types = events.map((e) => e.type);
    expect(types).toContain('PAYMENT_RECEIVED');
    const statusEvent = events.find((e) => e.type === 'STATUS_CHANGED' && e.to === 'ACCEPTED');
    expect(statusEvent).toBeTruthy();
    expect(statusEvent.from).toBe('PLACED');
    expect(statusEvent.actorRole).toBe('payment_provider');
    expect(statusEvent.reason).toBe('PAYMENT_SUCCEEDED');
    expect(statusEvent.metadata.eventId).toBe(eventId);
    const paymentEvent = events.find((e) => e.type === 'PAYMENT_RECEIVED');
    expect(paymentEvent.metadata.eventId).toBe(eventId);
    expect(paymentEvent.metadata.amount).toBe(order.total);

    const view = await h.agent.get(`/api/orders/${order.id}`).set(bearer(customer.token));
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('ACCEPTED');
    expect(view.body.payment_status).toBe('PAID');
    expect(view.body.paid_at).toBeTypeOf('string');
    expect(view.body.accepted_at).toBeTypeOf('string');
  });

  it('is idempotent by event id: duplicates return 200 { received: true, duplicate: true } with no state change', async () => {
    const order = await newOrder(180);
    const payload = webhookPayload(order.id, order.total, `evt_${randomUUID()}`);
    const first = await sendSignedWebhook(h.agent, payload);
    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBe(false);
    expect(first.body.status).toBe('ACCEPTED');

    const eventsAfterFirst = await OrderEvent.countDocuments({ orderId: order.id });
    const second = await sendSignedWebhook(h.agent, payload);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ received: true, duplicate: true });
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: payload.id })).toBe(1);
    expect(await OrderEvent.countDocuments({ orderId: order.id })).toBe(eventsAfterFirst);

    // Advance the order to READY, then replay again: status must NOT reset.
    const ready = await h.agent
      .post(`/api/orders/${order.id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    const t = Math.floor(Date.now() / 1000);
    const replay = await sendSignedWebhook(h.agent, payload, { timestamp: t });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ received: true, duplicate: true });
    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('READY');
    expect(stored.paymentStatus).toBe('PAID');

    // Even a duplicate signed correctly but with a different timestamp is a duplicate.
    const replay2 = await sendSignedWebhook(h.agent, payload, { timestamp: t - 10 });
    expect(replay2.status).toBe(200);
    expect(replay2.body).toEqual({ received: true, duplicate: true });
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: payload.id })).toBe(1);
  });

  it('handles concurrent duplicate deliveries exactly once', async () => {
    const order = await newOrder(220);
    const payload = webhookPayload(order.id, order.total, `evt_${randomUUID()}`);
    const raw = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const signature = signWebhook(raw, { timestamp: t });
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        h.agent
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signature)
          .send(raw)
      )
    );
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.body.received).toBe(true);
    }
    const processedOnce = responses.filter((r) => r.body.duplicate === false);
    const duplicates = responses.filter((r) => r.body.duplicate === true);
    expect(processedOnce).toHaveLength(1);
    expect(duplicates).toHaveLength(5);
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: payload.id })).toBe(1);
    expect(await OrderEvent.countDocuments({ orderId: order.id, type: 'PAYMENT_RECEIVED' })).toBe(1);
    expect(
      await OrderEvent.countDocuments({ orderId: order.id, type: 'STATUS_CHANGED', to: 'ACCEPTED' })
    ).toBe(1);
    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('ACCEPTED');
    expect(stored.paymentStatus).toBe('PAID');
  });

  it('rejects amount mismatches (400 AMOUNT_MISMATCH) without consuming the event id', async () => {
    const order = await newOrder(200);
    const eventId = `evt_${randomUUID()}`;
    const bad = webhookPayload(order.id, 150, eventId);
    const res = await sendSignedWebhook(h.agent, bad);
    expectError(res, 400, 'AMOUNT_MISMATCH');
    expect(res.body.error.details).toMatchObject({ expected: order.total, received: 150 });

    let stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('PLACED');
    expect(stored.paymentStatus).toBe('PENDING');
    expect(await ProcessedWebhookEvent.countDocuments({ eventId })).toBe(0);
    expect(await OrderEvent.countDocuments({ orderId: order.id, type: 'PAYMENT_RECEIVED' })).toBe(0);

    // Same event id with the correct amount now succeeds.
    const good = await sendSignedWebhook(h.agent, webhookPayload(order.id, order.total, eventId));
    expect(good.status).toBe(200);
    expect(good.body.duplicate).toBe(false);
    stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('ACCEPTED');
    expect(stored.paymentStatus).toBe('PAID');

    // Within the 1-cent tolerance is accepted.
    const order2 = await newOrder(100);
    const within = await sendSignedWebhook(
      h.agent,
      webhookPayload(order2.id, order2.total + 0.005)
    );
    expect(within.status).toBe(200);
    expect(within.body.duplicate).toBe(false);
  });

  it('validates payloads: bad JSON, schema errors, unsupported types and unknown orders', async () => {
    const order = await newOrder();

    const badJson = '{ "id": "evt_bad_json", ';
    const badJsonRes = await h.agent
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(badJson))
      .send(badJson);
    expectError(badJsonRes, 400, 'INVALID_JSON');

    const badSchema = await sendSignedWebhook(h.agent, { id: 'evt_schema', type: 'payment.succeeded' });
    expectError(badSchema, 400, 'VALIDATION_ERROR');
    expect(Array.isArray(badSchema.body.error.details)).toBe(true);

    const badOrderId = await sendSignedWebhook(
      h.agent,
      { id: 'evt_bad_order_id', type: 'payment.succeeded', data: { order_id: 'nope', amount: 10 } }
    );
    expectError(badOrderId, 400, 'VALIDATION_ERROR');

    const badType = webhookPayload(order.id, order.total, 'evt_failed_type');
    badType.type = 'payment.failed';
    const badTypeRes = await sendSignedWebhook(h.agent, badType);
    expectError(badTypeRes, 400, 'UNSUPPORTED_EVENT_TYPE');

    const unknown = await sendSignedWebhook(
      h.agent,
      webhookPayload('0000000000000000000000cc', 100, 'evt_unknown_order')
    );
    expectError(unknown, 404, 'ORDER_NOT_FOUND');

    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('PLACED');
    expect(stored.paymentStatus).toBe('PENDING');
    for (const evt of ['evt_failed_type', 'evt_unknown_order']) {
      expect(await ProcessedWebhookEvent.countDocuments({ eventId: evt })).toBe(0);
    }
  });

  it('recorded settlement for an already-paid, already-advanced order never regresses state', async () => {
    const order = await newOrder(320);
    const first = await sendSignedWebhook(h.agent, webhookPayload(order.id, order.total));
    expect(first.body.status).toBe('ACCEPTED');

    // Move to READY with the restaurant token.
    const ready = await h.agent
      .post(`/api/orders/${order.id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    // A NEW payment.succeeded event id for the same order is recorded but leaves status READY.
    const secondEventId = `evt_${randomUUID()}`;
    const second = await sendSignedWebhook(
      h.agent,
      webhookPayload(order.id, order.total, secondEventId)
    );
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(false);
    expect(second.body.status).toBe('READY');
    expect(second.body.payment_status).toBe('PAID');

    const stored = await Order.findById(order.id).lean();
    expect(stored.status).toBe('READY');
    expect(stored.paymentStatus).toBe('PAID');
    expect(await ProcessedWebhookEvent.countDocuments({ eventId: secondEventId })).toBe(1);
    const paymentEvents = await OrderEvent.find({
      orderId: order.id,
      type: 'PAYMENT_RECEIVED',
    }).lean();
    expect(paymentEvents).toHaveLength(2);
    expect(paymentEvents.some((e) => e.metadata?.already_paid === true)).toBe(true);
    // No second STATUS_CHANGED to ACCEPTED was appended.
    expect(
      await OrderEvent.countDocuments({
        orderId: order.id,
        type: 'STATUS_CHANGED',
        to: 'ACCEPTED',
      })
    ).toBe(1);

    // Public endpoint: no Authorization header was ever sent, and admin token isn't needed.
    expect(admin.token).toBeTypeOf('string');
    await waitFor(async () => (await ProcessedWebhookEvent.countDocuments({ orderId: order.id })) === 2, {
      label: 'two processed webhook records',
    });
  });
});
