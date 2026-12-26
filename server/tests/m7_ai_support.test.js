import http from 'node:http';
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
import { User, Order } from '../src/models/index.js';
import { REDIS_KEYS } from '../src/services/locationService.js';
import {
  DELAY_REASONS,
  TOOL_DEFINITIONS,
  getOrderStatusTool,
  getOrderEventsTool,
  getRiderEtaTool,
  classifyDelayReasonTool,
  answerSupportQuestion,
  isAnswerGrounded,
} from '../src/services/supportService.js';

const RESPONSE_KEYS = [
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

function expectError(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.body.error?.code).toBe(code);
  expect(Object.keys(res.body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
  expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
}

describe('M7 — grounded AI support (deterministic tools + optional LLM layer)', () => {
  /** @type {Awaited<ReturnType<typeof startTestApp>>} */
  let h;
  let rider;
  let restaurant;
  let customerA;
  let customerB;
  let admin;
  let restLoc;

  const ask = (token, body) =>
    h.agent.post('/api/support/ask').set(bearer(token)).send(body);

  function expectSupportContract(res, { orderId, status, delayReason }) {
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(RESPONSE_KEYS);
    expect(res.body.order_id).toBe(orderId);
    expect(res.body.status).toBe(status);
    expect(res.body.delay_reason).toBe(delayReason);
    expect(DELAY_REASONS).toContain(res.body.delay_reason);
    expect(typeof res.body.eta_seconds).toBe('number');
    expect(res.body.eta_seconds).toBeGreaterThanOrEqual(0);
    expect(res.body.grounded).toBe(true);
    expect(res.body.tool_calls_used).toEqual(ALL_TOOLS);
    expect(typeof res.body.answer).toBe('string');
    expect(res.body.answer).toContain(orderId);
    expect(res.body.answer).toContain(status);
    expect(res.body.answer).toContain(delayReason);
  }

  async function createOrder(token, extra = {}) {
    const res = await createOrderRequest(h.agent, {
      token,
      restaurantId: restaurant.id,
      items: [{ name: 'Support Pizza', price: 200, qty: 1 }],
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body;
  }

  async function paidAndReady(dropoff, token = customerA.token) {
    const paid = await createPaidOrder(h.agent, {
      token,
      restaurantId: restaurant.id,
      items: [{ name: 'Support Ready Pizza', price: 200, qty: 1 }],
      dropoff,
    });
    const ready = await h.agent
      .post(`/api/orders/${paid.order.id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    return ready.body;
  }

  async function offerAndAccept(orderId) {
    const offer = await waitFor(
      async () => {
        const offers = await listOffers(h.agent, rider.id, rider.token);
        return offers.find((o) => o.order_id === orderId) || null;
      },
      { timeout: 8000, label: `offer for order ${orderId}` }
    );
    const accepted = await acceptOfferRequest(h.agent, rider.id, offer.offer_id, rider.token);
    expect(accepted.status).toBe(200);
    return offer;
  }

  beforeAll(async () => {
    h = await startTestApp({
      name: 'm7',
      config: { riderOfflineMs: 60_000, trafficEtaThresholdSeconds: 900, llmApiKey: '' },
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
    customerA = actors.customers[0];
    customerB = actors.customers[1];
    const adminReg = await registerUser(h.agent, { role: 'admin', email: 'admin-m7@example.test' });
    admin = { id: adminReg.user.id, token: adminReg.token };
    const restDoc = await (await import('../src/models/index.js')).Restaurant.findById(restaurant.id).lean();
    restLoc = { lat: restDoc.location.coordinates[1], lng: restDoc.location.coordinates[0] };
  });

  afterAll(async () => {
    await h?.close();
  });

  it('enumerates the exact delay reasons and exposes the four OpenAI function tools', () => {
    expect(DELAY_REASONS).toEqual([
      'ON_TIME',
      'PAYMENT_PENDING',
      'RESTAURANT_PREP_DELAY',
      'NO_RIDER_AVAILABLE',
      'RIDER_OFFLINE',
      'TRAFFIC_OR_DISTANCE',
      'CANCELLED',
    ]);
    expect(TOOL_DEFINITIONS.map((t) => t.function.name)).toEqual(ALL_TOOLS);
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.type).toBe('function');
      expect(tool.function.description.length).toBeGreaterThan(10);
      expect(tool.function.parameters.required).toContain('order_id');
    }
    expect(isAnswerGrounded('Order is ACCEPTED.', 'ACCEPTED')).toBe(true);
    expect(isAnswerGrounded('Order is DELIVERED.', 'ACCEPTED')).toBe(false);
    expect(isAnswerGrounded('', 'ACCEPTED')).toBe(false);
    expect(isAnswerGrounded('DELIVERED and CANCELLED', 'DELIVERED')).toBe(false);
  });

  it('rejects unauthenticated, non-owner, non-customer and invalid support requests', async () => {
    const order = await createOrder(customerA.token);

    const unauth = await h.agent
      .post('/api/support/ask')
      .send({ order_id: order.id, question: 'Where is my order?' });
    expectError(unauth, 401, 'UNAUTHORIZED');

    const otherCustomer = await ask(customerB.token, {
      order_id: order.id,
      question: 'Where is my order?',
    });
    expectError(otherCustomer, 403, 'FORBIDDEN');
    const asRestaurant = await ask(restaurant.token, {
      order_id: order.id,
      question: 'Where is this order?',
    });
    expectError(asRestaurant, 403, 'FORBIDDEN');
    const asRider = await ask(rider.token, {
      order_id: order.id,
      question: 'Where is this order?',
    });
    expectError(asRider, 403, 'FORBIDDEN');

    expectError(
      await ask(customerA.token, { order_id: 'not-an-objectid', question: 'Status?' }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await ask(customerA.token, { question: 'Status?' }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await ask(customerA.token, { order_id: order.id }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await ask(customerA.token, { order_id: order.id, question: '   ' }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await ask(customerA.token, { order_id: order.id, question: 'x'.repeat(1001) }),
      400,
      'VALIDATION_ERROR'
    );
    expectError(
      await ask(customerA.token, { order_id: '0000000000000000000000ab', question: 'Status?' }),
      404,
      'ORDER_NOT_FOUND'
    );

    // Owner and admin are allowed; deterministic fallback when LLM_API_KEY is unset.
    const owner = await ask(customerA.token, { order_id: order.id, question: 'Where is my order?' });
    expectSupportContract(owner, {
      orderId: order.id,
      status: 'PLACED',
      delayReason: 'PAYMENT_PENDING',
    });
    const asAdmin = await ask(admin.token, { order_id: order.id, question: 'Status?' });
    expectSupportContract(asAdmin, {
      orderId: order.id,
      status: 'PLACED',
      delayReason: 'PAYMENT_PENDING',
    });
    // Internal diagnostic source is not exposed through the HTTP contract.
    expect(asAdmin.body.source).toBeUndefined();
  });

  it('deterministic fallback classifies PAYMENT_PENDING, CANCELLED and RESTAURANT_PREP_DELAY', async () => {
    // PAYMENT_PENDING
    const unpaid = await createOrder(customerA.token);
    const pending = await ask(customerA.token, {
      order_id: unpaid.id,
      question: 'Why has my order not been accepted?',
    });
    expectSupportContract(pending, {
      orderId: unpaid.id,
      status: 'PLACED',
      delayReason: 'PAYMENT_PENDING',
    });
    expect(pending.body.answer.toLowerCase()).toContain('payment');

    // CANCELLED
    const cancelRes = await h.agent
      .post(`/api/orders/${unpaid.id}/status`)
      .set(bearer(customerA.token))
      .send({ status: 'CANCELLED', reason: 'no longer hungry' });
    expect(cancelRes.status).toBe(200);
    const cancelled = await ask(customerA.token, {
      order_id: unpaid.id,
      question: 'What happened to my order?',
    });
    expectSupportContract(cancelled, {
      orderId: unpaid.id,
      status: 'CANCELLED',
      delayReason: 'CANCELLED',
    });
    expect(cancelled.body.eta_seconds).toBe(0);

    // RESTAURANT_PREP_DELAY (paid => ACCEPTED)
    const paid = await createOrder(customerA.token);
    const { sendSignedWebhook, webhookPayload } = await import('./helpers/app.js');
    const signed = await sendSignedWebhook(h.agent, webhookPayload(paid.id, paid.total));
    expect(signed.status).toBe(200);
    const prep = await ask(customerA.token, {
      order_id: paid.id,
      question: 'Is my food being prepared?',
    });
    expectSupportContract(prep, {
      orderId: paid.id,
      status: 'ACCEPTED',
      delayReason: 'RESTAURANT_PREP_DELAY',
    });
    expect(prep.body.answer.toLowerCase()).toContain('restaurant');
    // Direct service call exposes the deterministic source.
    const direct = await answerSupportQuestion(h.ctx, {
      orderId: paid.id,
      question: 'Is my food being prepared?',
    });
    expect(direct.source).toBe('deterministic');
  });

  it('classifies NO_RIDER_AVAILABLE for READY orders without an assigned rider', async () => {
    const ready = await paidAndReady({
      lat: restLoc.lat + 0.02,
      lng: restLoc.lng,
      text: 'No Rider Dropoff',
    });
    const res = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Why is nobody picking up my order?',
    });
    expectSupportContract(res, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'NO_RIDER_AVAILABLE',
    });
    const riderEta = await getRiderEtaTool(h.ctx, ready.id);
    expect(riderEta.rider_id).toBeNull();
    expect(riderEta.rider_location).toBeNull();

    // Clean up: cancel the READY order (also cancels its pending offer).
    const cancelled = await h.agent
      .post(`/api/orders/${ready.id}/status`)
      .set(bearer(restaurant.token))
      .send({ status: 'CANCELLED', reason: 'support test cleanup' });
    expect(cancelled.status).toBe(200);
  });

  it('classifies RIDER_OFFLINE and TRAFFIC_OR_DISTANCE for assigned READY orders', async () => {
    const ready = await paidAndReady({
      lat: restLoc.lat + 0.12,
      lng: restLoc.lng,
      text: 'Far Dropoff',
    });
    await offerAndAccept(ready.id);

    // Fresh rider, far dropoff => ETA above threshold => TRAFFIC_OR_DISTANCE.
    const traffic = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Why is my ETA so long?',
    });
    expectSupportContract(traffic, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'TRAFFIC_OR_DISTANCE',
    });
    expect(traffic.body.eta_seconds).toBeGreaterThan(900);
    const etaTool = await getRiderEtaTool(h.ctx, ready.id);
    expect(etaTool.rider_id).toBe(rider.id);
    expect(etaTool.rider_online).toBe(true);
    expect(etaTool.eta_seconds).toBeGreaterThan(900);
    expect(etaTool.heartbeat_age_seconds).toBeLessThanOrEqual(60);

    // Expired heartbeat overrides distance classification => RIDER_OFFLINE.
    await h.ctx.redis.zadd(REDIS_KEYS.lastSeen, Date.now() - 120_000, rider.id);
    const offline = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Is my rider still coming?',
    });
    expectSupportContract(offline, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'RIDER_OFFLINE',
    });
    const offlineEta = await getRiderEtaTool(h.ctx, ready.id);
    expect(offlineEta.rider_online).toBe(false);
    expect(offlineEta.heartbeat_age_seconds).toBeGreaterThanOrEqual(119);

    // Direct tool calls confirm each tool is real and grounded in Mongo/Redis.
    const statusTool = await getOrderStatusTool(h.ctx, ready.id);
    expect(statusTool).toMatchObject({
      order_id: ready.id,
      status: 'READY',
      payment_status: 'PAID',
      assigned_rider_id: rider.id,
    });
    const eventsTool = await getOrderEventsTool(h.ctx, ready.id);
    expect(eventsTool.map((e) => e.type)).toEqual(
      expect.arrayContaining(['ORDER_PLACED', 'PAYMENT_RECEIVED', 'STATUS_CHANGED', 'OFFER_ACCEPTED'])
    );
    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('RIDER_OFFLINE');

    // Bring the rider back online with a fresh heartbeat.
    const ping = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 20 });
    expect(ping.status).toBe(200);
    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('TRAFFIC_OR_DISTANCE');

    // Deliver to free the rider; delivered orders are ON_TIME.
    expect(
      (
        await h.agent
          .post(`/api/orders/${ready.id}/status`)
          .set(bearer(rider.token))
          .send({ status: 'PICKED_UP' })
      ).status
    ).toBe(200);
    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('TRAFFIC_OR_DISTANCE');
    expect(
      (
        await h.agent
          .post(`/api/orders/${ready.id}/status`)
          .set(bearer(rider.token))
          .send({ status: 'DELIVERED' })
      ).status
    ).toBe(200);
    const delivered = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Did my order arrive?',
    });
    expectSupportContract(delivered, {
      orderId: ready.id,
      status: 'DELIVERED',
      delayReason: 'ON_TIME',
    });
    expect(delivered.body.eta_seconds).toBe(0);
  });

  it('classifies ON_TIME for an assigned order with a normal ETA, including slow rolling speed edge', async () => {
    const ready = await paidAndReady({
      lat: restLoc.lat + 0.01,
      lng: restLoc.lng,
      text: 'Near Dropoff',
    });
    await offerAndAccept(ready.id);
    const ping = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 20 });
    expect(ping.status).toBe(200);

    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('ON_TIME');
    const onTime = await ask(customerA.token, {
      order_id: ready.id,
      question: 'When will my order arrive?',
    });
    expectSupportContract(onTime, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'ON_TIME',
    });
    expect(onTime.body.eta_seconds).toBeGreaterThan(0);
    expect(onTime.body.eta_seconds).toBeLessThanOrEqual(900);

    // Slow rolling speed (>0 and <5 km/h) also indicates TRAFFIC_OR_DISTANCE.
    const slowPing = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: restLoc.lat, lng: restLoc.lng, speed_kmh: 2 });
    expect(slowPing.status).toBe(200);
    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('TRAFFIC_OR_DISTANCE');
    const slowAsk = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Why is the rider moving slowly?',
    });
    expectSupportContract(slowAsk, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'TRAFFIC_OR_DISTANCE',
    });

    // Pick up → ON_TIME again after restoring a normal speed.
    const normalPing = await h.agent
      .post(`/api/riders/${rider.id}/location`)
      .set(bearer(rider.token))
      .send({ lat: restLoc.lat + 0.002, lng: restLoc.lng, speed_kmh: 22 });
    expect(normalPing.status).toBe(200);
    expect(
      (
        await h.agent
          .post(`/api/orders/${ready.id}/status`)
          .set(bearer(rider.token))
          .send({ status: 'PICKED_UP' })
      ).status
    ).toBe(200);
    const picked = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Where is my rider now?',
    });
    expectSupportContract(picked, {
      orderId: ready.id,
      status: 'PICKED_UP',
      delayReason: 'ON_TIME',
    });
    expect(
      (
        await h.agent
          .post(`/api/orders/${ready.id}/status`)
          .set(bearer(rider.token))
          .send({ status: 'DELIVERED' })
      ).status
    ).toBe(200);
  });

  it('also classifies RIDER_OFFLINE when the rider is marked offline in MongoDB', async () => {
    const ready = await paidAndReady({
      lat: restLoc.lat + 0.01,
      lng: restLoc.lng,
      text: 'DB Offline Dropoff',
    });
    await offerAndAccept(ready.id);
    await User.updateOne({ _id: rider.id }, { $set: { isOnline: false } });
    expect(await classifyDelayReasonTool(h.ctx, ready.id)).toBe('RIDER_OFFLINE');
    const res = await ask(customerA.token, {
      order_id: ready.id,
      question: 'Is something wrong with the rider?',
    });
    expectSupportContract(res, {
      orderId: ready.id,
      status: 'READY',
      delayReason: 'RIDER_OFFLINE',
    });
    await User.updateOne({ _id: rider.id }, { $set: { isOnline: true } });
    // Clean up the order.
    expect(
      (
        await h.agent
          .post(`/api/orders/${ready.id}/status`)
          .set(bearer(restaurant.token))
          .send({ status: 'CANCELLED', reason: 'cleanup' })
      ).status
    ).toBe(200);
    expect((await Order.findById(ready.id).lean()).status).toBe('CANCELLED');
  });

  it('uses an OpenAI-compatible tool-calling LLM when configured, validating grounding and falling back safely', async () => {
    const requests = [];
    let mode = 'tool_then_answer';
    const mock = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
        requests.push({ url: req.url, method: req.method, headers: req.headers, body });
        const send = (status, payload) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (mode === 'error') {
          send(503, { error: { message: 'upstream unavailable' } });
          return;
        }
        if (mode === 'timeout') {
          const timer = setTimeout(() => send(200, { choices: [] }), 1200);
          timer.unref?.();
          return;
        }
        const messages = body?.messages || [];
        const toolMessage = messages.find((m) => m.role === 'tool');
        if (mode === 'tool_then_answer' && !toolMessage) {
          const orderId = /Order id: ([0-9a-f]{24})/.exec(messages[1]?.content || '')?.[1];
          send(200, {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_status_1',
                      type: 'function',
                      function: {
                        name: 'get_order_status',
                        arguments: JSON.stringify({ order_id: orderId }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          return;
        }
        if (mode === 'tool_then_ungrounded' && !toolMessage) {
          send(200, {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_eta_1',
                      type: 'function',
                      function: { name: 'get_rider_eta', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          });
          return;
        }
        if (mode === 'tool_then_answer' || mode === 'tool_then_ungrounded') {
          const answer =
            mode === 'tool_then_answer'
              ? 'Your order is ACCEPTED and the delay reason is RESTAURANT_PREP_DELAY.'
              : 'Good news: your order is DELIVERED already.';
          send(200, { choices: [{ message: { role: 'assistant', content: answer } }] });
          return;
        }
        send(200, { choices: [{ message: { role: 'assistant', content: '' } }] });
      });
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const port = mock.address().port;

    const hLlm = await startTestApp({
      name: 'm7-llm',
      config: {
        llmApiKey: 'sk-test-mock-key',
        llmApiBaseUrl: `http://127.0.0.1:${port}/v1`,
        llmModel: 'mock-grounded-model',
        llmTimeoutMs: 700,
      },
    });
    try {
      const actors = await seedActors(hLlm.agent, {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      const rest = actors.restaurants[0];
      const cust = actors.customers[0];
      const paid = await createPaidOrder(hLlm.agent, {
        token: cust.token,
        restaurantId: rest.id,
        items: [{ name: 'LLM Pizza', price: 200, qty: 1 }],
      });
      const orderId = paid.order.id; // ACCEPTED, paid
      const askLlm = (question) =>
        hLlm.agent
          .post('/api/support/ask')
          .set(bearer(cust.token))
          .send({ order_id: orderId, question });

      // 1) Tool-calling loop: LLM requests get_order_status, receives real tool result,
      //    then answers with the live status which passes the grounding guardrail.
      mode = 'tool_then_answer';
      const ok = await askLlm('What is happening with my order?');
      expect(ok.status).toBe(200);
      expect(Object.keys(ok.body).sort()).toEqual(RESPONSE_KEYS);
      expect(ok.body.grounded).toBe(true);
      expect(ok.body.status).toBe('ACCEPTED');
      expect(ok.body.delay_reason).toBe('RESTAURANT_PREP_DELAY');
      expect(ok.body.answer).toBe(
        'Your order is ACCEPTED and the delay reason is RESTAURANT_PREP_DELAY.'
      );
      expect(ok.body.tool_calls_used).toEqual(ALL_TOOLS);
      expect(requests).toHaveLength(2);
      for (const r of requests) {
        expect(r.url).toBe('/v1/chat/completions');
        expect(r.method).toBe('POST');
        expect(r.headers.authorization).toBe('Bearer sk-test-mock-key');
        expect(r.body.model).toBe('mock-grounded-model');
        expect(r.body.tools.map((t) => t.function.name)).toEqual(ALL_TOOLS);
      }
      const secondMessages = requests[1].body.messages;
      const toolMessage = secondMessages.find((m) => m.role === 'tool');
      expect(toolMessage).toBeTruthy();
      expect(toolMessage.tool_call_id).toBe('call_status_1');
      expect(toolMessage.name).toBe('get_order_status');
      const toolPayload = JSON.parse(toolMessage.content);
      expect(toolPayload.order_id).toBe(orderId);
      expect(toolPayload.status).toBe('ACCEPTED');
      expect(toolPayload.payment_status).toBe('PAID');
      // Direct call exposes the llm source for internal diagnostics.
      const directOk = await answerSupportQuestion(hLlm.ctx, {
        orderId,
        question: 'What is happening?',
      });
      expect(directOk.source).toBe('llm');
      // That direct call triggered another 2-request tool loop.
      expect(requests).toHaveLength(4);

      // 2) LLM tool call with empty arguments uses the question's order id.
      mode = 'tool_then_ungrounded';
      const before = requests.length;
      const ungrounded = await askLlm('Can you confirm delivery?');
      expect(ungrounded.status).toBe(200);
      expect(Object.keys(ungrounded.body).sort()).toEqual(RESPONSE_KEYS);
      // Ungrounded LLM answer ("DELIVERED" vs live ACCEPTED) was rejected → deterministic fallback.
      expect(ungrounded.body.grounded).toBe(true);
      expect(ungrounded.body.status).toBe('ACCEPTED');
      expect(ungrounded.body.delay_reason).toBe('RESTAURANT_PREP_DELAY');
      expect(ungrounded.body.answer).not.toContain('DELIVERED');
      expect(ungrounded.body.answer).toContain('ACCEPTED');
      expect(ungrounded.body.answer).toContain('RESTAURANT_PREP_DELAY');
      expect(ungrounded.body.tool_calls_used).toEqual(ALL_TOOLS);
      const ungroundedReqs = requests.slice(before);
      expect(ungroundedReqs).toHaveLength(2);
      const etaToolMsg = ungroundedReqs[1].body.messages.find((m) => m.role === 'tool');
      expect(etaToolMsg.name).toBe('get_rider_eta');
      expect(JSON.parse(etaToolMsg.content).order_id).toBe(orderId);

      // 3) Upstream HTTP error falls back to the deterministic answer.
      mode = 'error';
      const errored = await askLlm('Status?');
      expect(errored.status).toBe(200);
      expect(Object.keys(errored.body).sort()).toEqual(RESPONSE_KEYS);
      expect(errored.body.grounded).toBe(true);
      expect(errored.body.answer).toContain('ACCEPTED');
      expect(errored.body.delay_reason).toBe('RESTAURANT_PREP_DELAY');
      expect(requests.at(-1).url).toBe('/v1/chat/completions');

      // 4) Empty LLM content also falls back.
      mode = 'empty';
      const empty = await askLlm('Status?');
      expect(empty.status).toBe(200);
      expect(empty.body.answer).toContain('RESTAURANT_PREP_DELAY');
      expect(empty.body.grounded).toBe(true);

      // 5) Upstream timeout falls back within the configured timeout budget.
      mode = 'timeout';
      const started = Date.now();
      const timedOut = await askLlm('Status?');
      expect(timedOut.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(timedOut.body.answer).toContain('RESTAURANT_PREP_DELAY');
      expect(timedOut.body.grounded).toBe(true);
      const directFallback = await answerSupportQuestion(hLlm.ctx, {
        orderId,
        question: 'Status?',
      });
      expect(directFallback.source).toBe('deterministic_fallback');
      await sleep(50);
    } finally {
      await hLlm.close();
      mock.closeAllConnections?.();
      await new Promise((resolve) => mock.close(resolve));
    }
  });
});
