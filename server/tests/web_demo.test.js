import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import {
  startTestApp,
  registerUser,
  bearer,
  createOrderRequest,
  seedActors,
} from './helpers/app.js';

function expectErrorEnvelope(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body).toHaveProperty('error');
  const err = res.body.error;
  expect(err.code).toBe(code);
  expect(typeof err.message).toBe('string');
  expect(err).toHaveProperty('details');
  expect(typeof err.request_id).toBe('string');
  expect(res.headers['x-request-id']).toBe(err.request_id);
}

describe('Website demo helper (POST /api/web/demo/pay/:id)', () => {
  let h;
  let customer;
  let otherCustomer;
  let restaurantId;
  let orderId;

  beforeAll(async () => {
    h = await startTestApp({ name: 'webdemo', config: { enableEvalActors: true } });
    customer = await registerUser(h.agent, { role: 'customer', name: 'Demo Foodie' });
    otherCustomer = await registerUser(h.agent, { role: 'customer', name: 'Other Foodie' });
    const actors = await seedActors(h.agent, { riders: 1, restaurants: 1, customers: 0 });
    restaurantId = actors.restaurants[0].id;
  });

  afterAll(async () => {
    await h?.close();
  });

  it('rejects unauthenticated callers and non-owners', async () => {
    const created = await createOrderRequest(h.agent, {
      token: customer.token,
      restaurantId,
      items: [{ name: 'Tomato Pasta', price: 249, qty: 1 }],
    });
    expect(created.status).toBe(201);
    orderId = created.body.id;
    expect(created.body.status).toBe('PLACED');
    expect(created.body.payment_status).toBe('PENDING');

    const anonymous = await h.agent.post(`/api/web/demo/pay/${orderId}`);
    expectErrorEnvelope(anonymous, 401, 'UNAUTHORIZED');

    const foreign = await h.agent
      .post(`/api/web/demo/pay/${orderId}`)
      .set(bearer(otherCustomer.token));
    expectErrorEnvelope(foreign, 403, 'FORBIDDEN');

    const invalidId = await h.agent
      .post('/api/web/demo/pay/not-an-object-id')
      .set(bearer(customer.token));
    expectErrorEnvelope(invalidId, 400, 'VALIDATION_ERROR');
  });

  it('pays the order through a real signed webhook pipeline and is idempotent', async () => {
    const paid = await h.agent.post(`/api/web/demo/pay/${orderId}`).set(bearer(customer.token));
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      received: true,
      duplicate: false,
      demo: true,
      order_id: orderId,
      status: 'ACCEPTED',
      payment_status: 'PAID',
    });
    expect(paid.body.event_id).toBe(`evt_demo_${orderId}`);

    const view = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('ACCEPTED');
    expect(view.body.payment_status).toBe('PAID');
    expect(view.body.paid_at).toBeTruthy();
    expect(view.body.events.some((e) => e.type === 'PAYMENT_RECEIVED')).toBe(true);
    expect(view.body.events.some((e) => e.type === 'STATUS_CHANGED' && e.to === 'ACCEPTED')).toBe(
      true
    );

    // Repeat click -> idempotent duplicate, no second state change.
    const again = await h.agent.post(`/api/web/demo/pay/${orderId}`).set(bearer(customer.token));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      received: true,
      duplicate: true,
      demo: true,
      order_id: orderId,
      status: 'ACCEPTED',
      payment_status: 'PAID',
    });
    const viewAfter = await h.agent.get(`/api/orders/${orderId}`).set(bearer(customer.token));
    expect(viewAfter.body.events.filter((e) => e.type === 'PAYMENT_RECEIVED').length).toBe(1);
    expect(viewAfter.body.events).toHaveLength(view.body.events.length);
  });

  it('refuses to pay a cancelled order and returns 404 for unknown orders', async () => {
    const second = await createOrderRequest(h.agent, {
      token: customer.token,
      restaurantId,
      items: [{ name: 'Coke', price: 60, qty: 2 }],
    });
    expect(second.status).toBe(201);
    const cancelled = await h.agent
      .post(`/api/orders/${second.body.id}/status`)
      .set(bearer(customer.token))
      .send({ status: 'CANCELLED', reason: 'demo cancel' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');

    const payCancelled = await h.agent
      .post(`/api/web/demo/pay/${second.body.id}`)
      .set(bearer(customer.token));
    expectErrorEnvelope(payCancelled, 409, 'ORDER_NOT_PAYABLE');

    const missingId = new mongoose.Types.ObjectId().toString();
    const missing = await h.agent
      .post(`/api/web/demo/pay/${missingId}`)
      .set(bearer(customer.token));
    expectErrorEnvelope(missing, 404, 'ORDER_NOT_FOUND');
  });
});

describe('Website demo helper is disabled unless ENABLE_EVAL_ACTORS=true', () => {
  let h;

  beforeAll(async () => {
    h = await startTestApp({ name: 'webdemo-off', config: { enableEvalActors: false } });
  });

  afterAll(async () => {
    await h?.close();
  });

  it('returns the canonical 404 envelope', async () => {
    const id = new mongoose.Types.ObjectId().toString();
    const res = await h.agent.post(`/api/web/demo/pay/${id}`);
    expectErrorEnvelope(res, 404, 'NOT_FOUND');
  });
});
