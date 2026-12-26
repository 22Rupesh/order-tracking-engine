# Tomato Live — Architecture

> **Deep-dive companion to [README.md](README.md).** This document explains every architectural layer, data store, queue, state machine, concurrency guard, API workflow, frontend flow, deployment topology, and failure mode in Tomato Live.

**Contents**

1. [Architecture at a Glance](#1-architecture-at-a-glance)
2. [Design Principles](#2-design-principles)
3. [Repository & Code Map](#3-repository--code-map)
4. [Runtime & Boot Lifecycle](#4-runtime--boot-lifecycle)
5. [HTTP Middleware Pipeline](#5-http-middleware-pipeline)
6. [Data Architecture](#6-data-architecture)
7. [Redis Hot Path & Key Map](#7-redis-hot-path--key-map)
8. [Background Jobs (BullMQ)](#8-background-jobs-bullmq)
9. [Domain Workflows](#9-domain-workflows)
10. [Concurrency, Consistency & Failure Model](#10-concurrency-consistency--failure-model)
11. [API Surface & Contracts](#11-api-surface--contracts)
12. [Frontend Architecture (React + Vite)](#12-frontend-architecture-react--vite)
13. [Deployment Architecture](#13-deployment-architecture)
14. [Observability & Operations](#14-observability--operations)
15. [Testing & Verification Strategy](#15-testing--verification-strategy)
16. [Trade-offs, Limits & Future Work](#16-trade-offs-limits--future-work)
17. [Glossary](#17-glossary)

---

## 1. Architecture at a Glance

Tomato Live is a concurrency-safe food-delivery order tracking platform. It combines:

- A **REST API** (Express 5, ESM JavaScript) for auth, orders, riders, payments, support and demo helpers.
- An **SSE gateway** for live order tracking (`snapshot`, `status`, `assignment`, `location`, `eta` events).
- **Asynchronous workers** (BullMQ on Redis) for dispatch, offer timeouts and periodic maintenance.
- **MongoDB 8 replica set** as the durable, transactional source of truth.
- **Redis** as the hot-path index, lock server, rate limiter, cache, Pub/Sub backbone and queue backend.
- A **React 19 + Vite 8 SPA** (`client/`) with a landing page and an interactive live-order demo.

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    B["Browser SPA<br/>React 19 · / and /demo"]
    SM["scripts/smoke.js"]
    SI["scripts/simulator.js"]
    T["Vitest + Supertest<br/>tests"]
  end

  subgraph NodeProc["Node.js service process (single process by default)"]
    API["Express 5 HTTP API + SSE gateway<br/>server/src/app.js"]
    MW["Middleware<br/>requestId · CORS · raw webhook · auth · Zod · rate limit · errors"]
    RT["Routes<br/>auth · eval · orders · tracking · riders · payments · support · web demo"]
    SVC["Services<br/>order · dispatch · location · tracking · eta · payment · support · eval"]
    WK["BullMQ Workers + Schedulers<br/>dispatch(10) · offer-timeout(5) · maintenance(5)"]
  end

  subgraph Data["Stateful infrastructure"]
    M[("MongoDB 8 replica set<br/>transactions · unique partial indexes · TTL")]
    R[("Redis 7.4+/8<br/>GEO · hashes · ZSETs · sets · Pub/Sub · BullMQ")]
  end

  B -->|"HTTPS REST + EventSource SSE"| API
  SM --> API
  SI --> API
  T --> API
  API --> MW --> RT --> SVC
  SVC -->|"transactions / atomic updates"| M
  SVC -->|"pipeline / Lua / GEO / Pub/Sub"| R
  SVC -->|"enqueue jobs"| R
  R -->|"consume queues"| WK
  WK --> M
  WK --> R
  R -. "order:track:<id> Pub/Sub" .-> API
  API -->|"HTML / JS / CSS"| B
```

### Request paths at a glance

| Path type | Flow |
|---|---|
| Synchronous REST write | Client → route middleware (auth, Zod, rate limit) → service → MongoDB transaction / Redis update → JSON response. Dispatch is **never** executed inline. |
| Payment webhook | Client → raw-body router (mounted before `express.json`) → HMAC verification → transaction → response. |
| Live tracking | Client `EventSource` → SSE route → per-stream Redis subscriber → snapshot + Pub/Sub events. |
| Dispatch | `POST /status {READY}` commits → enqueues BullMQ `dispatch` job → response returns → worker picks rider → creates one PENDING offer → delayed timeout job. |
| Rider location ping | Client → Redis pipeline (GEO, hash, heartbeat, sets) → throttled Pub/Sub publish → response. MongoDB is written later in batches by `loc-flusher`. |

---

## 2. Design Principles

1. **Durable truth in MongoDB, speed in Redis.** Orders, offers, assignments, idempotency records, webhook receipts and audit events are authoritative in MongoDB. Geo lookup, heartbeat freshness, locks, throttles, rate limits and surge prices are Redis hot-path structures.
2. **HTTP handlers never run dispatch logic.** Any state change that needs matching (`ACCEPTED → READY`) commits first, then enqueues a BullMQ job with a deterministic `jobId` and bounded cleanup options.
3. **Concurrency safety is layered, not assumed.**
   - Redis distributed lock prevents duplicate dispatch work per order.
   - MongoDB unique partial indexes enforce DB-level invariants (one PENDING offer per order, one ACTIVE assignment per order, unique idempotency key per user, unique webhook event id).
   - MongoDB multi-document transactions with `readConcern: majority` / `writeConcern: majority` and conditional filters enforce state transitions and rider capacity atomically.
4. **Every state change is auditable.** `OrderEvent` rows record status transitions, payment receipts, offer lifecycle, assignments, batching, offline rider notifications and dispatch diagnostics.
5. **Idempotency for money and retries.** Order creation is guarded by `Idempotency-Key`; payment webhooks and the demo-pay helper are guarded by unique event ids.
6. **Hot path stays small.** A rider location ping is a single Redis pipeline; only offline→online transitions touch MongoDB synchronously.
7. **Fail safe where possible.** Rate limiting fails open if Redis hiccups; SSE fan-out is best-effort while REST remains the source of truth; AI support falls back to deterministic tools if the LLM is unset, slow, malformed or ungrounded.
8. **One deployable unit, optionally split.** `npm start` runs API + SSE + workers + schedulers in one process. `RUN_API=false` (`npm run worker`) or `RUN_WORKERS=false` splits roles.
9. **Strict contracts.** Every non-2xx JSON response uses the same error envelope; OpenAPI 3.1 is served at `/docs` and `/docs/openapi.json`.

---

## 3. Repository & Code Map

```text
.
├── server/
│   ├── src/
│   │   ├── server.js            # Entrypoint: runtime + HTTP server + graceful shutdown
│   │   ├── runtime.js           # Boots config, Redis, MongoDB, queues, workers; closes all
│   │   ├── app.js               # Express app factory: middleware, docs, routes, SPA, errors
│   │   ├── db.js                # Mongoose connect + index init + replica-set assertion
│   │   ├── redis.js             # ioredis factory (maxRetriesPerRequest: null), waitForRedis
│   │   ├── queue.js             # BullMQ queues, queue names, bounded job defaults
│   │   ├── workers.js           # BullMQ workers + repeatable maintenance schedulers
│   │   ├── worker.js            # Dedicated worker entrypoint (sets RUN_API=false)
│   │   ├── errors.js            # AppError + factory helpers + asyncHandler
│   │   ├── config/env.js        # Zod-validated environment configuration
│   │   ├── docs/openapi.js      # Hand-written OpenAPI 3.1 spec (13 paths)
│   │   ├── middleware/
│   │   │   ├── requestId.js     # X-Request-Id propagation
│   │   │   ├── auth.js          # HS256 JWT sign/verify, DB-backed authenticate, requireRole
│   │   │   ├── validate.js      # Zod validation into req.valid + wrap()
│   │   │   ├── rateLimit.js     # Redis Lua sliding-window limiter (fail-open)
│   │   │   └── errorHandler.js  # Canonical error envelope + 404 handler
│   │   ├── routes/
│   │   │   ├── auth.routes.js       # /api/auth/register, /api/auth/login
│   │   │   ├── eval.routes.js       # /api/eval/actors
│   │   │   ├── orders.routes.js     # /api/orders (create, get, status)
│   │   │   ├── tracking.routes.js   # /api/orders/:id/track (SSE)
│   │   │   ├── riders.routes.js     # /api/riders/:id/(location|offers|accept)
│   │   │   ├── payments.routes.js   # /api/payments/webhook (raw body)
│   │   │   ├── support.routes.js    # /api/support/ask
│   │   │   └── webDemo.routes.js    # /api/web/demo/pay/:id (website helper)
│   │   ├── services/
│   │   │   ├── orderService.js      # Idempotent order creation, pricing, FSM transitions
│   │   │   ├── dispatchService.js   # Enqueue, lock, matching, offers, timeout, acceptOffer
│   │   │   ├── locationService.js   # Location ingest, SSE broadcast, flusher, sweeper, surge
│   │   │   ├── trackingService.js   # Pub/Sub publish helpers + OrderEvent recording
│   │   │   ├── etaService.js        # Dynamic ETA formula
│   │   │   ├── paymentService.js    # HMAC verification + webhook transaction
│   │   │   ├── supportService.js    # Deterministic tools + optional LLM tool calling
│   │   │   ├── evalService.js       # Synthetic actors seeder + Redis geo registration
│   │   │   └── orderView.js         # Canonical order JSON + tracking snapshot
│   │   ├── models/              # Mongoose schemas & indexes (9 collections)
│   │   └── utils/               # geo.js (haversine), geohash.js, ids.js (ObjectId, round2)
│   └── tests/                   # Vitest + Supertest suites (10 files, 85 tests)
├── client/                      # React 19 + Vite 8 SPA (landing page + interactive demo)
├── scripts/
│   ├── smoke.js                 # Live 20-check end-to-end HTTP smoke test
│   ├── simulator.js             # Real-HTTP load simulator with invariant audit
│   └── local-services.js        # Docker-free local Redis + MongoDB replica-set manager
├── docker-compose.yml           # mongo:8.0 (rs0) + redis:7.4-alpine (noeviction, AOF)
├── render.yaml                  # Render Blueprint for backend web service
├── vercel.json / client/vercel.json
├── .env.example / client/.env.example
└── README.md / ARCHITECTURE.md / PRD.md / LICENSE
```

### Layering rules

- **Routes** only parse/validate input, enforce auth/rate limits, call one or more services, and shape the HTTP response.
- **Services** own business rules, transactions, Redis interactions and side effects.
- **Models** define schemas and indexes only (no business methods).
- **Utils** are stateless helpers (geo math, ID validation, rounding).
- **Runtime context (`ctx`)** carries `config`, `redis`, `queueConn`, `queues`, `workerState` through every route/service factory, which makes testing with isolated databases/prefixes easy.

---

## 4. Runtime & Boot Lifecycle

### 4.1 Configuration (`server/src/config/env.js`)

Configuration is read from `process.env` (via `dotenv/config`) and validated with Zod at boot. Invalid values throw **before** any port is opened. Explicit camelCase overrides are merged last and are used by tests and app factories.

Key configuration areas:

| Area | Variables (defaults) |
|---|---|
| Runtime | `PORT` (4000), `NODE_ENV` (development), `RUN_API` (true), `RUN_WORKERS` (true), `QUEUE_PREFIX` (tomato) |
| Data stores | `MONGODB_URI` (local `tomato_live?replicaSet=rs0`), `REDIS_URL` (local `redis://localhost:6379`) |
| Auth | `JWT_SECRET` (required, min 16 chars), `JWT_EXPIRES_IN` (24h) |
| Eval / demo | `ENABLE_EVAL_ACTORS` (false) |
| Payments | `PAYMENT_WEBHOOK_SECRET` (HMAC signing secret; set in `.env`/deployment config), `WEBHOOK_TOLERANCE_SECONDS` (300) |
| Dispatch & pricing | `OFFER_TIMEOUT_SECONDS` (30), `RIDER_OFFLINE_SECONDS` (60), `DISPATCH_RADII_KM` (2,4,8,15), `DISPATCH_MAX_RETRIES` (10), `DELIVERY_FEE` (2.99), `BASE_SPEED_KMH` (25), `DEFAULT_RIDER_CAPACITY` (2), `BATCH_RESTAURANT_RADIUS_KM` (1.0), `BATCH_DETOUR_KM` (2.0), `SURGE_MAX_MULTIPLIER` (2.0) |
| Background loops | `SURGE_CALC_INTERVAL_MS` (10000), `LOC_FLUSH_INTERVAL_MS` (10000), `OFFLINE_SWEEP_INTERVAL_MS` (10000), `SSE_KEEPALIVE_MS` (15000), `SSE_LOCATION_THROTTLE_MS` (2000), `TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS` (900) |
| Rate limits | `RATE_LIMIT_ENABLED` (true), `RATE_LIMIT_ORDERS_PER_MIN` (60), `RATE_LIMIT_SUPPORT_PER_MIN` (10), `RATE_LIMIT_AUTH_PER_MIN` (20), `RATE_LIMIT_LOCATION_PER_MIN` (300), `RATE_LIMIT_WINDOW_MS` (60000) |
| AI support | `LLM_API_BASE_URL` (Groq OpenAI-compatible endpoint), `LLM_API_KEY` (empty → deterministic only), `LLM_MODEL` (`openai/gpt-oss-20b`), `LLM_TIMEOUT_MS` (8000) |

### 4.2 Boot sequence (`createRuntime` → `main`)

```mermaid
sequenceDiagram
  participant P as Process (server.js)
  participant C as loadConfig
  participant R as Redis
  participant M as MongoDB
  participant Q as BullMQ queues
  participant W as Workers
  participant H as HTTP server

  P->>C: parse & validate process.env (Zod)
  C-->>P: typed config
  P->>R: createRedis(config.redisUrl) + waitForRedis (15s timeout, PING)
  P->>M: mongoose.connect(uri, serverSelectionTimeoutMS 15s)
  P->>M: model.init() for all models (indexes + TTLs built)
  P->>M: admin.command({ hello: 1 }) → require replica set (setName)
  P->>Q: createQueueConnection + waitForRedis
  P->>Q: createQueues(dispatch, offerTimeout, maintenance)
  alt startWorkers (RUN_WORKERS)
    P->>W: create 3 Workers + waitUntilReady()
    P->>W: upsertJobScheduler for loc-flusher, offline-sweeper, surge-calc
    W-->>P: workerState.running = true
  end
  alt config.runApi (RUN_API)
    P->>H: buildApp(ctx) + listen(PORT)
    H-->>P: "listening on http://localhost:<PORT>"
  else worker-only
    P-->>P: log "worker-only process running"
  end
```

Important details:

- **Redis first, then MongoDB.** `createRuntime` waits for Redis before connecting Mongo and queues; `maxRetriesPerRequest: null` is set on **every** ioredis client so BullMQ blocking commands never fail fast on transient reconnects.
- **Indexes are awaited at boot.** `connectDb()` calls `model.init()` for every model, ensuring unique/partial/TTL indexes exist before traffic arrives — they are part of the correctness story, not just performance.
- **Replica set is mandatory.** `assertReplicaSet()` throws a clear diagnostic if `hello.setName` is missing, because transactions are required for correctness.
- **Startup failure** in `main()` logs the fatal error and exits with code 1.
- **`npm run worker`** (`server/src/worker.js`) sets `RUN_API=false` and imports `server.js`: it runs only workers + schedulers.

### 4.3 Graceful shutdown

`SIGTERM` / `SIGINT` trigger a single shutdown sequence (guarded by `shuttingDown`):

1. `server.close()` stops accepting connections; after 1.5 s, `server.closeAllConnections()` force-closes keep-alive/SSE sockets.
2. `closeRuntime(ctx)`:
   - `stopBackgroundWorkers` sets `workerState.running = false`, closes all BullMQ workers, then quits/closes their Redis connections.
   - Closes each BullMQ queue.
   - Quits queue Redis connection, then main Redis connection.
   - Disconnects Mongoose.
3. `process.exit(0)`.

### 4.4 Process topologies

| Mode | How | Behavior |
|---|---|---|
| **Single service (default)** | `RUN_API=true`, `RUN_WORKERS=true` (`npm start`) | API + SSE + all workers + schedulers in one process. Render Blueprint uses this. `/healthz` returns 200. |
| **API only** | `RUN_API=true`, `RUN_WORKERS=false` | Serves HTTP + SSE, no workers. `/healthz` only inspects this process's `workerState.running`, so it reports `workers:false` and **503 degraded** by design; use a worker-aware probe when splitting roles. |
| **Worker only** | `RUN_API=false` (`npm run worker`) | Workers + schedulers only; no HTTP listener; no `/healthz` to probe. |
| **Split horizontally** | Run API and worker processes separately with the same `MONGODB_URI`, `REDIS_URL`, `QUEUE_PREFIX` | Workers are stateless competitors on the same BullMQ queues; SSE subscribers can attach to any API instance because Pub/Sub is shared via Redis. |

### 4.5 Local runtime management

- **Docker Compose** (`docker-compose.yml`): `mongo:8.0` with `--replSet rs0` (single-node replica set initiated by healthcheck) and `redis:7.4-alpine` with `--appendonly yes --maxmemory-policy noeviction`.
- **Docker-free helper** (`scripts/local-services.js`): `npm run local:up` / `local:status` / `local:down`. It creates `.env` from `.env.example` with a random `JWT_SECRET` if missing, starts a local `redis-server` and `mongod` (from PATH, standard install dirs or portable `.local/tools/`), boots the replica set, stores data/logs under `.local/`, and only stops processes it started itself (tracked in `.local/pids.json`).

---

## 5. HTTP Middleware Pipeline

`buildApp(ctx)` assembles middleware in a strict order. Ordering is functionally significant — especially the payment webhook.

```text
Request
  │
  ├─ 1. disable('x-powered-by') · trust proxy = 1
  ├─ 2. requestIdMiddleware      → req.id (inbound X-Request-Id trimmed to 128 chars, else UUID)
  │                                 response header X-Request-Id echoed
  ├─ 3. cors()                   → wildcard CORS (GET/HEAD/PUT/PATCH/POST/DELETE)
  ├─ 4. /api/payments router     → express.raw({ type: () => true, limit: '1mb' })  ← BEFORE JSON parser
  ├─ 5. Docs: /docs/openapi.json · /openapi.json (302) · /docs · /docs/ · /docs assets
  ├─ 6. express.json({ limit: '1mb' })
  ├─ 7. GET /healthz
  ├─ 8. API routers:
  │       /api/auth      auth.routes
  │       /api/eval      eval.routes
  │       /api/orders    tracking.routes (SSE)   ← mounted first
  │       /api/orders    orders.routes
  │       /api/riders    riders.routes
  │       /api/support   support.routes
  │       /api/web/demo  webDemo.routes
  ├─ 9. Website: if client/dist/index.html exists → static assets (maxAge 1h)
  │       GET / → index.html, else 302 /docs
  │       SPA history fallback for extension-less GET/HEAD paths
  │       excluding /api, /docs, /healthz, /openapi.json
  ├─ 10. notFoundHandler  → 404 NOT_FOUND envelope
  └─ 11. errorHandler     → canonical error envelope (or closes SSE stream)
```

### 5.1 Health endpoint

`GET /healthz` performs live checks on every call:

| Component | Check | Healthy value |
|---|---|---|
| MongoDB | `mongoose.connection.readyState === 1` | `mongo: "connected"` |
| Redis | `ctx.redis.ping() === "PONG"` | `redis: "ready"` |
| Workers | `ctx.workerState?.running` | `workers: true` |

Returns **200** `{ "status": "ok", "mongo": "connected", "redis": "ready", "workers": true }` when all three pass, otherwise **503** with `status: "degraded"` and the failing component values. Render Blueprint and the local scripts use this as the health check path.

### 5.2 Authentication & authorization

- **JWT:** HS256 only (`JWT_ALGORITHM = 'HS256'`), signed with `JWT_SECRET`, claims `role` plus `sub` (user ObjectId), `iat`, `exp` (`JWT_EXPIRES_IN`, default 24h).
- **`authenticate(ctx, { allowQueryToken })`** extracts a token from `Authorization: Bearer <token>`, or `?token=<jwt>` when allowed (used only by SSE because browser `EventSource` cannot set headers). It verifies the token, validates `sub` as an ObjectId, then loads the fresh user from MongoDB. Roles, capacity, `restaurantId`, `isOnline` and `activeOrderCount` are therefore never stale. Failures: `401 UNAUTHORIZED` (missing), `401 INVALID_TOKEN` (invalid/expired/deleted user).
- **`requireRole(...roles)`** gates routes after authentication.
- **Ownership checks** are done in services/routes:
  - Customers: orders where `customerId === user.id`; support questions only about their own orders; demo pay only for their own orders.
  - Restaurants: orders where `order.restaurantId === user.restaurantId`.
  - Riders: only `order.assignedRiderId === user.id` can view or transition; location/offers/accept only for `req.params.id === user.id` (or admin).
  - Admins: unrestricted order access, admin-only cancellation from `PICKED_UP`, and can access rider resources.

### 5.3 Validation

- Zod schemas validate `params`, `query` and `body`. Parsed output is stored on `req.valid.*`; Express 5 getters are never mutated.
- ObjectIds are validated with a 24-hex regex before hitting Mongoose, preventing `CastError` 500s.
- Validation failures and Mongoose `CastError`/`ValidationError` become `400 VALIDATION_ERROR` with structured `details`.
- Invalid JSON → `400 INVALID_JSON`; body > 1 MB → `413 PAYLOAD_TOO_LARGE`.

### 5.4 Rate limiting

Redis-backed sliding-window log implemented in one Lua script:

```lua
-- KEYS[1] = ratelimit:<prefix>:<bucket>:<identity>
-- ARGV = now(ms), window(ms), limit, unique member "<now>:<uuid>"
ZREMRANGEBYSCORE key -inf (now - window)
count = ZCARD key
if count < limit then ZADD key now member; PEXPIRE key window+1000; return {1, limit-count-1, 0}
else return {0, 0, retryAfterSeconds}
```

- Buckets and defaults: auth register (`auth:register`) and login (`auth:login`) **20/min per IP**; order creation (`orders:create`) **60/min per user**; support ask (`support:ask`) **10/min per user**; rider location (`riders:location`) **300/min per rider**. Bucket names are scoped by `QUEUE_PREFIX` in the Redis key.
- Responses include `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; rejected requests get `429 RATE_LIMITED` with `details.retry_after_seconds` and `Retry-After`.
- **Fail-open:** if the Redis script errors, the request proceeds (rate limiting must never take the API down).

### 5.5 Canonical error envelope

Every non-2xx JSON response has exactly this shape:

```json
{
  "error": {
    "code": "MACHINE_READABLE_CODE",
    "message": "Human readable explanation",
    "details": null,
    "request_id": "uuid-or-inbound-request-id"
  }
}
```

`errorHandler` maps:

| Source | Status | Code |
|---|---|---|
| `AppError` | its status | its code |
| `ZodError` | 400 | `VALIDATION_ERROR` |
| Mongoose `CastError` | 400 | `VALIDATION_ERROR` |
| Mongoose `ValidationError` | 400 | `VALIDATION_ERROR` |
| Duplicate key (`11000`) | 409 | `CONFLICT` (services often map specific ones first) |
| JSON parse error | 400 | `INVALID_JSON` |
| `entity.too.large` | 413 | `PAYLOAD_TOO_LARGE` |
| Exposed 400 HTTP error | 400 | `BAD_REQUEST` |
| Unknown | 500 | `INTERNAL_ERROR` (logged, never leaks stack) |

If headers were already sent (for example an SSE stream), the handler simply ends the response.

---

## 6. Data Architecture

### 6.1 MongoDB collections & indexes

| Collection | Purpose | Key fields | Indexes / invariants |
|---|---|---|---|
| **users** | Customers, restaurants (owners), riders, admins | `email` (unique, lowercase), `passwordHash` (bcrypt), `role` enum, `name`, `capacity` (rider, default 2), `isOnline`, `activeOrderCount`, `activeOrderIds[]`, `lastLocation` embedded, `restaurantId` (for restaurant-role users) | unique `email`; `role`; `isOnline`; `restaurantId`. Rider capacity invariant enforced via conditional updates, never negative. |
| **restaurants** | Restaurant profile + menu | `name`, `ownerId`, GeoJSON `location` (`Point`), `address`, `menu[{name, price}]` | `location: 2dsphere`; `ownerId` |
| **orders** | Order aggregate & lifecycle | `customerId`, `restaurantId`, `items[{name, price, qty}]`, `subtotal`, `deliveryFee`, `surgeMultiplier`, `total`, `status`, `paymentStatus`, `assignedRiderId`, `assignedAt`, `batchGroupId`, `dropoff{lat,lng,text}`, `excludedRiderIds[]`, `dispatchAttempt`, lifecycle timestamps, `cancelReason` | `customerId`, `restaurantId`, `status`, `paymentStatus`, `assignedRiderId`, `batchGroupId`; compound `{status, assignedRiderId}`, `{restaurantId, createdAt:-1}` |
| **order_events** | Append-only audit trail per order | `orderId`, `type`, `from`, `to`, `actorId`, `actorRole`, `reason`, `metadata`, `createdAt` | `{orderId:1, createdAt:1}`; `orderId` |
| **offers** | Delivery offers to riders | `orderId`, `riderId`, `restaurantId`, `status` (`PENDING/ACCEPTED/EXPIRED/CANCELLED`), `expiresAt`, `respondedAt`, `batched`, `distanceKm`, `attempt` | **Unique partial index** `{orderId:1}` where `status:'PENDING'` (`uniq_pending_offer_per_order`); `{riderId,status,expiresAt}`; `{status,expiresAt}` |
| **dispatch_assignments** | One ACTIVE assignment per order/rider pair | `orderId`, `riderId`, `offerId`, `status` (`ACTIVE/RELEASED`), `assignedAt`, `releasedAt` | **Unique partial index** `{orderId:1}` where `status:'ACTIVE'` (`uniq_active_assignment_per_order`); indexes on `orderId`, `riderId`, `status` |
| **idempotency_keys** | Order-creation idempotency & canonical response replay | `key`, `userId`, `requestHash`, `status` (`IN_PROGRESS/COMPLETED`), `statusCode`, `responseBody`, `orderId`, `createdAt` | **Unique** `{key:1,userId:1}` (`uniq_idem_key_user`); TTL 24h on `createdAt` (`ttl_idem_24h`) |
| **processed_webhook_events** | Payment webhook deduplication | `eventId` (unique), `type`, `orderId`, `amount`, `processedAt` | unique `eventId` |
| **rider_location_logs** | Sampled route history | `riderId`, GeoJSON `location`, `lat`, `lng`, `heading`, `speedKmh`, `recordedAt` | `location: 2dsphere`; `riderId`; TTL 7 days on `recordedAt` (`ttl_location_logs_7d`) |

### 6.2 Order status & payment enums

- **Order status:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`. `DELIVERED` and `CANCELLED` are terminal.
- **Payment status:** `PENDING → PAID`.
- **Offer status:** `PENDING → ACCEPTED | EXPIRED | CANCELLED`.
- **Assignment status:** `ACTIVE → RELEASED`.

> **Important subtlety:** accepting an offer does **not** change the order status from `READY`. It sets `assignedRiderId` / `assignedAt` and creates an `ACTIVE` assignment while the order remains `READY` until the rider marks `PICKED_UP`. `READY + assignedRiderId` is the "rider on the way to pickup" state.

### 6.3 Canonical order representation (`orderView.js`)

`buildOrderView(ctx, order, opts)` produces the API shape used by `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, idempotent replays and SSE snapshots:

- Top-level `id` (string), `status`, `total`.
- `customer_id`, `restaurant_id`, `payment_status`, `items`, `subtotal`, `delivery_fee`, `surge_multiplier`, `total`.
- Assignment: `assigned_rider_id`, `assigned_at`, `batch_group_id`.
- Delivery: `dropoff` and alias `delivery_address`.
- Live view: `eta_seconds`, `eta_iso`, `distance_km`, `rider_location` (from Redis hot path, DB fallback).
- Lifecycle: `dispatch_attempt`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`, `paid_at`, `cancel_reason`.
- Audit: `events[]` sorted by `createdAt` (omitted for the lightweight SSE `snapshot`).

The tracking snapshot (`buildTrackingSnapshot`) is the same view with `includeEvents:false`.

### 6.4 Dual-store ownership

| Concern | Source of truth | Derived / hot-path copy |
|---|---|---|
| Order status, payment, rider assignment, batch group | MongoDB `orders` + audit in `order_events` | Published via SSE Pub/Sub; cached rider active set in Redis (`rider:active:<id>`) for fan-out only |
| Offers & expiry | MongoDB `offers` (unique PENDING index) | Delayed BullMQ `offer-timeout` job |
| Rider capacity / online flag | MongoDB `users.activeOrderCount`, `capacity`, `isOnline` | `riders:online`, `riders:last_seen`, `rider:meta:<id>` |
| Rider location | Redis hot path during pings; MongoDB `users.lastLocation` updated by batch flusher and `rider_location_logs` sampled | `GET /api/orders/:id` reads Redis first, falls back to `users.lastLocation` |
| Geo search index | Redis GEO `riders:geo` | MongoDB `restaurants.location` is only for restaurant coordinates |
| Idempotency & webhook dedup | MongoDB unique collections | — |
| Locks, throttles, rate limits, surge | Redis (ephemeral) | — |

---

## 7. Redis Hot Path & Key Map

| Key / channel | Type | Written by | Read / used by | Lifetime / notes |
|---|---|---|---|---|
| `riders:geo` | GEO | `ingestLocation`, `seedEvalActors` | `GEOSEARCH` in dispatch | Rider location index (member = riderId) |
| `riders:last_seen` | ZSET (score = epoch ms) | `ingestLocation`, `seedEvalActors` | candidate freshness check, offline sweeper, support heartbeat age | Stale entries evicted by sweeper |
| `riders:online` | SET | `ingestLocation`, `seedEvalActors` | surge calculator | Cleaned by sweeper |
| `riders:dirty` | SET | `ingestLocation`, `seedEvalActors` | `loc-flusher` (`SPOP`) | Dirty rider ids awaiting MongoDB flush |
| `rider:meta:<riderId>` | HASH (`lat,lng,heading,speed,updatedAt`) | `ingestLocation`, `seedEvalActors` | `getRiderLocation`, candidate/ETA/surge reads, flusher | Hot-path location cache; deleted when offline |
| `rider:active:<riderId>` | SET (orderIds) | `acceptOffer` (`SADD`), status change (`SREM`) | `broadcastRiderLocation` for active orders | Best-effort cache; DB remains authoritative |
| `surge:zone:<geohash5>` | STRING | `computeSurge` every 10s | `getZoneSurge` (order pricing & dispatch radius choice) | `EX 120` seconds |
| `lock:dispatch:<orderId>` | STRING token | `acquireDispatchLock` | Dispatch worker | `PX 5000` + NX; released via compare-and-delete Lua |
| `sse:loc:throttle:<orderId>` | STRING | `broadcastRiderLocation` | Same function | `PX SSE_LOCATION_THROTTLE_MS` (default 2000), NX |
| `ratelimit:<prefix>:<bucket>:<identity>` | ZSET | `rateLimit` Lua | `rateLimit` Lua | `PEXPIRE window+1000`; sliding window |
| `order:track:<orderId>` | Pub/Sub channel | `publishOrderEvent` | SSE route subscribers | Fan-out event payloads `{event,data,published_at}` |
| `rider:events:<riderId>` | Pub/Sub channel | `publishRiderEvent` (`offer_created`) | Rider clients (future / external subscribers) | Not consumed by current SSE route (order channel is used by the demo) |
| `<prefix>-dispatch`, `<prefix>-offer-timeout`, `<prefix>-maintenance` | BullMQ | `enqueueDispatch`, `runDispatch`, workers | Workers | `prefix = QUEUE_PREFIX` (default `tomato`); BullMQ keys in Redis |

### 7.1 Location ingest (hot path)

`POST /api/riders/:id/location` → `ingestLocation(ctx, riderId, payload)`:

1. Builds **one Redis pipeline**:
   - `GEOADD riders:geo lng lat riderId`
   - `HSET rider:meta:<id> lat lng heading speed updatedAt`
   - `ZADD riders:last_seen nowMs riderId`
   - `SADD riders:dirty riderId`
   - `SADD riders:online riderId`
2. If `SADD riders:online` returned 1 (offline→online transition), performs a single conditional `User.updateOne({_id, isOnline:false}, {$set:{isOnline:true}})`.
3. Calls `broadcastRiderLocation`:
   - Reads `rider:active:<id>` members, loads matching orders with `assignedRiderId = riderId` and status `READY` or `PICKED_UP`.
   - Per order, acquires the Redis throttle key (`SET sse:loc:throttle:<orderId> 1 PX throttleMs NX`); skips if throttled.
   - Loads the restaurant and computes ETA; publishes `location` and `eta` events to `order:track:<orderId>`.
4. Returns normalized location JSON; **no MongoDB location write per ping**.

### 7.2 Batch flusher (`loc-flusher` maintenance job)

Runs every `LOC_FLUSH_INTERVAL_MS` (default 10 s):

1. Up to 5 batches × up to 500 riders: `SPOP riders:dirty batchSize`.
2. Pipeline `HGETALL rider:meta:<id>` for the batch.
3. One unordered `User.bulkWrite` setting embedded `lastLocation` per rider.
4. `RiderLocationLog.insertMany` with GeoJSON points and `recordedAt = now` (TTL index deletes after 7 days).

### 7.3 Offline sweeper (`offline-sweeper` maintenance job)

Runs every `OFFLINE_SWEEP_INTERVAL_MS` (default 10 s; README/demo treats 60 s as offline threshold via `RIDER_OFFLINE_SECONDS=60`):

1. Finds stale riders: `ZRANGEBYSCORE riders:last_seen -inf (now - riderOfflineMs) LIMIT 0 500`.
2. For each, executes `REMOVE_STALE_LUA` atomically: only if the ZSET score is still ≤ cutoff, removes the rider from `last_seen`, `geo`, `online` and deletes `rider:meta:<id>`. This prevents deleting a rider who just sent a fresh 5 s ping while the sweeper was running.
3. `User.updateMany({_id: {$in: removed}, isOnline: true}, {$set: {isOnline: false}})`.
4. **Pending offers** held by removed riders:
   - Conditionally `PENDING → EXPIRED`.
   - Adds rider to `excludedRiderIds` on the order (if still `READY` and unassigned).
   - Records `OrderEvent` `OFFER_EXPIRED` with reason `RIDER_OFFLINE`.
   - Publishes `offer_expired` on the order tracking channel.
   - Removes the delayed timeout job if present, then enqueues a re-dispatch job (`dispatch-<orderId>-offline-<offerId>`) with `attempt + 1`.
5. **Already-assigned orders** (`READY` or `PICKED_UP`) whose rider went offline:
   - Records `OrderEvent` `RIDER_OFFLINE`.
   - Publishes `rider_offline` on the order channel.
   - **Never silently unassigns** after assignment/pickup; a human/support flow is expected to resolve it.

### 7.4 Surge pricing (`surge-calc` maintenance job)

Runs every `SURGE_CALC_INTERVAL_MS` (default 10 s):

- **Demand per zone:** active orders (`PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`) counted by the **geohash5 cell of their restaurant**.
- **Supply per zone:** online riders from `riders:online` with a fresh heartbeat (`lastSeen >= now - riderOfflineMs`), counted by the **geohash5 cell of their last Redis location**.
- **Multiplier:** `clamp(1 + (demand / max(supply, 1) - 1) * 0.25, 1.0, SURGE_MAX_MULTIPLIER)` rounded to 2 decimals; stored as `surge:zone:<zone>` with `EX 120`.
- Used in two places:
  - **Pricing:** `total = round2(subtotal * surgeMultiplier + deliveryFee)` at order creation (snapshot at creation time).
  - **Dispatch (B2):** when zone surge `> 1.05` and more than one radius is configured, the first (smallest) radius is skipped — `radii = DISPATCH_RADII_KM.slice(1)` — widening search sooner.

### 7.5 Redis Lua scripts

| Script | Location | Purpose |
|---|---|---|
| Sliding-window limiter | `middleware/rateLimit.js` | Atomic prune/count/add + TTL, returns allowed/remaining/retryAfter |
| Dispatch lock release | `services/dispatchService.js` | Delete lock key only if token matches (prevents releasing someone else's lock) |
| Stale rider eviction | `services/locationService.js` | Remove stale rider from 4 Redis keys only if heartbeat still stale at execution time |

---

## 8. Background Jobs (BullMQ)

### 8.1 Queues

| Queue name | Job name(s) | Payload | Options | Worker concurrency |
|---|---|---|---|---|
| `<prefix>-dispatch` | `dispatch` | `{ orderId, attempt }` | `attempts: 3`, exponential backoff 500 ms, `delay`, deterministic `jobId` | 10 |
| `<prefix>-offer-timeout` | `offer-timeout` | `{ offerId, orderId }` | `attempts: 1`, `delay: OFFER_TIMEOUT_MS` (30 s), `jobId: offer-timeout-<offerId>` | 5 |
| `<prefix>-maintenance` | `loc-flusher`, `offline-sweeper`, `surge-calc` | `{}` | Repeatable via `upsertJobScheduler`, `attempts: 1` | 5 |

- `QUEUE_PREFIX` defaults to `tomato`; queue names use `-` (BullMQ names cannot contain `:`): e.g. `tomato-dispatch`, `tomato-offer-timeout`, `tomato-maintenance`.
- **Bounded cleanup** (`BOUNDED_JOB_OPTS`) applies as queue default and per-job:
  - `removeOnComplete: { age: 3600, count: 1000 }`
  - `removeOnFail: { age: 86400, count: 1000 }`
  This keeps completed/failed jobs from exhausting free-tier Redis RAM.
- Every worker creates a **dedicated Redis connection** with `maxRetriesPerRequest: null`; workers log `error` and `failed` events unless `NODE_ENV=test`.

### 8.2 Schedulers

`startBackgroundWorkers(ctx)` calls `ctx.queues.maintenance.upsertJobScheduler(...)` for:

| Scheduler ID | Job | Every |
|---|---|---|
| `<prefix>-loc-flusher` | `loc-flusher` → `flushDirtyLocations` | `LOC_FLUSH_INTERVAL_MS` (10 s) |
| `<prefix>-offline-sweeper` | `offline-sweeper` → `sweepOfflineRiders` | `OFFLINE_SWEEP_INTERVAL_MS` (10 s) |
| `<prefix>-surge-calc` | `surge-calc` → `computeSurge` | `SURGE_CALC_INTERVAL_MS` (10 s) |

`runMaintenanceJob` switches on `job.name`; unknown names throw.

### 8.3 Dispatch job IDs

| Trigger | Job ID |
|---|---|
| `ACCEPTED → READY` transition / first dispatch | `dispatch-<orderId>-0` (default `dispatch-<orderId>-<attempt>`) |
| No rider found retry | `dispatch-<orderId>-<attempt+1>` via `enqueueDispatch` |
| Offer timeout (`runOfferTimeout`) | `dispatch-<orderId>-timeout-<offerId>` |
| Rider offline sweeper | `dispatch-<orderId>-offline-<offerId>` |

Deterministic IDs give natural deduplication inside BullMQ while the dispatch lock + DB checks protect against races anyway.

---

## 9. Domain Workflows

### 9.1 Actors, auth and eval seeding

**Registration** `POST /api/auth/register` (rate limit 20/min/IP):

- Validates `email`, `password` (6–200), `role` (`customer|restaurant|rider|admin`), optional `name`, optional `capacity` (1–20 for riders).
- Checks duplicate email (and catches unique-index `11000`) → `409 EMAIL_ALREADY_EXISTS`.
- Hashes password with bcrypt cost 10. Riders get `capacity ?? DEFAULT_RIDER_CAPACITY`; other roles capacity 0.
- Returns `201 { user: { id, role, email }, token }`.

**Login** `POST /api/auth/login`: bcrypt compare → `200` with same shape, or `401 INVALID_CREDENTIALS`.

**Eval actors** `POST /api/eval/actors`:

- Gated by `ENABLE_EVAL_ACTORS`: when false, returns `404 NOT_FOUND` in the canonical envelope.
- Body defaults: `riders:1`, `restaurants:1`, `customers:1`; max 500 / 200 / 1000; optional `near {lat,lng}` (default Bengaluru `12.9716, 77.5946`); optional `rider_capacity`.
- Generates actors with random 50–400 m offsets around `near` and one shared bcrypt hash for speed.
- Riders are created **online** (`isOnline: true`, capacity, `lastLocation`) and hot-indexed in Redis in one pipeline: `GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:meta:<id>`, `SADD riders:online`, `SADD riders:dirty`.
- Restaurant users get a linked `Restaurant` document with default menu (`Margherita Pizza 299`, `Garlic Bread 149`, `Tomato Pasta 249`, `Coke 60`).
- Returns `201 { riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}] }`. Tokens are fully usable HS256 JWTs.

### 9.2 Order creation, pricing & idempotency

**Endpoint:** `POST /api/orders` — `authenticate`, `requireRole('customer','admin')`, rate limit 60/min per user, `Idempotency-Key` required, Zod body validation.

Request body:

```json
{
  "restaurant_id": "24-hex ObjectId",
  "items": [{ "name": "Margherita Pizza", "price": 299, "qty": 2 }],
  "dropoff": { "lat": 12.97, "lng": 77.60, "text": "Home" },
  "delivery_address": { "lat": 12.97, "lng": 77.60, "text": "Home" }
}
```

- `items[].price` is optional; if omitted, server looks up the restaurant menu by trimmed case-insensitive name, falling back to `0`. `qty` defaults to 1. `subtotal = round2(Σ price × qty)`.
- Dropoff coordinates come from `delivery_address` if both lat/lng valid, else `dropoff`, else graceful fallback `offsetLatLng(restaurantLoc, 3 km, π/4)`.
- Surge is read from `surge:zone:<geohash5(restaurant)>` (default 1, clamped to `SURGE_MAX_MULTIPLIER`); `deliveryFee` from config; `total = round2(subtotal * surge + deliveryFee)`.
- Everything is computed **server-side**, never trusted from the client.

```mermaid
sequenceDiagram
  participant C as Client
  participant O as orderService
  participant ID as IdempotencyKey
  participant DB as MongoDB txn
  participant V as buildOrderView

  C->>O: POST /api/orders + Idempotency-Key + body
  O->>O: stableStringify(body) → SHA-256 requestHash
  O->>ID: findOne({key, userId})
  alt existing record
    ID-->>O: record
    O->>O: hash mismatch? → 409 IDEMPOTENCY_CONFLICT
    O->>O: COMPLETED + stored response? → 200 replay (+X-Idempotent-Replay)
    O->>O: IN_PROGRESS? poll up to 15s; recover finalize if orderId exists
  else no record
    O->>ID: create({key,userId,requestHash,status:IN_PROGRESS})  (unique index)
    alt duplicate key race (11000)
      O->>O: resolveExisting(...) or 409 IDEMPOTENCY_IN_PROGRESS
    end
  end
  O->>DB: transaction: create Order PLACED/PENDING + ORDER_PLACED event + set IdempotencyKey.orderId
  DB-->>O: committed
  O->>V: buildOrderView(order)
  O->>ID: atomic findOneAndUpdate({_id, responseBody:null}) → store canonical body, COMPLETED, 201
  O-->>C: 201 body (first) or 200 stored body (replay)
```

Idempotency details:

- The idempotency record is keyed by `(key, userId)`, TTL 24 h.
- `requestHash` uses `stableStringify` (sorted object keys) + SHA-256, so semantically identical payloads hash identically regardless of key order.
- Concurrent identical requests: one wins `IdempotencyKey.create`; losers see `11000`, poll up to 15 s every 30 ms, and return the **same stored JSON** with `200` and header `X-Idempotent-Replay: true`.
- Recovery: if a record is `IN_PROGRESS` with an `orderId` for >1.5 s (owner died after commit), the waiter finalizes and stores the canonical response.
- Only one writer stores `responseBody` (`findOneAndUpdate({_id, responseBody:null})`), so every replay gets byte-identical JSON.
- Reusing a key with a different payload → `409 IDEMPOTENCY_CONFLICT`.
- If the transaction fails before commit, the `IN_PROGRESS` reservation is deleted (unless committed) so the client can retry.
- Transaction uses `readConcern: majority`, `writeConcern: majority`; transient transaction errors map to `409 CONCURRENT_MODIFICATION`.

### 9.3 Payment webhook & atomic `PLACED → ACCEPTED`

**Endpoint:** `POST /api/payments/webhook` — mounted **before** `express.json()` with `express.raw({ type: () => true, limit: '1mb' })`.

**Signature format:** `X-Signature: t=<unix-seconds>,v1=<64-hex-hmac>[,v1=<another>...]`.

Verification steps (`verifyWebhookSignature`):

1. Raw body must be a `Buffer`; header must parse into `t` and at least one `v1` signature, else `401 INVALID_SIGNATURE`.
2. Signature candidates filtered to 64 hex chars; none → `401 INVALID_SIGNATURE` (format checked before timestamp freshness).
3. Timestamp tolerance: `|nowSec - t| > WEBHOOK_TOLERANCE_SECONDS` (default 300) → `401 WEBHOOK_TIMESTAMP_EXPIRED`.
4. Expected HMAC-SHA256 over `${t}.${rawBody}` (exact bytes) using `PAYMENT_WEBHOOK_SECRET`; compared against each candidate with `crypto.timingSafeEqual`; mismatch → `401 INVALID_SIGNATURE`.

Payload (Zod validated):

```json
{
  "id": "evt_...",
  "type": "payment.succeeded",
  "data": { "order_id": "<ObjectId>", "amount": 659.99 }
}
```

Processing:

1. Invalid JSON → `400 INVALID_JSON`; schema failure → `400 VALIDATION_ERROR`; type other than `payment.succeeded` → `400 UNSUPPORTED_EVENT_TYPE`.
2. Fast-path duplicate: `ProcessedWebhookEvent.findOne({eventId})` → `200 { received:true, duplicate:true }`.
3. Order must exist (`404 ORDER_NOT_FOUND`); `|amount - order.total| >= 0.01` → `400 AMOUNT_MISMATCH` (event id not consumed, so a corrected retry can succeed).
4. Transaction (`majority` read/write):
   - Reload order and re-check amount.
   - Insert `ProcessedWebhookEvent { eventId, type, orderId, amount, processedAt }` — unique `eventId` is the real dedup guard; a concurrent duplicate hits `11000` → returned as `200 duplicate`.
   - **If order is `PLACED`:** atomic `findOneAndUpdate({_id, status:'PLACED'})` sets `paymentStatus:'PAID'`, `paidAt`, `status:'ACCEPTED'`, `acceptedAt`; records `STATUS_CHANGED` (`PLACED → ACCEPTED`, actorRole `payment_provider`, reason `PAYMENT_SUCCEEDED`) and `PAYMENT_RECEIVED` audit events.
   - If order is already past `PLACED`: marks `PAID` if necessary and records `PAYMENT_RECEIVED` with `already_paid` / current status in metadata; **never regresses state**.
   - If the conditional `PLACED` update loses a race (`ORDER_STATE_MOVED`), the transaction retries/aborts → `409 CONCURRENT_MODIFICATION` or is retried by MongoDB.
5. Post-commit: compute ETA; if transitioned, publish `status` event; always publish `eta` event.

Response (`200`): `{ received:true, duplicate:false, event_id, order_id, status, payment_status }` (duplicate: `{ received:true, duplicate:true }`).

**Demo-pay helper:** `POST /api/web/demo/pay/:id` (gated by `ENABLE_EVAL_ACTORS`, authenticated, owner or admin):

- Paid order → `200 { received:true, duplicate:true, demo:true, order_id, status, payment_status:'PAID' }` (idempotent).
- `CANCELLED` / `DELIVERED` unpaid → `409 ORDER_NOT_PAYABLE`.
- Otherwise builds payload with deterministic `id: evt_demo_<orderId>`, signs it **server-side** with `PAYMENT_WEBHOOK_SECRET`, and invokes the real `processPaymentWebhook` pipeline. The webhook secret is never shipped to the browser.

### 9.4 Order state machine (FSM)

```mermaid
stateDiagram-v2
  [*] --> PLACED: POST /api/orders (customer/admin)
  PLACED --> ACCEPTED: payment webhook (PAID+ACCEPTED atomic) or POST /status (restaurant/admin, PAID required)
  PLACED --> CANCELLED: customer / restaurant / admin
  ACCEPTED --> READY: restaurant / admin (enqueue dispatch)
  ACCEPTED --> CANCELLED: customer / restaurant / admin
  READY --> PICKED_UP: assigned rider / admin (rider must be assigned)
  READY --> CANCELLED: restaurant / admin (releases rider, cancels offers)
  PICKED_UP --> DELIVERED: assigned rider / admin (releases rider)
  PICKED_UP --> CANCELLED: admin only (releases rider)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

| From | To | Allowed roles | Extra gates | Side effects |
|---|---|---|---|---|
| `PLACED` | `ACCEPTED` | `restaurant`, `admin` via `/status` | `paymentStatus === 'PAID'`, else `409 PAYMENT_REQUIRED` | `acceptedAt`. (Payment webhook transitions it automatically when `PLACED`.) |
| `PLACED` | `CANCELLED` | `customer`, `restaurant`, `admin` | ownership | `cancelledAt`, `cancelReason`, pending offers cancelled |
| `ACCEPTED` | `READY` | `restaurant`, `admin` | restaurant owns order | `readyAt`, `dispatchAttempt = 0`, **post-commit enqueue dispatch job** |
| `ACCEPTED` | `CANCELLED` | `customer`, `restaurant`, `admin` | ownership | `cancelledAt`, `cancelReason`, pending offers cancelled |
| `READY` | `PICKED_UP` | `rider`, `admin` | rider must be `assignedRiderId`; conditional filter requires `assignedRiderId != null` (`409 NO_RIDER_ASSIGNED` earlier) | `pickedUpAt` |
| `READY` | `CANCELLED` | `restaurant`, `admin` | — | cancels pending offers; releases assigned rider (`activeOrderCount -1`, `ACTIVE → RELEASED`), clears Redis rider-active cache |
| `PICKED_UP` | `DELIVERED` | `rider`, `admin` | rider must be `assignedRiderId` | `deliveredAt`; releases rider + assignment exactly once |
| `PICKED_UP` | `CANCELLED` | `admin` only | — | `cancelReason`; releases rider + assignment |
| `DELIVERED` / `CANCELLED` | any | — | terminal immutable → `409 INVALID_STATE_TRANSITION` | — |

`transitionOrder` execution:

1. Load order; check transition exists in `TRANSITIONS` (else `409 INVALID_STATE_TRANSITION`), role allowed (else `403 FORBIDDEN`), ownership scoping (restaurant/customer/rider), payment gate, assigned-rider gate.
2. Transaction:
   - Conditional `Order.findOneAndUpdate({_id, status: from, ...extra}, {$set: {...}})`. If no match → `409 INVALID_STATE_TRANSITION` ("state changed concurrently").
   - If `CANCELLED`: bulk-cancel all `PENDING` offers inside the transaction.
   - If `DELIVERED`/`CANCELLED` with an assigned rider: `releaseRiderForOrder` (`User.updateOne({_id, $expr activeOrderCount>0}, {$inc:-1, $pull activeOrderIds})` + `DispatchAssignment.updateOne({orderId, riderId, status:'ACTIVE'}, {$set:{status:'RELEASED'}})`).
   - Record `STATUS_CHANGED` audit event.
3. Post-commit:
   - If `CANCELLED`: `cancelPendingOffersForOrder` sweeps any offer created concurrently (publishes `offer_cancelled`), removes delayed timeout jobs for previously pending offers.
   - If rider released: remove order from `rider:active:<riderId>` Redis set.
   - If `READY`: `enqueueDispatch(ctx, orderId, 0)` — **async only**.
   - Build view; publish `status` and `eta` SSE events.

### 9.5 Async dispatch & offer lifecycle

**Trigger:** `ACCEPTED → READY` enqueues a `dispatch` job. No HTTP handler ever runs matching logic.

```mermaid
sequenceDiagram
  participant H as HTTP handler (status READY)
  participant Q as BullMQ dispatch
  participant W as Dispatch worker (concurrency 10)
  participant L as Redis lock
  participant R as Redis GEO/heartbeat
  participant M as MongoDB
  participant T as BullMQ offer-timeout

  H->>M: transaction ACCEPTED → READY
  H->>Q: add dispatch {orderId, attempt:0} jobId dispatch-<id>-0
  H-->>H: return 200 view (fast)
  Q->>W: process job
  W->>L: SET lock:dispatch:<id> token PX 5000 NX
  alt lock not acquired
    W-->>Q: skip LOCKED
  end
  W->>M: reload order; skip if missing / assigned / not READY
  W->>M: inspect PENDING offers (active → skip OFFER_PENDING; stale → expire + exclude)
  W->>R: read surge for restaurant zone (may skip smallest radius)
  loop radii ASC (2, 4, 8, 15 km)
    W->>R: GEOSEARCH riders:geo FROMLONLAT ... BYRADIUS km ASC WITHDIST COUNT 50
    W->>R: ZSCORE last_seen for candidates → keep fresh heartbeats
    W->>M: load riders + pending-offer rider ids
    W->>W: filter excluded / offline / at-capacity
    W->>W: pick (1) fresh batchable, (2) fresh free, (3) fallback with pending offer
    alt candidate chosen
      W->>W: break
    end
  end
  alt no candidate
    W->>M: OrderEvent NO_RIDER_AVAILABLE (diagnostic metadata)
    W->>W: publish dispatch_retry
    alt attempt < DISPATCH_MAX_RETRIES
      W->>Q: enqueue dispatch attempt+1 with delay min((attempt+1)*2000, 6000)
    else retries exhausted
      W-->>Q: no_rider + retries_exhausted
    end
  else candidate chosen
    W->>M: Offer.create(PENDING, expiresAt = now + 30s, batched, distanceKm, attempt)
    Note over W,M: unique partial index guarantees max ONE PENDING offer per order (11000 → skip OFFER_CONFLICT)
    W->>M: Order.updateOne({_id, status:READY, assignedRiderId:null}, {$set:{dispatchAttempt}})
    W->>M: OrderEvent OFFER_CREATED
    W->>T: add offer-timeout {offerId, orderId} delay 30s jobId offer-timeout-<offerId>
    alt enqueue fails
      W->>M: rollback offer PENDING → EXPIRED; rethrow for BullMQ retry
    end
    W->>W: publish offer_created to order channel + rider channel
  end
  W->>L: Lua compare-and-delete lock token
```

**Candidate selection priority** (`pickCandidateInRadius`):

1. Must have a fresh heartbeat (`ZSCORE riders:last_seen >= now - RIDER_OFFLINE_MS`), exist as role `rider`, `isOnline === true`, `activeOrderCount < capacity`, and not be in `order.excludedRiderIds`.
2. Among riders **not currently holding a live PENDING offer** (load spreading so queued orders don't pile onto one rider):
   - **B1 batchable rider:** exactly 1 active order, `capacity >= 2`, existing active order status `READY` or `PICKED_UP`, restaurant-to-restaurant distance ≤ `BATCH_RESTAURANT_RADIUS_KM` (1 km), and dropoff-to-dropoff detour ≤ `BATCH_DETOUR_KM` (2 km). Nearest such rider wins.
   - **Fresh free rider:** `activeOrderCount === 0`, nearest by GEO distance.
3. Fallback when no fresh rider exists: batchable riders then free riders **even if they already hold a PENDING offer** (covers full saturation and single-rider capacity-race scenarios).

**No rider available:** records `OrderEvent` `NO_RIDER_AVAILABLE` with `{attempt, radii_tried, surge_multiplier, excluded_riders, retryable}`, publishes `dispatch_retry` (`code: NO_RIDER_AVAILABLE`), and re-enqueues with delay `min((attempt+1)*2000, 6000)` ms while `attempt < DISPATCH_MAX_RETRIES` (default 10). After exhaustion it returns `{no_rider:true, retries_exhausted:true}`.

**Offer timeout** (`runOfferTimeout`, delayed `OFFER_TIMEOUT_MS`):

- Not found / not PENDING → safe no-op (`ALREADY_RESOLVED`, e.g., accepted).
- Atomic `PENDING → EXPIRED`; if lost race → skip.
- Adds rider to `excludedRiderIds` on the order (only while `READY` + unassigned), records `OFFER_EXPIRED` (`OFFER_TIMEOUT`), publishes `offer_expired`.
- If order is still `READY` and unassigned, immediately enqueues dispatch for `dispatchAttempt + 1` (`jobId: dispatch-<orderId>-timeout-<offerId>`).

**Rider offer feed:** `GET /api/riders/:id/offers` returns only the rider's `PENDING` offers with `expiresAt > now`, sorted oldest first. Expired offers never appear even if the timeout worker hasn't run yet.

### 9.6 Atomic offer acceptance

**Endpoint:** `POST /api/riders/:id/offers/:offerId/accept` — rider self or admin.

Pre-checks: offer exists (`404 OFFER_NOT_FOUND`), offer belongs to rider (`403 FORBIDDEN`), rider exists and role `rider` (`404 RIDER_NOT_FOUND`), rider is online (`409 RIDER_OFFLINE`).

Transaction (`readConcern/writeConcern: majority`):

1. **Accept the offer atomically:** `Offer.findOneAndUpdate({_id, riderId, status:'PENDING', expiresAt:{$gt: txNow}}, {$set:{status:'ACCEPTED', respondedAt: txNow}}, {new:true, session})`. If no match, inspect current offer within the session:
   - not found → `404 OFFER_NOT_FOUND`
   - `EXPIRED` or pending with `expiresAt <= txNow` → `410 OFFER_EXPIRED`
   - `CANCELLED` → `409 OFFER_CANCELLED`
   - otherwise → `409 OFFER_ALREADY_RESOLVED`
2. **Assign order atomically:** `Order.findOneAndUpdate({_id: offer.orderId, status:'READY', assignedRiderId:null}, {$set:{assignedRiderId: riderId, assignedAt: txNow}}, {new:true, session})`. No match → `409 ORDER_ALREADY_ASSIGNED`. **Status stays `READY`.**
3. **Batch pairing (B1):** if the offer was `batched`, find another `ACTIVE` `DispatchAssignment` for the same rider; load that order; reuse its `batchGroupId` or generate a new ObjectId string, persist the group id on both orders.
4. **Create assignment:** `DispatchAssignment.create([{orderId, riderId, offerId, status:'ACTIVE', assignedAt}], {session})` — unique partial index prevents two active assignments for one order.
5. **Reserve rider capacity atomically:** `User.findOneAndUpdate({_id: riderId, isOnline:true, $expr:{$lt:['$activeOrderCount','$capacity']}}, {$inc:{activeOrderCount:1}, $addToSet:{activeOrderIds: orderId}}, {new:true, session})`. If it fails: re-read rider in session; offline → `409 RIDER_OFFLINE`, else `409 RIDER_AT_CAPACITY`.
6. **Audit:** record `OFFER_ACCEPTED` event inside the transaction.

Error mapping: duplicate key `11000` → `409 ORDER_ALREADY_ASSIGNED`; code `112` / `TransientTransactionError` → `409 CONCURRENT_MODIFICATION`.

Post-commit side effects (best-effort, REST state already durable):

- `SADD rider:active:<riderId> <orderId>`.
- Remove the delayed `offer-timeout` job for the accepted offer.
- Compute ETA and publish `assignment` and `eta` events on the order channel.
- If batched: publish `batch_updated` on the paired order's channel and record `OrderEvent` `ORDER_BATCHED`.

Response `200`:

```json
{
  "offer_id": "...",
  "order_id": "...",
  "status": "ACCEPTED",
  "rider_active_count": 1,
  "batched": false,
  "batch_group_id": null
}
```

### 9.7 Rider tracking: location, ETA, support and SSE

#### Dynamic ETA (`etaService.computeEta`)

- Terminal order (`DELIVERED` / `CANCELLED`): `eta_seconds: 0`, `eta_iso: null`, `distance_km: 0`, `speed_kmh: baseSpeedKmh`.
- **Pre-pickup** (`status !== 'PICKED_UP'`): distance = rider→restaurant (0 if no rider location) + restaurant→dropoff; adds a fixed **120 s prep buffer**.
- **Post-pickup** (`status === 'PICKED_UP'`): distance = rider→dropoff, or restaurant→dropoff if no rider location; no buffer.
- Speed: rider reported speed if `> 3 km/h`, else `BASE_SPEED_KMH` (25); clamped to **[10, 45] km/h**.
- `eta_seconds = max(0, round(totalKm / speed * 3600) + (prePickup ? 120 : 0))`; `eta_iso = now + eta` (or now if eta is 0).
- Great-circle distance via haversine (`R = 6371.0088 km`).

ETA appears in order views, `assignment` / `eta` / `location` SSE events, and support tools.

#### SSE live tracking (`GET /api/orders/:id/track`)

- **Auth:** `Authorization: Bearer <jwt>` or `?token=<jwt>` (query token allowed because `EventSource` cannot send custom headers). Ownership enforced with `assertCanViewOrder`.
- **Subscription:** each stream duplicates the main Redis client (`ctx.redis.duplicate()`) into subscriber mode and subscribes to `order:track:<orderId>` **before** building the snapshot. Incoming messages are buffered until the snapshot is written, then flushed in order — so no event is missed between snapshot and subscribe.
- **Headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`; headers flushed immediately; socket `setNoDelay`/`setKeepAlive`.
- **Frames:** `id: <seq>`, `event: <name>`, `data: <json>\n\n`; `seq` starts at 1 for the snapshot and is monotonic per stream. Keepalive comment `: keepalive\n\n` every `SSE_KEEPALIVE_MS` (15 s).
- **Cleanup:** on `res.close`, `req.error`, `req.aborted`, `res.error` or stream end: mark closed, clear keepalive timer, remove message listeners, unsubscribe channel, then disconnect the duplicated client.

**Events published on `order:track:<orderId>`:**

| Event | Published by | Key data |
|---|---|---|
| `snapshot` | SSE route itself | Full order view without events (`buildTrackingSnapshot`) |
| `status` | `transitionOrder`, payment webhook | `order_id, status, previous_status, payment_status, reason, updated_at` |
| `assignment` | `acceptOffer` | `order_id, rider_id, assigned_at, batched, batch_group_id, eta_seconds, eta_iso, rider_location` |
| `eta` | `acceptOffer`, status changes, payment, location broadcast | `order_id, rider_id?, status, eta_seconds, eta_iso, distance_km?, speed_kmh?, updated_at` |
| `location` | `broadcastRiderLocation` | `order_id, rider_id, lat, lng, heading, speed_kmh, updated_at, status, eta_seconds, eta_iso` |
| `offer_created` | `runDispatch` | Sent on order channel and rider channel: `order_id, offer_id, rider_id, expires_at, distance_km, batched, restaurant_id, total` |
| `offer_expired` | `runOfferTimeout`, sweeper | `order_id, offer_id, rider_id, reason` (`OFFER_TIMEOUT` / `RIDER_OFFLINE`) |
| `offer_cancelled` | `cancelPendingOffersForOrder` | `order_id, offer_id, rider_id` |
| `dispatch_retry` | `runDispatch` | `order_id, attempt, retryable, code: NO_RIDER_AVAILABLE` |
| `rider_offline` | sweeper | `order_id, rider_id, status, code: RIDER_OFFLINE, message` |
| `batch_updated` | `acceptOffer` | `order_id, batch_group_id, paired_with` |

SSE fan-out is **best-effort**: publish failures are logged but never fail the REST operation. Clients should treat the initial snapshot / REST `GET /api/orders/:id` as authoritative after any reconnect.

### 9.8 Grounded AI support (`POST /api/support/ask`)

- **Auth:** authenticated; customers may ask only about their own orders; admins any order; other roles → `403 FORBIDDEN`. Rate limit 10/min per user. Body: `order_id` (ObjectId), `question` (1–1000 chars).
- **Deterministic layer (single source of truth):** executes four tools in order:
  1. `get_order_status` — live status, payment status, total, rider/batch ids, lifecycle timestamps.
  2. `get_order_events` — full serialized audit trail.
  3. `get_rider_eta` — live rider location (Redis, DB fallback), heartbeat age (`ZSCORE riders:last_seen`), rider online flag, ETA/distance/speed.
  4. `classify_delay_reason` — rule-based classifier.
- **Delay classification priority:**

  | Condition | Returned reason |
  |---|---|
  | `status === 'CANCELLED'` | `CANCELLED` |
  | `status === 'PLACED'` and not `PAID` | `PAYMENT_PENDING` |
  | `status === 'ACCEPTED'` | `RESTAURANT_PREP_DELAY` |
  | `status === 'PLACED'` and `PAID` | `RESTAURANT_PREP_DELAY` |
  | `status === 'READY'` and no assigned rider | `NO_RIDER_AVAILABLE` |
  | `status === 'DELIVERED'` | `ON_TIME` |
  | Assigned rider and `READY`/`PICKED_UP`: rider offline (`isOnline` false or heartbeat older than `RIDER_OFFLINE_SECONDS`) | `RIDER_OFFLINE` |
  | Same state: ETA > `TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS` (900 s) or reported speed in `(0, 5)` km/h | `TRAFFIC_OR_DISTANCE` |
  | Same state otherwise | `ON_TIME` |
  | Everything else | `ON_TIME` |

- **Deterministic answer:** one sentence quoting order id, status, payment status, total, ETA seconds/ISO, delay classification and a fixed advice string for that reason.
- **Optional LLM layer:** only if `LLM_API_KEY` is set. Calls an OpenAI-compatible `POST {LLM_API_BASE_URL}/chat/completions` with:
  - `model`, `temperature: 0`, `max_tokens: 350`, `tool_choice: 'auto'`, and the four tools as JSON function definitions;
  - system prompt forbidding fabricated statuses/ETAs/locations and requiring tool use;
  - up to **4 tool-call rounds**; tool results come from the same deterministic tool registry;
  - each request bounded by `AbortController` + `LLM_TIMEOUT_MS` (8 s);
  - **grounding guardrail:** `isAnswerGrounded(answer, actualStatus)` requires the answer to be non-empty and any known status enum it mentions to equal the live DB status.
  - Any failure (missing key, non-2xx, timeout, malformed response, empty content, grounding failure, too many rounds) falls back to the deterministic answer.
- **Response shape (exactly 7 keys):**

```json
{
  "answer": "string",
  "order_id": "24-hex",
  "status": "PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED",
  "delay_reason": "ON_TIME | PAYMENT_PENDING | RESTAURANT_PREP_DELAY | NO_RIDER_AVAILABLE | RIDER_OFFLINE | TRAFFIC_OR_DISTANCE | CANCELLED",
  "eta_seconds": 0,
  "tool_calls_used": ["get_order_status", "get_order_events", "get_rider_eta", "classify_delay_reason"],
  "grounded": true
}
```

Internal `source` (`deterministic` / `llm` / `deterministic_fallback`) is logged but not exposed.

### 9.9 Bonus features

| Feature | Behavior |
|---|---|
| **B1 route batching** | Dispatch prefers a rider with exactly one active order (`capacity >= 2`) when the two restaurants are ≤ 1 km apart and the dropoff-to-dropoff detour ≤ 2 km. On accept, both orders share a `batch_group_id`; `batch_updated` is emitted on the paired order. |
| **B2 surge pricing** | Zone multiplier from geohash5 demand/supply ratio, clamped `[1, SURGE_MAX_MULTIPLIER]`; applied to new order totals and widens dispatch radius when `> 1.05`. |
| **B3 Redis sliding-window rate limits** | Per-IP auth, per-user orders/support, per-rider location limits with Lua, headers, `429` + `Retry-After`, fail-open. |

---

## 10. Concurrency, Consistency & Failure Model

### 10.1 Three layers of race defense

| Layer | Mechanism | Protects against |
|---|---|---|
| 1. Coordination | Redis `SET lock:dispatch:<orderId> <token> PX 5000 NX` + Lua compare-and-delete release | Duplicate dispatch work for the same order across worker instances; lock auto-expires if worker crashes |
| 2. Database invariants | Unique partial indexes: `uniq_pending_offer_per_order` (offers where PENDING), `uniq_active_assignment_per_order` (assignments where ACTIVE), `uniq_idem_key_user`, `ProcessedWebhookEvent.eventId` unique, `User.email` unique | Split-brain / stale-lock races, duplicate orders, duplicate webhook processing, duplicate active assignments |
| 3. Atomic state | MongoDB transactions (`readConcern/writeConcern: majority`) + conditional `findOneAndUpdate` filters (`status: from`, `assignedRiderId: null`, `expiresAt > now`, `$expr activeOrderCount < capacity`) + `$inc` guarded by `$expr activeOrderCount > 0` on release | Lost updates, double assignment, capacity overbooking, terminal-state regression, expired-offer acceptance, negative capacity |

### 10.2 Race scenarios & outcomes

| Race | What happens |
|---|---|
| Two dispatch workers run for the same order | Only one gets `SET NX` lock; the other returns `LOCKED`. Even if the lock expires mid-work, the unique PENDING offer index rejects the second `Offer.create` (`OFFER_CONFLICT`). |
| Two riders accept different offers for the same order | Impossible to create two PENDING offers; even if two existed, both transactions try `Order.findOneAndUpdate({_id, status:'READY', assignedRiderId:null})` — only one matches, the other gets `409 ORDER_ALREADY_ASSIGNED` (or duplicate key on `DispatchAssignment`). |
| One rider accepts two orders simultaneously with capacity 2 | Both transactions conditionally increment `activeOrderCount`; MongoDB serializes conflicting writes; exactly 2 succeed and a third gets `409 RIDER_AT_CAPACITY`. |
| Three simultaneous accepts on capacity-2 rider | Two transactions commit (`activeOrderCount: 2`), third fails `$expr` check → `409 RIDER_AT_CAPACITY` (tested in `m4_dispatch_races` and `eval_contract`). |
| Offer accepted exactly as timeout fires | Both attempt `PENDING → ACCEPTED` vs `PENDING → EXPIRED` conditionally; exactly one update matches. Loser no-ops or returns `410 OFFER_EXPIRED`; timeout only re-dispatches if it actually expired the offer and the order is still unassigned. |
| Cancel order while dispatch creates an offer | Dispatch checks status before creating; if an offer is created concurrently with cancellation commit, post-commit `cancelPendingOffersForOrder` sweeps all remaining `PENDING` offers and removes timeout jobs. |
| Rider goes offline while holding a PENDING offer | Sweeper expires the offer atomically, excludes the rider, removes timeout job, re-enqueues dispatch. If a fresh location ping races the sweeper, `REMOVE_STALE_LUA` re-checks the heartbeat and refuses to evict. |
| Duplicate or concurrent payment webhooks | Unique `ProcessedWebhookEvent.eventId` inside the transaction: one succeeds, others hit `11000` → `200 duplicate:true`. State transitions only happen once. |
| Concurrent identical order creations | Unique `(key,userId)` reservation: one creates the order; others either wait and receive the stored canonical response (`200`, replay header) or get `409 IDEMPOTENCY_IN_PROGRESS` after 15 s. |
| Concurrent `PICKED_UP → DELIVERED` / `CANCELLED` | Conditional status filter lets exactly one transition commit; rider release runs only inside the winning transaction and is guarded against going below zero. |
| Read/modify stale `activeOrderIds` | `activeOrderCount` is guarded with `$expr > 0` on decrement and `$expr < capacity` on increment; `$addToSet`/`$pull` keep the array consistent. |

### 10.3 Failure modes & degradation

| Failure | Effect | Mitigation / behavior |
|---|---|---|
| MongoDB unreachable at boot | Startup fails after 15 s selection timeout, exit 1 | Clear startup error; Render restarts / deploy fails visibly. |
| MongoDB goes down at runtime | DB operations error → 500 envelope; `/healthz` returns `503` (`mongo: disconnected`) | REST is source of truth; no silent success. |
| Redis unreachable at boot | `waitForRedis` rejects after 15 s; process exits 1 | Render health check fails and alerts. |
| Redis hiccup at runtime | Rate limiter fails open; SSE publish failures logged and ignored; location pings fail with 500; worker Redis clients retry with backoff (`maxRetriesPerRequest: null` on BullMQ connections) | Core correctness remains in MongoDB; queue clients retry automatically. |
| Worker process crashes mid-job | Lock auto-expires after 5 s; BullMQ job retry (dispatch: 3 attempts exponential 500 ms; unique `jobId` prevents duplicate enqueue) | Timeout job is independent; sweeper re-dispatches stale offers. |
| Delayed timeout enqueue fails after offer created | `runDispatch` catches the error, rolls the offer back `PENDING → EXPIRED`, and rethrows so BullMQ retries the job cleanly | No orphan PENDING offer without timeout. |
| SSE client disconnects abruptly | `close`/`aborted`/`error` cleanup removes listeners, unsubscribes and disconnects the duplicated Redis client | No leaked subscriptions (tested). |
| LLM provider down/slow/bad answer | `tryLlmAnswer` throws; deterministic fallback answer returned with same grounding | Support endpoint stays available and truthful. |
| Free-tier Render backend sleeps | First request after ~15 min idle takes 30–60 s cold start; `/healthz` and UI recover after wake | Expected platform behavior; demo shows health pill state. |

### 10.4 Idempotency summary

| Operation | Idempotency mechanism | Replay result |
|---|---|---|
| `POST /api/orders` | `Idempotency-Key` + per-user unique record + request hash + stored canonical response | Same body, `200`, `X-Idempotent-Replay: true`; different payload → `409 IDEMPOTENCY_CONFLICT` |
| Payment webhook | Unique `ProcessedWebhookEvent.eventId` | `200 {received:true, duplicate:true}`, no state change |
| Demo pay helper | Paid check + deterministic `evt_demo_<orderId>` through webhook pipeline | `200 {received:true, duplicate:true, demo:true}` |
| Dispatch enqueue | Deterministic `jobId` per order/attempt/trigger | BullMQ deduplicates identical job IDs |
| Offer accept | Conditional offer/order/rider updates + unique ACTIVE assignment | Second accept → `409 OFFER_ALREADY_RESOLVED` / `ORDER_ALREADY_ASSIGNED` |
| Status transitions | Conditional `{_id, status: from}` filters | Concurrent second transition → `409 INVALID_STATE_TRANSITION` |
| Location flusher | `SPOP` dirty set (each rider flushed at most once per pop) + idempotent `$set` | Safe to re-run |
| Offline sweeper | Lua re-check + conditional `isOnline` update | Safe to re-run |

---

## 11. API Surface & Contracts

OpenAPI 3.1.0 is served at **`/docs`** (Swagger UI) and **`/docs/openapi.json`** (raw JSON, exactly 13 paths). The app also serves `/openapi.json` → `302 /docs/openapi.json`.

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | Public | Mongo/Redis/workers health (`200`/`503`) |
| `POST /api/auth/register` | Public (20/min/IP) | Create customer/restaurant/rider/admin account, returns JWT |
| `POST /api/auth/login` | Public (20/min/IP) | Email/password login, returns JWT |
| `POST /api/eval/actors` | Public only when `ENABLE_EVAL_ACTORS=true` | Seed synthetic riders/restaurants/customers with tokens |
| `POST /api/orders` | Customer/Admin, `Idempotency-Key` required (60/min/user) | Server-priced idempotent order creation |
| `GET /api/orders/:id` | Authenticated + ownership | Canonical order view with live rider location, ETA, audit events |
| `POST /api/orders/:id/status` | Authenticated + FSM role/ownership rules | State transition (`ACCEPTED` via paid gate, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`) |
| `GET /api/orders/:id/track` | Bearer or `?token=` + ownership | SSE stream: `snapshot`, `status`, `assignment`, `location`, `eta`, offer events |
| `POST /api/riders/:id/location` | Rider self/Admin (300/min/rider) | Hot-path location ping (Redis pipeline + throttled SSE) |
| `GET /api/riders/:id/offers` | Rider self/Admin | PENDING, non-expired offers for rider |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider self/Admin | Atomic offer acceptance + capacity reservation |
| `POST /api/payments/webhook` | HMAC `X-Signature` (raw bytes) | Payment settlement and atomic `PLACED → ACCEPTED` |
| `POST /api/support/ask` | Customer (own order) / Admin (10/min/user) | Grounded support answer with 7-key response |
| `POST /api/web/demo/pay/:id` | Authenticated owner/admin; gated by `ENABLE_EVAL_ACTORS` | Website-only helper that signs and runs the real webhook server-side (not part of OpenAPI's 13 paths) |

### 11.1 Website & docs routes

| Route | Behavior |
|---|---|
| `GET /docs` | Swagger UI HTML (`200`, `<base href="/docs/">` so assets resolve without redirect) |
| `GET /docs/openapi.json` | OpenAPI 3.1 JSON (`200`) |
| `GET /` | SPA `index.html` if `client/dist/index.html` exists, otherwise `302 /docs` |
| `GET /demo` (and other extension-less non-API paths) | SPA history fallback when `client/dist` exists |
| Static assets | Served from `client/dist` with `maxAge: 1h` |

---

## 12. Frontend Architecture (React + Vite)

### 12.1 Stack & structure

- **React 19**, `react-dom`, `react-router-dom` 7, **Vite 8** with `@vitejs/plugin-react`.
- Source: `client/src/`
  - `main.jsx` — creates root, wraps `<App>` in `<BrowserRouter>`.
  - `App.jsx` — routes `/` → `Home`, `/demo` → `Demo`, `*` → navigate `/`; persistent `Header`, `Footer`, `ScrollToTop`.
  - `pages/Home.jsx` — marketing landing page (hero animation in SVG, feature grid, how-it-works steps, architecture diagram, CTA).
  - `pages/Demo.jsx` — interactive live delivery demo (auth, kitchen seed, cart, order, payment, tracking, support, saved orders).
  - `lib/api.js` — fetch wrapper (`api`), `apiUrl`, `ApiError`, localStorage helpers, shared constants/formatters.
  - `lib/useAutopilot.js` — browser-driven "demo staff" that advances the order via real public API calls.
  - `components/` — `Header`, `Footer`, `TomatoLogo`, `HealthPill`, `MapView`, `LiveOrderPanel`, `SupportCard`.
  - `styles.css` — complete design system (responsive).

### 12.2 API base resolution (`client/src/lib/api.js`)

```js
const RAW_API_BASE = import.meta.env.VITE_API_BASE_URL || '';
export const API_BASE = String(RAW_API_BASE).trim().replace(/\/+$/, '');

export function apiUrl(path) {
  if (!path) return path;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) return path;
  if (!API_BASE) return path;               // same-origin: Vite proxy or Express serving SPA
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`; // split deployment
}
```

- **Local dev:** `npm run client:dev` (Vite :5173) proxies `/api`, `/healthz`, `/docs`, `/openapi.json` to `http://127.0.0.1:4000`.
- **Single-service:** `npm run build` emits `client/dist`; Express serves it at `/` and `/demo`; `API_BASE` is empty → same-origin calls.
- **Split deploy:** Vercel hosts the SPA with `VITE_API_BASE_URL=https://<backend>` baked at build time; every API/docs/health/SSE URL goes through `apiUrl()`.
- `api()` unwraps the canonical error envelope into `ApiError` with `code`, `message`, `status`, `details`, `requestId`.

### 12.3 Demo page flow (`/demo`)

1. **Auth panel:** register (including "Quick demo" random `demo_*@tomato.test` customer) or login; session persisted in localStorage.
2. **Start demo kitchen:** picks a random point near Bengaluru (`12.9716, 77.5946` ± ~0.01°) and calls `POST /api/eval/actors` with `{ riders: 4, restaurants: 1, customers: 0, near, rider_capacity: 4 }`. Stores `restaurantId`, `restaurantToken`, `riders[]`, `near` in localStorage.
3. **Pick food:** local `DEMO_MENU` mirrors the server's default menu; client computes subtotal for display only. **Place order** calls `POST /api/orders` with `crypto.randomUUID()` as `Idempotency-Key`, dropoff offset (~1.6 km) from kitchen, and stores recent orders locally (max 10).
4. **Pay (demo):** calls `POST /api/web/demo/pay/:id`; server signs and processes the real webhook; UI refreshes order.
5. **SSE tracking:** opens `EventSource(apiUrl('/api/orders/:id/track?token=<jwt>'))`; handles `snapshot`, `status`, `location`, `eta`, `assignment`, and logs `offer_created`, `offer_expired`, `offer_cancelled`, `dispatch_retry`, `rider_offline`, `batch_updated`. On `status`/`assignment` it re-fetches the REST view to refresh events/audit.
6. **Autopilot (`useAutopilot`):** optional toggle (default on) that acts like restaurant staff and riders using only public endpoints, ticking every 1.4 s:
   - Sends location heartbeats every 12 s for idle kitchen riders (so the offline sweeper doesn't evict them).
   - `ACCEPTED` → after ~1.8 s elapsed, restaurant token posts `READY` → dispatch starts.
   - `READY` unassigned → loops through kitchen riders, polls each rider's offers, accepts the first matching offer.
   - `READY` assigned → moves the assigned rider linearly from start to dropoff via location pings; after ~24% progress posts `PICKED_UP`.
   - `PICKED_UP` → keeps pinging location; near 98.5% progress posts `DELIVERED`.
   - Handles `CANCELLED`/`DELIVERED` terminal states and logs errors once per category.
7. **Cancel:** customer can cancel in `PLACED` or `ACCEPTED` via `POST /api/orders/:id/status {status:'CANCELLED'}`.
8. **Support:** `SupportCard` posts `POST /api/support/ask` and renders the grounded answer, delay reason, ETA, and tools used.
9. **Local persistence keys:** `tomato.session.v1`, `tomato.kitchen.v1`, `tomato.orders.v1`, `tomato.activeOrder.v1` (`KEYS`). "Reset demo data" clears in-memory state; "Sign out" clears session.

### 12.4 Frontend build & deployment configs

- `client/vite.config.js`: dev proxy + `outDir: dist`, `emptyOutDir: true`.
- `vercel.json` (repo root): install `npm --prefix client ci`, build `npm --prefix client run build`, output `client/dist`, rewrite `/demo` → `/index.html`.
- `client/vercel.json`: same `/demo` rewrite for Vercel projects whose root directory is `client`.
- `client/.env.example`: documents `VITE_API_BASE_URL`.

---

## 13. Deployment Architecture

### 13.1 Topology options

```mermaid
flowchart LR
  subgraph Users
    U["Browser"]
  end

  subgraph Vercel["Vercel (static SPA)"]
    SPA["React 19 build<br/>/ and /demo<br/>rewrites /demo → /index.html"]
  end

  subgraph Render["Render web service (Node)"]
    API["tomato-live-api<br/>Express API + SSE + BullMQ workers<br/>health check: /healthz"]
  end

  subgraph Atlas["MongoDB Atlas M0"]
    M[("Replica set tomato_live")]
  end

  subgraph Redis["Managed Redis"]
    R[("Upstash / Render Key Value<br/>TLS `rediss://` or internal `redis://`")]
  end

  U -->|HTTPS| SPA
  SPA -->|"XHR/fetch + EventSource<br/>VITE_API_BASE_URL"| API
  API -->|"mongodb+srv TLS"| M
  API -->|"TLS / private network"| R
```

### 13.2 Split deployment (recommended free-tier layout)

**Backend — Render Web Service (`render.yaml` Blueprint):**

- Service `tomato-live-api`, `runtime: node`, `plan: free`, `region: oregon`, `buildCommand: npm ci`, `startCommand: npm start`, `healthCheckPath: /healthz`.
- Env vars: `NODE_ENV=production`, `NODE_VERSION=22.19.0`, `MONGODB_URI` (`sync:false` prompt), `REDIS_URL` (`sync:false` prompt), auto-generated `JWT_SECRET`, `JWT_EXPIRES_IN=24h`, `PAYMENT_WEBHOOK_SECRET`, `WEBHOOK_TOLERANCE_SECONDS=300`, `ENABLE_EVAL_ACTORS=true`, `RUN_API=true`, `RUN_WORKERS=true`, `QUEUE_PREFIX=tomato`, `LLM_API_KEY=""`.
- **Free Key Value constraint:** a free Render workspace allows only **one** free Key Value instance. Therefore the Blueprint does **not** create one; it prompts for `REDIS_URL` so an existing Key Value or external Redis can be reused. A commented optional `keyvalue` block exists at the bottom of `render.yaml` for workspaces with no free KV (then replace the `REDIS_URL` prompt with `fromService` connectionString).
- `sync:false` values are only prompted on initial Blueprint creation; on a re-sync, add `MONGODB_URI` and `REDIS_URL` manually under **Environment → Save Changes**.
- Blueprint does not commit any secrets; `JWT_SECRET` is generated by Render.

**MongoDB — Atlas M0:** must be a replica set (Atlas is sharded/replicated by default) because transactions and the `hello.setName` assertion are required. URI should be a single-slash SRV URI like `mongodb+srv://<user>:<pass>@<cluster>/tomato_live?retryWrites=true&w=majority`; allow Render egress in Network Access.

**Redis — managed:** Upstash Regional (TLS `rediss://`, eviction disabled — **required for BullMQ jobs**, since `allkeys_lru` can evict queue data) or Render Key Value (`maxmemoryPolicy: noeviction`, same region for internal URLs). Redis versions 7.4/8 both work with BullMQ 5 and Lua scripts.

**Frontend — Vercel:** project points at the repo (root or `client/`), builds the SPA, sets `VITE_API_BASE_URL=https://<render-service>.onrender.com` (no trailing slash), rewrites `/demo` to `/index.html`. CORS is wildcard on the backend; SSE works cross-origin because `EventSource` uses `?token=` and `X-Accel-Buffering: no`.

**Atlas/Redis connectivity checks** used during deployment: `mongodb+srv` connection + replica set, Redis `PING`/SET/GET/EVAL/BLPOP + BullMQ queue/worker roundtrip. The `smoke` suite (`npm run smoke -- --url <backend>`) then validates the 20 live checks including SSE and payments.

### 13.3 Single-service deployment

If `client/dist` exists in the deployed artifact, Express serves the SPA at `/` and `/demo` alongside the API/docs; no `VITE_API_BASE_URL` is needed (same origin). To do this on Render, build the client during build (e.g. `npm ci && npm run build`); otherwise `/` redirects to `/docs` and `/demo` returns the API 404 envelope. Note that Vercel/Vite builds overwrite `client/dist` and `client/` is gitignored for build output (only source is tracked).

### 13.4 Local development topologies

| Setup | Command(s) | Notes |
|---|---|---|
| Docker Compose | `docker compose up -d` then `npm start` | Mongo `rs0` + Redis noeviction |
| Docker-free | `npm run local:up` / `npm run local:status` / `npm run local:down` | Starts local binaries, writes `.env` with random JWT secret if missing |
| Deployed split | Vercel + Render + Atlas + Upstash | Backend health `/healthz`, docs `/docs` |

---

## 14. Observability & Operations

- **Health:** `GET /healthz` checks Mongo, Redis and workers; 200 only when all healthy. Local helpers poll it; Render health check uses it.
- **Request correlation:** every request gets `X-Request-Id` (inbound honored, otherwise UUID) echoed in responses and included in every error envelope. Services log `[error] ...` for 5xx, `[tracking] publish failed`, `[support] LLM unavailable`, `[rateLimit] redis error`, `[worker:<queue>] error/failed`, `[redis] error`.
- **Audit trail:** `OrderEvent` rows (`ORDER_PLACED`, `STATUS_CHANGED`, `PAYMENT_RECEIVED`, `OFFER_CREATED`, `OFFER_ACCEPTED`, `OFFER_EXPIRED`, `NO_RIDER_AVAILABLE`, `ORDER_BATCHED`, `RIDER_OFFLINE`) exposed in `GET /api/orders/:id` and via support tools.
- **Dispatch diagnostics:** `NO_RIDER_AVAILABLE` events include attempt, radii tried, surge multiplier, excluded riders and retryability.
- **Timing/interval observability:** maintenance scheduler logs are visible via BullMQ; location heartbeat age is exposed through support's `get_rider_eta` (`heartbeat_age_seconds`, `rider_online`).
- **Smoke + simulator:** `scripts/smoke.js` (20 assertions, purchase-to-delivery lifecycle) and `scripts/simulator.js` (multi-rider/order load with invariant audit) are the primary live verification tools.

---

## 15. Testing & Verification Strategy

### 15.1 Automated tests (`npm test` → Vitest + Supertest)

- 10 test files, **85 tests** (verified in README), sequential single fork (`fileParallelism: false`, `singleFork: true`), timeout 45 s.
- Shared local Redis + replica-set MongoDB; each test file boots an isolated runtime (`server/tests/helpers/app.js`):
  - unique MongoDB database `tomato_test_<name>_<hex>` dropped on close;
  - unique BullMQ queue prefix `t-<name>-<hex>`;
  - hot-path Redis keys (`riders:*`, `rider:meta:*`, `rider:active:*`, `surge:zone:*`, `lock:dispatch:*`, `sse:loc:throttle:*`) reset before each app boot;
  - maintenance scheduler intervals pushed far into the future so tests call flusher/sweeper/surge directly for determinism;
  - high rate limits by default, lowered per test for the rate-limit suite.

| Test file | Focus |
|---|---|
| `m1_auth_errors.test.js` | Health, register/login, JWT claims, canonical envelopes, invalid JSON/ObjectIds, `X-Request-Id`, eval hook gating/seeding |
| `m2_state_idempotency.test.js` | Server pricing, idempotent replays, menu fallback, surge, FSM transitions/role gates, rider capacity decrement, cancellations |
| `m3_locations_offline.test.js` | Location authorization/validation, Redis hot path without per-ping Mongo write, flusher bulkWrite + TTL logs, offline sweeper (offer expiry/re-dispatch/notifications), schedulers |
| `m4_dispatch_races.test.js` | Single PENDING offer, offer listing expiry filter, atomic accept, concurrent accept race, capacity race (3 accepts on capacity 2), offline rider rejection, expired offer 410, re-dispatch with active offer, timeout worker + retries, no-rider backoff |
| `m5_tracking_eta.test.js` | ETA formula, SSE auth (Bearer/query), headers/snapshot/keepalive, event sequence to delivery, location throttle, subscriber isolation & cleanup |
| `m6_payment_webhook.test.js` | Raw-byte HMAC, malformed/bad signatures, timestamp tolerance, multiple v1 signatures, atomic PAID+ACCEPTED, duplicate & concurrent idempotency, amount mismatch, validation/unsupported types, no state regression |
| `m7_ai_support.test.js` | Tool definitions/delay reasons, auth/ownership/validation, deterministic classifications (all 7 reasons), LLM tool-calling mock, grounding guardrail & fallbacks |
| `bonus_features.test.js` | B1 batching thresholds, B2 surge computation/pricing/widened radius, B3 sliding-window limits (auth/orders/support/location, Retry-After, window reset) |
| `eval_contract.test.js` | Black-box acceptance of PRD contracts: health/docs, eval actors, idempotent orders, error envelopes, webhook, support, bounded BullMQ jobs, single offer, SSE, race cases, cancellation matrix, eval gate |
| `web_demo.test.js` | Demo-pay auth/ownership/idempotency, signed pipeline, cancelled/unknown orders, `ENABLE_EVAL_ACTORS` gate |

### 15.2 Live smoke (`npm run smoke -- --url <base>`)

`scripts/smoke.js` uses only HTTP (no direct DB/Redis), with 20 assertions:

1. Register customer → 201.
2. Seed eval actors (1 restaurant + 4 riders, fresh area) → 201.
3. Create order → 201 PLACED/PENDING with server totals.
4. Total arithmetic verified (`subtotal * surge + delivery_fee`).
5. Support while PLACED → `PAYMENT_PENDING`, exactly 7 keys.
6. Demo pay → 200 `ACCEPTED + PAID + demo:true`.
7. Demo pay repeat → duplicate, still `ACCEPTED`.
8. Support while ACCEPTED → `RESTAURANT_PREP_DELAY`.
9. Restaurant marks READY → 200.
10. Offer appears for a rider.
11. Rider accepts → 200 `ACCEPTED`, `rider_active_count: 1`.
12. SSE stream → 200 `text/event-stream`.
13. SSE snapshot frame received with READY/assigned view.
14. Rider PICKED_UP → 200.
15. Five location pings → 200 `{ok:true}`.
16. Order view exposes `rider_location` + `eta` + `batch_group_id`.
17. Rider DELIVERED → 200, eta 0.
18. Final view `DELIVERED/PAID` with full audit trail (`ORDER_PLACED`, `STATUS_CHANGED`, `PAYMENT_RECEIVED`, `OFFER_CREATED`, `OFFER_ACCEPTED`, `STATUS_CHANGED`, `STATUS_CHANGED`).
19. Support after DELIVERED → `ON_TIME`, grounded.
20. Demo pay on already-PAID delivered order → idempotent duplicate 200.

Exit code 0 with `SMOKE_RESULT=ALL_PASS (20 passed, 0 failed, ...)`.

### 15.3 Load simulator (`npm run simulate -- --riders 100 --orders 300 --duration 120`)

`scripts/simulator.js` drives a running server over real HTTP:

- Seeds actors via `/api/eval/actors` in a fresh area far from stale actors.
- Creates orders at a steady pace with `Idempotency-Key`, signs and sends payment webhooks using `PAYMENT_WEBHOOK_SECRET` (or `--webhook-secret`).
- Restaurant marks READY; riders poll offers and accept concurrently (including deliberate capacity races); pings locations; marks `PICKED_UP` and `DELIVERED`.
- After draining, audits every order via `GET /api/orders/:id` and asserts: 0 double assignments, 0 capacity breaches, 0 assignment mismatches, 0 unexpected errors; prints JSON summary and exits 1 on any invariant failure.

### 15.4 Static/quality gates

- `npm run lint` — ESLint 9 flat config (Node globals, `no-unused-vars` with `^_` ignore, console allowed; `client/**` excluded).
- `npm run build` — `npm --prefix client ci` + Vite build into `client/dist`.
- OpenAPI served at `/docs/openapi.json` must return 200 valid JSON with 13 paths after API changes.

---

## 16. Trade-offs, Limits & Future Work

**Deliberate simplifications / current limits**

- **Single service by default:** simplest deployment and free-tier friendly, but API and workers scale together unless split with `RUN_API`/`RUN_WORKERS`.
- **`/healthz` is local-process scoped:** an API-only process with `RUN_WORKERS=false` reports `workers:false` and 503 even if a remote worker process is healthy. A split deployment should use a worker-aware health check or a dedicated liveness/readiness split.
- **Pub/Sub is fire-and-forget:** SSE events can be lost during reconnects; clients rely on snapshot/REST refresh. No durable event log/outbox for SSE.
- **ETA is distance/speed based:** haversine + fixed 120 s prep buffer; no road routing, traffic model, or live re-optimization.
- **Surge is simple geohash5 ratio:** 10 s cadence, 0.25 elasticity, clamped at 2.0; zone keys live 120 s.
- **Dispatch radius escalation:** `GEOSEARCH` radii up to 15 km; no road-network isochrones, rider rating or fairness weighting (load spreading is based on existing PENDING offers).
- **Reservation payment only:** demo-pay / webhook simulate a provider; no real payment gateway, refunds or wallet ledger.
- **AI support:** optional single-provider OpenAI-compatible call with deterministic fallback; no conversation memory; grounding guardrail checks status enum mentions only.
- **Eval hook:** `ENABLE_EVAL_ACTORS=true` exposes actor seeding and demo payment; this is intended for evaluation/demo and must be disabled for a real public production deployment.
- **Rate limiting is per-process-agnostic via Redis but fail-open;** no per-account lockouts or CAPTCHAs.
- **No built-in observability stack:** logs + `/healthz` + audit events only; no Prometheus metrics/tracing/alerting.
- **Single-document rider capacity:** `activeOrderCount` + `activeOrderIds` are denormalized on the user document; suits current scale, but a dedicated assignment ledger/aggregation may be preferable at very large scale.
- **`DispatchAssignment` is created on accept and released on delivered/cancelled;** there is no separate reassignment flow for an offline assigned rider (sweeper notifies; admin/support resolves).
- **Render free tier:** web service sleeps after ~15 min idle (cold start 30–60 s); free Key Value is 25 MB / 50 connections / in-memory and limited to one per free workspace.

**Reasonable next steps**

1. Real payment provider integration (Stripe/Razorpay) with signature rotation, refunds and reconciliation jobs.
2. Route batching and dispatch based on real road distance (OSRM/Mapbox) and multi-stop sequencing.
3. Durable event outbox or replayable SSE IDs (`Last-Event-ID`) backed by Redis Streams for reconnect-safe tracking.
4. OpenTelemetry tracing + Prometheus `/metrics` (dispatch latency, offer accept rate, queue depth, SSE subscribers, Redis/Mongo health).
5. Multi-region/geosharded dispatch, rider shift scheduling, and fair assignment scoring.
6. Separate API/worker deployments with autoscaling and a split liveness/readiness health check.
7. Hardening for public production: remove eval/demo hooks (`ENABLE_EVAL_ACTORS=false`), rotate all secrets, tighten CORS, add request-size/validation hardening and abuse protection.
8. Push notification/websocket upgrade for riders; rider app surfaces for offers/heartbeats.

---

## 17. Glossary

| Term | Meaning |
|---|---|
| **Offer** | A time-boxed invitation sent to one rider to deliver one order (`PENDING → ACCEPTED/EXPIRED/CANCELLED`). One PENDING offer per order max. |
| **Dispatch** | Background matching process: finds the best eligible rider and creates an offer. Triggered by `READY`, timeouts, offline sweep or retries. |
| **Exclusion** | Rider ids added to `order.excludedRiderIds` after offer timeout/offline so they are not offered that order again. |
| **Batch group** | Shared `batch_group_id` linking two orders assigned to one rider when B1 criteria are met. |
| **Heartbeat** | `riders:last_seen` ZSET score updated on every location ping; freshness threshold = `RIDER_OFFLINE_SECONDS`. |
| **Hot path** | Redis-only operations executed on the latency-sensitive location-ping request path. |
| **Maintenance job** | Repeatable BullMQ maintenance tasks: `loc-flusher`, `offline-sweeper`, `surge-calc`. |
| **Canonical envelope** | Uniform non-2xx JSON shape `{error:{code,message,details,request_id}}`. |
| **Snapshot** | First SSE frame (`id: 1`) containing the full current order view without events. |
| **Eval actors** | Synthetic riders/restaurants/customers seeded via `POST /api/eval/actors` for evaluation/demo. |
| **Idempotency key** | Client header on `POST /api/orders`; guarantees one order and identical response per key+user. |
| **Grounding** | Constraint that support answers quote only deterministic tool results and mention only the live order status. |
