import { Order, OrderEvent, Restaurant, User } from '../models/index.js';
import { AppError } from '../errors.js';
import { computeEta } from './etaService.js';
import { getRiderLocation } from './orderView.js';
import { serializeEvent } from './trackingService.js';

export const KNOWN_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

export const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_PENDING',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_OFFLINE',
  'TRAFFIC_OR_DISTANCE',
  'CANCELLED',
];

/**
 * OpenAI-compatible tool schemas exposed to the LLM.
 */
export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Get the live MongoDB status, payment status, timestamps and total for an order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_events',
      description: 'Get the audit trail of status/dispatch events for an order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_eta',
      description: 'Get the live rider location from Redis, heartbeat age, and computed ETA.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'classify_delay_reason',
      description: 'Classify the order delay reason into a single deterministic enum value.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string', description: 'Order id' } },
        required: ['order_id'],
      },
    },
  },
];

async function loadOrder(OrderId) {
  const order = await Order.findById(OrderId).lean();
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return order;
}

async function riderHeartbeatAgeSeconds(ctx, riderId, nowMs) {
  if (!riderId) return null;
  const score = await ctx.redis.zscore('riders:last_seen', String(riderId));
  if (score === null || score === undefined) return null;
  return Math.max(0, Math.round((nowMs - Number(score)) / 1000));
}

/**
 * Deterministic tool: live order status.
 */
export async function getOrderStatusTool(ctx, orderId) {
  const order = await loadOrder(orderId);
  return {
    order_id: String(order._id),
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    assigned_rider_id: order.assignedRiderId ? String(order.assignedRiderId) : null,
    batch_group_id: order.batchGroupId ?? null,
    created_at: order.createdAt ? new Date(order.createdAt).toISOString() : null,
    accepted_at: order.acceptedAt ? new Date(order.acceptedAt).toISOString() : null,
    ready_at: order.readyAt ? new Date(order.readyAt).toISOString() : null,
    picked_up_at: order.pickedUpAt ? new Date(order.pickedUpAt).toISOString() : null,
    delivered_at: order.deliveredAt ? new Date(order.deliveredAt).toISOString() : null,
    cancelled_at: order.cancelledAt ? new Date(order.cancelledAt).toISOString() : null,
  };
}

/**
 * Deterministic tool: full order event history.
 */
export async function getOrderEventsTool(ctx, orderId) {
  await loadOrder(orderId);
  const events = await OrderEvent.find({ orderId }).sort({ createdAt: 1 }).lean();
  return events.map(serializeEvent);
}

/**
 * Deterministic tool: live rider location (Redis) + heartbeat age + ETA.
 */
export async function getRiderEtaTool(ctx, orderId, nowMs = Date.now()) {
  const order = await loadOrder(orderId);
  const restaurant = await Restaurant.findById(order.restaurantId).lean();
  const riderId = order.assignedRiderId ? String(order.assignedRiderId) : null;
  let riderLoc = null;
  let heartbeatAge = null;
  let riderOnline = false;
  if (riderId) {
    riderLoc = await getRiderLocation(ctx, riderId, { fallbackToDb: true });
    heartbeatAge = await riderHeartbeatAgeSeconds(ctx, riderId, nowMs);
    const rider = await User.findById(riderId).select('isOnline').lean();
    riderOnline = Boolean(
      rider?.isOnline && heartbeatAge !== null && heartbeatAge * 1000 <= ctx.config.riderOfflineMs
    );
  }
  const eta = computeEta({
    order,
    restaurant,
    riderLoc,
    now: nowMs,
    baseSpeedKmh: ctx.config.baseSpeedKmh,
  });
  return {
    order_id: String(order._id),
    status: order.status,
    eta_seconds: eta.eta_seconds,
    eta_iso: eta.eta_iso,
    distance_km: eta.distance_km,
    speed_kmh: eta.speed_kmh,
    rider_id: riderId,
    rider_location: riderLoc
      ? {
          lat: riderLoc.lat,
          lng: riderLoc.lng,
          heading: riderLoc.heading ?? null,
          speed_kmh: riderLoc.speed_kmh ?? 0,
          updated_at: riderLoc.updated_at ?? null,
        }
      : null,
    heartbeat_age_seconds: heartbeatAge,
    rider_online: riderOnline,
  };
}

