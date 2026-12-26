import { loadConfig } from './config/env.js';
import { connectDb, disconnectDb, assertReplicaSet } from './db.js';
import { createRedis, waitForRedis } from './redis.js';
import { createQueueConnection, createQueues } from './queue.js';
import { startBackgroundWorkers, stopBackgroundWorkers } from './workers.js';

/**
 * Boots a complete runtime: config + MongoDB (replica set, indexes built) +
 * Redis + BullMQ queues + optional background workers.
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   startWorkers?: boolean,
 * }} [opts]
 */
export async function createRuntime({ config: overrides = {}, startWorkers = true } = {}) {
  const config = loadConfig(overrides);

  const redis = createRedis(config.redisUrl);
  await waitForRedis(redis);

  await connectDb(config.mongoUri);
  await assertReplicaSet();

  const queueConn = createQueueConnection(config.redisUrl);
  await waitForRedis(queueConn);
  const queues = createQueues(config, queueConn);

  const ctx = {
    config,
    redis,
    queues,
    queueConn,
    workerState: {
      running: false,
      workers: [],
      connections: [],
    },
  };

  if (startWorkers) {
    await startBackgroundWorkers(ctx);
  }
  return ctx;
}

/**
 * Closes all runtime resources. Safe to call once (idempotent-ish).
 * @param {any} ctx
 */
export async function closeRuntime(ctx, { disconnectDb: shouldDisconnectDb = true } = {}) {
  if (!ctx) return;
  await stopBackgroundWorkers(ctx);
  if (ctx.queues) {
    for (const queue of Object.values(ctx.queues)) {
      try {
        await queue.close();
      } catch {
        /* ignore */
      }
    }
  }
  if (ctx.queueConn) {
    try {
      await ctx.queueConn.quit();
    } catch {
      try {
        ctx.queueConn.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
  if (ctx.redis) {
    try {
      await ctx.redis.quit();
    } catch {
      try {
        ctx.redis.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
  if (shouldDisconnectDb) await disconnectDb();
}
