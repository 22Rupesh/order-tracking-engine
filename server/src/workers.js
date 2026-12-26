import { Worker } from 'bullmq';
import { createQueueConnection, queueName, QUEUE_BASES, BOUNDED_JOB_OPTS } from './queue.js';
import { runDispatch, runOfferTimeout } from './services/dispatchService.js';
import {
  flushDirtyLocations,
  sweepOfflineRiders,
  computeSurge,
} from './services/locationService.js';

/**
 * Maintenance job dispatcher used by the BullMQ `maintenance` worker.
 * @param {any} ctx
 * @param {{ name?: string }} job
 */
export async function runMaintenanceJob(ctx, job) {
  switch (job.name) {
    case 'loc-flusher':
      return flushDirtyLocations(ctx);
    case 'offline-sweeper':
      return sweepOfflineRiders(ctx);
    case 'surge-calc':
      return computeSurge(ctx);
    default:
      throw new Error(`Unknown maintenance job: ${job.name}`);
  }
}

/**
 * Starts BullMQ workers (dispatch concurrency 10, offer timeout, maintenance)
 * and registers the 10-second repeatable maintenance schedulers.
 * @param {any} ctx
 */
export async function startBackgroundWorkers(ctx) {
  const { config } = ctx;
  const makeWorker = (base, processor, concurrency) => {
    const connection = createQueueConnection(config.redisUrl);
    const worker = new Worker(queueName(config.queuePrefix, base), processor, {
      connection,
      concurrency,
    });
    worker.on('error', (err) => {
      if (config.nodeEnv !== 'test') {
        console.error(`[worker:${base}] error:`, err?.message || err);
      }
    });
    worker.on('failed', (job, err) => {
      if (config.nodeEnv !== 'test') {
        console.warn(`[worker:${base}] job ${job?.id} failed:`, err?.message || err);
      }
    });
    ctx.workerState.workers.push(worker);
    ctx.workerState.connections.push(connection);
    return worker;
  };

  const dispatchWorker = makeWorker(
    QUEUE_BASES.dispatch,
    (job) => runDispatch(ctx, job.data || {}),
    10
  );
  const offerTimeoutWorker = makeWorker(
    QUEUE_BASES.offerTimeout,
    (job) => runOfferTimeout(ctx, job.data || {}),
    5
  );
  const maintenanceWorker = makeWorker(
    QUEUE_BASES.maintenance,
    (job) => runMaintenanceJob(ctx, job),
    5
  );

  await Promise.all([
    dispatchWorker.waitUntilReady(),
    offerTimeoutWorker.waitUntilReady(),
    maintenanceWorker.waitUntilReady(),
  ]);

  const schedulerOpts = {
    ...BOUNDED_JOB_OPTS,
    attempts: 1,
  };
  await ctx.queues.maintenance.upsertJobScheduler(
    `${config.queuePrefix}-loc-flusher`,
    { every: config.locFlushIntervalMs },
    { name: 'loc-flusher', data: {}, opts: schedulerOpts }
  );
  await ctx.queues.maintenance.upsertJobScheduler(
    `${config.queuePrefix}-offline-sweeper`,
    { every: config.offlineSweepIntervalMs },
    { name: 'offline-sweeper', data: {}, opts: schedulerOpts }
  );
  await ctx.queues.maintenance.upsertJobScheduler(
    `${config.queuePrefix}-surge-calc`,
    { every: config.surgeCalcIntervalMs },
    { name: 'surge-calc', data: {}, opts: schedulerOpts }
  );

  ctx.workerState.running = true;
}

/**
 * Gracefully closes BullMQ workers + their Redis connections.
 */
export async function stopBackgroundWorkers(ctx) {
  if (!ctx?.workerState) return;
  const state = ctx.workerState;
  state.running = false;
  for (const worker of state.workers) {
    try {
      await worker.close();
    } catch {
      /* ignore */
    }
  }
  state.workers = [];
  for (const conn of state.connections) {
    try {
      await conn.quit();
    } catch {
      try {
        conn.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
  state.connections = [];
}