/**
 * Deterministic tool: rule-based delay classifier.
 * Priority order: CANCELLED -> PAYMENT_PENDING -> RESTAURANT_PREP_DELAY ->
 * NO_RIDER_AVAILABLE -> RIDER_OFFLINE -> TRAFFIC_OR_DISTANCE -> ON_TIME.
 */
export async function classifyDelayReasonTool(ctx, orderId, nowMs = Date.now()) {
  const order = await loadOrder(orderId);
  const now = nowMs;

  if (order.status === 'CANCELLED') return 'CANCELLED';
  if (order.status === 'PLACED' && order.paymentStatus !== 'PAID') return 'PAYMENT_PENDING';
  if (order.status === 'ACCEPTED') return 'RESTAURANT_PREP_DELAY';
  if (order.status === 'PLACED' && order.paymentStatus === 'PAID') return 'RESTAURANT_PREP_DELAY';

  if (order.status === 'READY' && !order.assignedRiderId) return 'NO_RIDER_AVAILABLE';
  if (order.status === 'DELIVERED') return 'ON_TIME';

  if (order.assignedRiderId && ['READY', 'PICKED_UP'].includes(order.status)) {
    const riderId = String(order.assignedRiderId);
    const rider = await User.findById(riderId).select('isOnline').lean();
    const heartbeatAge = await riderHeartbeatAgeSeconds(ctx, riderId, now);
    const online =
      Boolean(rider?.isOnline) &&
      heartbeatAge !== null &&
      heartbeatAge * 1000 <= ctx.config.riderOfflineMs;
    if (!online) return 'RIDER_OFFLINE';

    const restaurant = await Restaurant.findById(order.restaurantId).lean();
    const riderLoc = await getRiderLocation(ctx, riderId, { fallbackToDb: true });
    const eta = computeEta({
      order,
      restaurant,
      riderLoc,
      now,
      baseSpeedKmh: ctx.config.baseSpeedKmh,
    });
    const slowRollingSpeed =
      riderLoc && Number(riderLoc.speed_kmh) > 0 && Number(riderLoc.speed_kmh) < 5;
    if (eta.eta_seconds > ctx.config.trafficEtaThresholdSeconds || slowRollingSpeed) {
      return 'TRAFFIC_OR_DISTANCE';
    }
    return 'ON_TIME';
  }

  return 'ON_TIME';
}

const TOOL_REGISTRY = {
  get_order_status: getOrderStatusTool,
  get_order_events: getOrderEventsTool,
  get_rider_eta: getRiderEtaTool,
  classify_delay_reason: classifyDelayReasonTool,
};

const ADVICE = {
  ON_TIME: 'The order is progressing normally.',
  PAYMENT_PENDING: 'Payment is still pending, so the restaurant cannot accept the order yet.',
  RESTAURANT_PREP_DELAY:
    'The restaurant has accepted the order and is still preparing it; it has not been marked ready for pickup yet.',
  NO_RIDER_AVAILABLE:
    'No rider has accepted the order yet; dispatch is still searching for an available rider.',
  RIDER_OFFLINE:
    'The assigned rider location heartbeat has expired; the dispatch team has been notified.',
  TRAFFIC_OR_DISTANCE:
    'The remaining route distance or slow rider speed is pushing the ETA out.',
  CANCELLED: 'The order was cancelled.',
};

function buildDeterministicAnswer({ statusRes, etaRes, delayReason }) {
  const etaText =
    etaRes.eta_seconds > 0
      ? `The current ETA is ${etaRes.eta_seconds} seconds (${etaRes.eta_iso}).`
      : 'There is no remaining ETA.';
  return (
    `Order ${statusRes.order_id} is currently ${statusRes.status} ` +
    `(payment ${statusRes.payment_status}, total ${statusRes.total}). ${etaText} ` +
    `Delay classification: ${delayReason}. ${ADVICE[delayReason] || ''}`.trim()
  );
}

/**
 * Status grounding guardrail: any known status enum mentioned in the LLM answer
 * must equal the live DB order status.
 */
