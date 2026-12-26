import { OrderEvent } from '../models/index.js';

export const trackChannel = (orderId) => `order:track:${String(orderId)}`;
export const riderChannel = (riderId) => `rider:events:${String(riderId)}`;

/**
 * Publishes an event to the order's Redis Pub/Sub channel for SSE fan-out.
 * @param {{ redis: import('ioredis').default }} ctx
 * @param {string} orderId
 * @param {string} event
 * @param {Record<string, unknown>} data
 */
export async function publishOrderEvent(ctx, orderId, event, data) {
  const payload = JSON.stringify({
    event,
    data,
    published_at: new Date().toISOString(),
  });
  try {
    await ctx.redis.publish(trackChannel(orderId), payload);
  } catch (err) {
    // Tracking fan-out is best effort; the REST API remains the source of truth.
    if (ctx.config?.nodeEnv !== 'test') {
      console.error('[tracking] publish failed:', err.message);
    }
  }
}

/**
 * Publishes an event to a rider-specific channel (new offers, etc.).
 */
export async function publishRiderEvent(ctx, riderId, event, data) {
  try {
    await ctx.redis.publish(
      riderChannel(riderId),
      JSON.stringify({ event, data, published_at: new Date().toISOString() })
    );
  } catch {
    /* best effort */
  }
}

/**
 * Records an OrderEvent row (audit trail) and returns the lean object.
 */
export async function recordOrderEvent(orderId, fields, session = null) {
  const doc = {
    orderId,
    type: fields.type,
    from: fields.from ?? null,
    to: fields.to ?? null,
    actorId: fields.actorId ?? null,
    actorRole: fields.actorRole ?? null,
    reason: fields.reason ?? null,
    metadata: fields.metadata ?? {},
    createdAt: fields.createdAt ?? new Date(),
  };
  if (session) {
    const [created] = await OrderEvent.create([doc], { session });
    return created;
  }
  return OrderEvent.create(doc);
}

export function serializeEvent(ev) {
  return {
    id: String(ev._id),
    type: ev.type,
    from: ev.from ?? null,
    to: ev.to ?? null,
    actor_id: ev.actorId ? String(ev.actorId) : null,
    actor_role: ev.actorRole ?? null,
    reason: ev.reason ?? null,
    metadata: ev.metadata ?? {},
    created_at: ev.createdAt instanceof Date ? ev.createdAt.toISOString() : ev.createdAt,
  };
}
