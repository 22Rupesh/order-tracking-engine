import IORedis from 'ioredis';

/**
 * Redis connection factory. BullMQ REQUIRES maxRetriesPerRequest: null so
 * blocking commands never fail fast on transient reconnects.
 * @param {string} url
 * @param {Record<string, unknown>} [opts]
 */
export function createRedis(url, opts = {}) {
  const client = new IORedis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 100, 2000);
    },
    ...opts,
  });
  // ioredis emits "error" events; without a listener Node would crash on blips.
  client.on('error', (err) => {
    if (process.env.REDIS_SILENT !== 'true') {
      console.error('[redis] error:', err.message);
    }
  });
  return client;
}

/**
 * Waits until a Redis client is ready and answers PING.
 * @param {IORedis} client
 * @param {number} [timeoutMs]
 */
export async function waitForRedis(client, timeoutMs = 15000) {
  if (client.status === 'ready') {
    await client.ping();
    return;
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Redis'));
    }, timeoutMs);
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onError);
    };
    client.once('ready', onReady);
    client.once('error', onError);
  });
  await client.ping();
}

/**
 * Creates a dedicated subscriber connection. A connection in subscriber mode
 * cannot issue regular commands, so SSE streams each own one duplicate.
 * @param {string} url
 */
export function createSubscriber(url) {
  const sub = createRedis(url);
  sub.on('error', () => {});
  return sub;
}