export function isAnswerGrounded(answer, actualStatus) {
  if (typeof answer !== 'string' || answer.trim() === '') return false;
  const statusPattern = new RegExp(`\\b(${KNOWN_STATUSES.join('|')})\\b`, 'g');
  const mentions = answer.match(statusPattern) || [];
  return mentions.every((m) => m === actualStatus);
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * OpenAI-compatible LLM orchestration with tool calling, strictly grounded in
 * the deterministic tools. Any upstream failure (missing key, 429, timeout,
 * malformed response, ungrounded status) falls back to the deterministic answer.
 */
async function tryLlmAnswer(ctx, { orderId, question, groundTruth, executeTool }) {
  const { llmApiKey, llmApiBaseUrl, llmModel, llmTimeoutMs } = ctx.config;
  if (!llmApiKey) return null;
  const url = `${String(llmApiBaseUrl).replace(/\/+$/, '')}/chat/completions`;
  const systemPrompt =
    "You are Tomato Live customer support. Never fabricate statuses, ETAs, or rider locations. " +
    'Quote only values returned by tools. Use the tools before answering and keep the answer under 3 sentences.';
  const messages = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `Order id: ${orderId}\nCustomer question: ${question}\nUse the tools to check this order before answering.`,
    },
  ];

  for (let round = 0; round < 4; round += 1) {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${llmApiKey}`,
        },
        body: JSON.stringify({
          model: llmModel,
          messages,
          tools: TOOL_DEFINITIONS,
          tool_choice: 'auto',
          temperature: 0,
          max_tokens: 350,
        }),
      },
      llmTimeoutMs
    );
    if (!response.ok) {
      throw new Error(`LLM upstream HTTP ${response.status}`);
    }
    const json = await response.json();
    const message = json?.choices?.[0]?.message;
    if (!message) throw new Error('LLM response missing choices[0].message');

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (toolCalls.length > 0) {
      messages.push(message);
      for (const call of toolCalls) {
        const name = call?.function?.name;
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
          args = {};
        }
        let toolResult;
        try {
          toolResult = await executeTool(name, args.order_id || orderId);
        } catch (err) {
          toolResult = { error: err?.message || 'tool_error' };
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name,
          content: JSON.stringify(toolResult),
        });
      }
      continue;
    }

    const content = typeof message.content === 'string' ? message.content.trim() : '';
    if (!content) throw new Error('LLM returned empty answer');
    if (!isAnswerGrounded(content, groundTruth.status)) {
      throw new Error('LLM answer failed status grounding guardrail');
    }
    return content;
  }
  throw new Error('LLM exceeded tool-call rounds');
}

/**
 * Answers a support question with real deterministic tool executions plus an
 * optional OpenAI-compatible tool-calling LLM layer.
 */
export async function answerSupportQuestion(ctx, { orderId, question }) {
  const usedOrder = [];
  const usedSet = new Set();
  const executeTool = async (name, argOrderId) => {
    const fn = TOOL_REGISTRY[name];
    if (!fn) throw new AppError(400, 'UNKNOWN_TOOL', `Unknown tool: ${name}`);
    if (!usedSet.has(name)) {
      usedSet.add(name);
      usedOrder.push(name);
    }
    return fn(ctx, argOrderId || orderId);
  };

  // Deterministic tool layer is the single source of truth.
  const statusRes = await executeTool('get_order_status', orderId);
  await executeTool('get_order_events', orderId);
  const etaRes = await executeTool('get_rider_eta', orderId);
  const delayReason = await executeTool('classify_delay_reason', orderId);

  const deterministic = buildDeterministicAnswer({ statusRes, etaRes, delayReason });
  let answer = deterministic;
  let source = 'deterministic';

  try {
    const llmAnswer = await tryLlmAnswer(ctx, {
      orderId,
      question,
      groundTruth: { status: statusRes.status },
      executeTool,
    });
    if (llmAnswer) {
      answer = llmAnswer;
      source = 'llm';
    }
  } catch (err) {
    if (ctx.config.nodeEnv !== 'test') {
      console.warn('[support] LLM unavailable, using deterministic fallback:', err.message);
    }
    source = 'deterministic_fallback';
  }

  return {
    answer,
    order_id: statusRes.order_id,
    status: statusRes.status,
    delay_reason: delayReason,
    eta_seconds: etaRes.eta_seconds,
    tool_calls_used: usedOrder,
    grounded: true,
    source,
  };
}
