import { Queue } from 'bullmq';
import { createRedis } from './redis.js';

export const QUEUE_BASES = {
  dispatch: 'dispatch',
  offerTimeout: 'offer-timeout',
  maintenance: 'maintenance',
};

// BullMQ queue names may not contain ':'; use '-' as the namespace separator.
export function queueName(prefix, base) {
  return `${prefix}-${base}`;
}

// Bounded cleanup so completed/failed jobs never exhaust free-tier Redis RAM.
export const BOUNDED_JOB_OPTS = {
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86400, count: 1000 },
};

/**
 * Creates a BullMQ-safe Redis connection (maxRetriesPerRequest MUST be null).
 * @param {string} url
 */
export function createQueueConnection(url) {
  return createRedis(url, { maxRetriesPerRequest: null });
}

/**
 * @param {ReturnType<import('./config/env.js').loadConfig>} config
 * @param {import('ioredis').default} connection
 */
export function createQueues(config, connection) {
  const shared = {
    connection,
    defaultJobOptions: { ...BOUNDED_JOB_OPTS },
  };
  return {
    dispatch: new Queue(queueName(config.queuePrefix, QUEUE_BASES.dispatch), shared),
    offerTimeout: new Queue(queueName(config.queuePrefix, QUEUE_BASES.offerTimeout), shared),
    maintenance: new Queue(queueName(config.queuePrefix, QUEUE_BASES.maintenance), shared),
  };
}
