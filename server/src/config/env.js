import 'dotenv/config';
import { z } from 'zod';

/**
 * Reads a boolean from an env var ("true"/"1"/"yes" or boolean). Empty/unset -> default.
 * @param {boolean} def
 */
function boolEnv(def) {
  return z.preprocess((v) => {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase());
    return v;
  }, z.boolean());
}

/**
 * Reads a number from an env var. Empty/unset -> default.
 * @param {number} def
 */
function numEnv(def, schema = z.number().finite()) {
  return z.preprocess((v) => {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'string') return Number(v);
    return v;
  }, schema);
}

function listEnv(def) {
  return z.preprocess((v) => {
    if (v === undefined || v === null || v === '') return def;
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
      return v
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    }
    return v;
  }, z.array(z.number().positive()).min(1));
}

const EnvSchema = z.object({
  PORT: numEnv(4000, z.number().int().min(0).max(65535)),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  MONGODB_URI: z.string().min(1).default('mongodb://localhost:27017/tomato_live?replicaSet=rs0'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),
  ENABLE_EVAL_ACTORS: boolEnv(false),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: numEnv(300, z.number().int().positive()),
  OFFER_TIMEOUT_SECONDS: numEnv(30, z.number().positive()),
  RIDER_OFFLINE_SECONDS: numEnv(60, z.number().positive()),
  DISPATCH_RADII_KM: listEnv([2, 4, 8, 15]),
  DISPATCH_MAX_RETRIES: numEnv(10, z.number().int().min(0)),
  DELIVERY_FEE: numEnv(2.99, z.number().min(0)),
  BASE_SPEED_KMH: numEnv(25, z.number().min(1)),
  DEFAULT_RIDER_CAPACITY: numEnv(2, z.number().int().min(1).max(20)),
  BATCH_RESTAURANT_RADIUS_KM: numEnv(1.0, z.number().min(0)),
  BATCH_DETOUR_KM: numEnv(2.0, z.number().min(0)),
  SURGE_MAX_MULTIPLIER: numEnv(2.0, z.number().min(1)),
  SURGE_CALC_INTERVAL_MS: numEnv(10000, z.number().int().min(100)),
  LOC_FLUSH_INTERVAL_MS: numEnv(10000, z.number().int().min(100)),
  OFFLINE_SWEEP_INTERVAL_MS: numEnv(10000, z.number().int().min(100)),
  SSE_KEEPALIVE_MS: numEnv(15000, z.number().int().min(50)),
  SSE_LOCATION_THROTTLE_MS: numEnv(2000, z.number().int().min(0)),
  TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS: numEnv(900, z.number().int().positive()),
  RATE_LIMIT_ENABLED: boolEnv(true),
  RATE_LIMIT_ORDERS_PER_MIN: numEnv(60, z.number().int().positive()),
  RATE_LIMIT_SUPPORT_PER_MIN: numEnv(10, z.number().int().positive()),
  RATE_LIMIT_AUTH_PER_MIN: numEnv(20, z.number().int().positive()),
  RATE_LIMIT_LOCATION_PER_MIN: numEnv(300, z.number().int().positive()),
  RATE_LIMIT_WINDOW_MS: numEnv(60000, z.number().int().min(50)),
  RUN_WORKERS: boolEnv(true),
  RUN_API: boolEnv(true),
  LLM_API_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().min(1).default('openai/gpt-oss-20b'),
  LLM_TIMEOUT_MS: numEnv(8000, z.number().int().min(100)),
  QUEUE_PREFIX: z.string().min(1).default('tomato'),
});

/**
 * Loads and validates configuration from process.env, then applies explicit
 * camelCase overrides (used by tests and the simulator-friendly app factory).
 * @param {Record<string, unknown>} [overrides]
 */
export function loadConfig(overrides = {}) {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${detail}`);
  }
  const e = parsed.data;
  const cfg = {
    port: e.PORT,
    nodeEnv: e.NODE_ENV,
    mongoUri: e.MONGODB_URI,
    redisUrl: e.REDIS_URL,
    jwtSecret: e.JWT_SECRET,
    jwtExpiresIn: e.JWT_EXPIRES_IN,
    enableEvalActors: e.ENABLE_EVAL_ACTORS,
    paymentWebhookSecret: e.PAYMENT_WEBHOOK_SECRET,
    webhookToleranceSeconds: e.WEBHOOK_TOLERANCE_SECONDS,
    offerTimeoutMs: Math.round(e.OFFER_TIMEOUT_SECONDS * 1000),
    riderOfflineMs: Math.round(e.RIDER_OFFLINE_SECONDS * 1000),
    dispatchRadiiKm: e.DISPATCH_RADII_KM,
    dispatchMaxRetries: e.DISPATCH_MAX_RETRIES,
    deliveryFee: e.DELIVERY_FEE,
    baseSpeedKmh: e.BASE_SPEED_KMH,
    defaultRiderCapacity: e.DEFAULT_RIDER_CAPACITY,
    batchRestaurantRadiusKm: e.BATCH_RESTAURANT_RADIUS_KM,
    batchDetourKm: e.BATCH_DETOUR_KM,
    surgeMaxMultiplier: e.SURGE_MAX_MULTIPLIER,
    surgeCalcIntervalMs: e.SURGE_CALC_INTERVAL_MS,
    locFlushIntervalMs: e.LOC_FLUSH_INTERVAL_MS,
    offlineSweepIntervalMs: e.OFFLINE_SWEEP_INTERVAL_MS,
    sseKeepaliveMs: e.SSE_KEEPALIVE_MS,
    sseLocationThrottleMs: e.SSE_LOCATION_THROTTLE_MS,
    trafficEtaThresholdSeconds: e.TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS,
    rateLimitEnabled: e.RATE_LIMIT_ENABLED,
    rateLimitOrdersPerMin: e.RATE_LIMIT_ORDERS_PER_MIN,
    rateLimitSupportPerMin: e.RATE_LIMIT_SUPPORT_PER_MIN,
    rateLimitAuthPerMin: e.RATE_LIMIT_AUTH_PER_MIN,
    rateLimitLocationPerMin: e.RATE_LIMIT_LOCATION_PER_MIN,
    rateLimitWindowMs: e.RATE_LIMIT_WINDOW_MS,
    runWorkers: e.RUN_WORKERS,
    runApi: e.RUN_API,
    llmApiBaseUrl: e.LLM_API_BASE_URL,
    llmApiKey: e.LLM_API_KEY,
    llmModel: e.LLM_MODEL,
    llmTimeoutMs: e.LLM_TIMEOUT_MS,
    queuePrefix: e.QUEUE_PREFIX,
  };
  return { ...cfg, ...overrides };
}
