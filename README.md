# Tomato Live

Concurrency-safe food-delivery order dispatch and live-tracking backend built with **Node.js (>= 20), Express 5 (ESM), MongoDB 8 + Mongoose 8 (replica set transactions), Redis + BullMQ 5, Server-Sent Events, and Zod**. Predictable server-side totals include demand-based surge pricing, dispatch is fully asynchronous, and rider assignment is protected by ACID transactions and unique indexes so concurrent accepts can never double-assign a rider or breach capacity.

See [`PRD.md`](./PRD.md) for the complete API contract, data model, algorithms, configuration reference and checkpoint plan.

---

## Features

- **Auth**: register/login with bcrypt and HS256 JWTs (`sub`, `role`, `iat`, `exp`).
- **Eval actors hook**: `POST /api/eval/actors` (only when `ENABLE_EVAL_ACTORS=true`) seeds online riders in MongoDB + Redis GEO (50-400 m jitter), restaurants with menus and customers, returning `{id, token}` pairs. A restaurant actor's `id` is the Restaurant document id and its `token` belongs to the owning restaurant User.
- **Orders**: idempotent `POST /api/orders` (`Idempotency-Key`; 201 then 200 replay with `X-Idempotent-Replay: true`, 409 on payload conflict), server-priced totals (`subtotal * surge_multiplier + delivery_fee`), full order view with dynamic ETA, rider location, batch group and events.
- **Order state machine**: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` plus role-scoped cancellations, payment gate (`PAYMENT_REQUIRED`), terminal immunity, capacity release and offer cancellation rules.
- **Async dispatch & atomic offers**: `ACCEPTED -> READY` only enqueues a BullMQ job; offers expire after 30 s with 2s/4s/6s retries (up to 10); accepting is a MongoDB transaction with capacity and assignment invariants, plus 410 `OFFER_EXPIRED` once past `expiresAt`.
- **Hot-path rider locations**: one Redis pipeline per ping (GEOADD/HSET/ZADD/SADD); batched Mongo flusher with `bulkWrite`; 7-day TTL `RiderLocationLog`; Lua-guarded offline sweeper.
- **Live tracking SSE**: `/api/orders/:id/track` with initial `snapshot`, then `status`, `location`, `eta`, `assignment` events, monotonic `id:`, 15 s keepalives, throttled location broadcasts, and zero leaked Redis subscriptions.
- **Signed payment webhook**: raw-body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>` over `${t}.${rawBody}`), 300 s timestamp tolerance, amount verification, idempotent `ProcessedWebhookEvent`, atomic `PAID` + `PLACED -> ACCEPTED`.
- **Grounded AI support**: `/api/support/ask` with deterministic tools (`get_order_status`, `get_order_events`, `get_rider_eta`, `classify_delay_reason`), seven delay reasons, 7-key grounded response, optional OpenAI-compatible LLM tool-calling layer and deterministic fallback when `LLM_API_KEY` is empty or upstream fails.
- **Bonus B1**: route batching (second order onto a rider with one active order, capacity >= 2, restaurant gap <= 1 km, dropoff detour <= 2 km, shared `batch_group_id`, `batched: true`).
- **Bonus B2**: demand/supply surge per `geohash5` zone (1.0-2.0, refreshed every 10 s) and widened dispatch radii under surge.
- **Bonus B3**: Redis Lua sliding-window rate limits with `RateLimit-*` headers, 429 `RATE_LIMITED` + `Retry-After`.
- **Canonical error envelope**: every non-2xx JSON response is `{ "error": { "code", "message", "details", "request_id" } }` with matching `X-Request-Id`.
- **Docs**: Swagger UI at `/docs` (HTTP 200 directly) and OpenAPI 3.1 JSON at `/docs/openapi.json`.

---

## Tech Stack

| Layer | Choice |
|---|---|
| Runtime | Node.js >= 20 (verified on Node 22.19.0), ESM JavaScript with JSDoc |
| HTTP | Express 5, Zod validation, CORS |
| Database | MongoDB 8.0 replica set (required for transactions), Mongoose 8 |
| Queue/cache | Redis 7.4+/Valkey (verified on Redis 8.12.2), ioredis, BullMQ 5 |
| Realtime | Server-Sent Events + Redis Pub/Sub |
| Auth | jsonwebtoken (HS256), bcryptjs |
| Docs | swagger-ui-express + hand-authored OpenAPI 3.1 |
| Tests/tooling | Vitest 3, Supertest, ESLint 9 |
| Optional client | React + Vite scripts reserved for `client/` (optional, not required for the backend) |

---

## Project Layout

```
.
├── AGENTS.md                  # Engineering + verification rules
├── PRD.md                     # Full requirements / API / design contract
├── README.md
├── docker-compose.yml         # MongoDB 8 replica set (rs0) + Redis (noeviction)
├── .env.example               # All supported environment variables (copy to .env)
├── .gitignore                 # Excludes .env, .local, node_modules, logs, dist, coverage
├── eslint.config.js
├── vitest.config.js
├── package.json
├── scripts/
│   ├── local-services.js      # Docker-free local Redis + MongoDB replica-set launcher
│   └── simulator.js           # Real-HTTP load simulator (100 riders / 300 orders)
└── server/
    ├── src/
    │   ├── app.js             # Express app wiring (raw webhook before JSON parser)
    │   ├── server.js          # Entrypoint (API + SSE + workers)
    │   ├── worker.js          # Worker-only entrypoint (RUN_API=false)
    │   ├── runtime.js         # Mongo/Redis/BullMQ boot + graceful shutdown
    │   ├── workers.js         # BullMQ workers + repeatable maintenance jobs
    │   ├── queue.js           # Queue names, maxRetriesPerRequest:null, bounded jobs
    │   ├── db.js / redis.js   # Connections + replica set assertion
    │   ├── errors.js          # AppError
    │   ├── config/env.js      # Zod-validated environment config
    │   ├── docs/openapi.js    # OpenAPI 3.1 specification
    │   ├── middleware/        # auth, requestId, errorHandler, validate, rateLimit
    │   ├── models/            # User, Restaurant, Order, Offer, DispatchAssignment,
    │   │                      # IdempotencyKey, ProcessedWebhookEvent, OrderEvent,
    │   │                      # RiderLocationLog
    │   ├── routes/            # auth, eval, orders, riders, tracking, payments, support
    │   ├── services/          # orderService, dispatchService, locationService,
    │   │                      # trackingService, etaService, orderView, evalService,
    │   │                      # paymentService, supportService
    │   └── utils/             # geo, geohash, ids
    └── tests/
        ├── helpers/           # isolated app harness, SSE helper
        ├── m1_auth_errors.test.js
        ├── m2_state_idempotency.test.js
        ├── m3_locations_offline.test.js
        ├── m4_dispatch_races.test.js
        ├── m5_tracking_eta.test.js
        ├── m6_payment_webhook.test.js
        ├── m7_ai_support.test.js
        ├── bonus_features.test.js
        └── eval_contract.test.js
```

---

## Quick Start (No Docker Required)

Prerequisites: Node.js >= 20, MongoDB 8 (`mongod`), and Redis 7.4+ / Memurai (or a portable Redis build under `.local/tools/redis/`). **Docker and Docker Compose are not required.**

```bash
# 1. Install dependencies
npm install

# 2. Start local Redis + a single-node MongoDB replica set (rs0) in the background
npm run local:up
# -> finds local mongod (PATH / Program Files) and redis-server (PATH / Memurai / .local/tools/redis)
# -> creates .env from .env.example with a random JWT_SECRET if .env does not exist
# -> stores data/logs under .local/ (gitignored) and initiates replica set rs0 via the Node driver

# 3. Start the API + workers
npm start
# or: npm run local:dev   (runs local:up, then node --watch server/src/server.js)
```

Check the stack:

```bash
npm run local:status    # Redis, MongoDB replica-set primary, and GET /healthz

curl http://localhost:4000/healthz
# {"status":"ok","mongo":"connected","redis":"ready","workers":true}

curl -I http://localhost:4000/docs              # HTTP/1.1 200 OK (no redirect)
curl http://localhost:4000/docs/openapi.json    # OpenAPI 3.1 JSON
```

Open Swagger UI at <http://localhost:4000/docs>.

`npm run local:up` only starts services that are not already reachable. `npm run local:down` stops only processes it started itself (tracked in `.local/pids.json`); externally started Redis/MongoDB is left untouched.

### No-Docker options and manual setup

- **Use an existing local Redis + MongoDB replica set**: set `MONGODB_URI` / `REDIS_URL` in `.env` and run `npm start`. MongoDB must be a replica set (`--replSet rs0` + `rs.initiate`), not standalone, because orders use transactions.
- **Binary overrides**: `REDIS_SERVER_BIN` (e.g. `C:\path\to\redis-server.exe`) and `MONGOD_BIN` (e.g. `C:\Program Files\MongoDB\Server\8.0\bin\mongod.exe`). If Redis is not installed, put a portable Redis build under `.local/tools/redis/` (auto-detected, gitignored).
- **Manual startup** (if you prefer not to use `local:up`):
  ```bash
  redis-server --appendonly yes --maxmemory-policy noeviction
  mongod --replSet rs0 --port 27017 --bind_ip 127.0.0.1 --dbpath C:\data\tomato-mongo
  # once, with any MongoDB client:
  mongosh --port 27017 --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
  ```
- **Verified local setup**: on Windows this repo ran with Redis 8.12.2 on `127.0.0.1:6379` and MongoDB 8.0 replica set `rs0` on `127.0.0.1:27018` (`.env` points there). Any ports work as long as `.env` matches and the ports are free.
- The local manager is plain Node and works on Windows, macOS and Linux (searches `PATH`, Homebrew/standard paths, Windows Program Files, and `.local/tools/`).

### Optional: Docker Compose alternative

If Docker with Compose is available and you prefer containers, `docker-compose.yml` starts MongoDB 8 (`rs0`) and Redis (`noeviction`) on ports 27017/6379:

```bash
docker compose up -d
cp .env.example .env   # edit JWT_SECRET; default MONGODB_URI/REDIS_URL match the compose ports
npm start
```

> **Never commit `.env`.** `.gitignore` excludes `.env`, `.env.*` (except `.env.example`) and `.local/`.

### Running a dedicated worker process

By default `npm start` runs API + SSE + BullMQ workers in one service. To split them:

```bash
# API process only
RUN_API=true RUN_WORKERS=false npm start

# Worker process only (no HTTP listener)
npm run worker        # sets RUN_API=false and starts workers + schedulers
```

---

## Environment Variables

All variables are validated at startup by `server/src/config/env.js`. See `.env.example` and the table in `PRD.md` section 4. The most important ones:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `MONGODB_URI` | `mongodb://localhost:27017/tomato_live?replicaSet=rs0` | Replica-set Mongo URI |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL (`noeviction` required for BullMQ) |
| `JWT_SECRET` | (required, min 16 chars) | HS256 signing secret |
| `ENABLE_EVAL_ACTORS` | `false` | Enables public `POST /api/eval/actors` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Webhook HMAC secret |
| `OFFER_TIMEOUT_SECONDS` | `30` | Offer expiry / timeout job delay |
| `RIDER_OFFLINE_SECONDS` | `60` | Heartbeat staleness threshold |
| `DISPATCH_RADII_KM` | `2,4,8,15` | GEOSEARCH radii |
| `DISPATCH_MAX_RETRIES` | `10` | No-rider retry cap (2s/4s/6s backoff) |
| `RUN_API` / `RUN_WORKERS` | `true` / `true` | Process role |
| `QUEUE_PREFIX` | `tomato` | Queue/rate-limit namespace |
| `LLM_API_KEY` | empty | Enables OpenAI-compatible AI support; empty = deterministic |
| `LLM_API_BASE_URL` / `LLM_MODEL` | Groq defaults | OpenAI-compatible endpoint + model |

---

## Scripts

| Command | Description |
|---|---|
| `npm start` | Start API + SSE + BullMQ workers |
| `npm run dev` | Start with `node --watch` |
| `npm run worker` | Worker-only process (`RUN_API=false`) |
| `npm run local:up` | Start local Redis + MongoDB replica set without Docker (creates `.env` if missing) |
| `npm run local:status` | Print Redis / MongoDB / API health; exits 1 when services are down |
| `npm run local:down` | Stop only the services started by `npm run local:up` |
| `npm run local:dev` | Run `local:up`, then start the server with `node --watch` |
| `npm test` | Full Vitest suite (9 files / 81 tests, sequential isolated DBs) |
| `npm run test:race` | Dispatch race suite only (`m4_dispatch_races`) |
| `npm run lint` | ESLint over the repo |
| `npm run simulate -- [flags]` | Run the real-HTTP load simulator |
| `npm run client:install` / `client:build` | Optional React/Vite client under `client/` |

---

## API Quick Reference

Base URL: `http://localhost:4000`. Full schemas and examples are served at `/docs` and `/docs/openapi.json`.

| Method & Path | Auth | Summary |
|---|---|---|
| `GET /healthz` | public | `{status,mongo,redis,workers}` |
| `GET /docs`, `GET /docs/openapi.json` | public | Swagger UI (200) and OpenAPI 3.1 JSON |
| `POST /api/auth/register` | public, rate-limited | Create user; returns `{user:{id,role,email}, token}` |
| `POST /api/auth/login` | public, rate-limited | Returns `{user, token}` |
| `POST /api/eval/actors` | public only if `ENABLE_EVAL_ACTORS=true` | Seed `{riders,restaurants,customers}` + `{near, rider_capacity}`; else 404 `NOT_FOUND` |
| `POST /api/orders` | customer/admin + `Idempotency-Key` | Create order (201), replay (200 + `X-Idempotent-Replay: true`), conflict (409) |
| `GET /api/orders/:id` | owner customer / assigned rider / restaurant owner / admin | Order view with `events`, `eta_seconds`, `eta_iso`, `rider_location`, `batch_group_id` |
| `POST /api/orders/:id/status` | role-scoped | `{status, reason?}` FSM transition |
| `GET /api/orders/:id/track` | Bearer or `?token=` | SSE: `snapshot`, then `status`/`location`/`eta`/`assignment` events + keepalive |
| `POST /api/riders/:id/location` | matching rider/admin | 5 s location ping; Redis pipeline only |
| `GET /api/riders/:id/offers` | matching rider/admin | PENDING, unexpired offers `{offers:[...]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | matching rider/admin | Atomic accept; 409 on capacity/taken/offline; 410 `OFFER_EXPIRED` |
| `POST /api/payments/webhook` | public + `X-Signature` | HMAC-verified, idempotent payment success -> PAID + ACCEPTED |
| `POST /api/support/ask` | owning customer/admin | Grounded answer with exactly 7 keys |

### Order state machine

| From | To | Allowed roles | Notes |
|---|---|---|---|
| `PLACED` | `ACCEPTED` | restaurant, admin | Requires `payment_status = PAID`, else 409 `PAYMENT_REQUIRED` |
| `PLACED` | `CANCELLED` | customer, restaurant, admin | |
| `ACCEPTED` | `READY` | restaurant, admin | Enqueues async dispatch job, returns immediately |
| `ACCEPTED` | `CANCELLED` | customer, restaurant, admin | Cancels PENDING offers |
| `READY` | `PICKED_UP` | assigned rider, admin | 409 `NO_RIDER_ASSIGNED` if unassigned |
| `READY` | `CANCELLED` | restaurant, admin | Releases rider, cancels PENDING offers, removes timeout jobs |
| `PICKED_UP` | `DELIVERED` | assigned rider, admin | Decrements `activeOrderCount` once, releases assignment |
| `PICKED_UP` | `CANCELLED` | admin only | Releases rider/capacity |
| `DELIVERED` / `CANCELLED` | any | none | 409 `INVALID_STATE_TRANSITION` |

### Error envelope

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "items", "message": "..." }],
    "request_id": "8c9d0f5e-..."
  }
}
```

`X-Request-Id` on the response always matches `error.request_id`.

---

## Payments Webhook Signing

`POST /api/payments/webhook` is mounted with `express.raw` before the JSON parser. The signature header is:

```
X-Signature: t=<unix_seconds>,v1=<hex hmac-sha256(secret, "<t>.<exact raw body>")>
```

Example payload + signing (Node):

```js
import crypto from 'node:crypto';

const secret = process.env.PAYMENT_WEBHOOK_SECRET; // whsec_aiopen_r2_test by default
const rawBody = JSON.stringify({
  id: 'evt_demo_1',
  type: 'payment.succeeded',
  data: { order_id: '<order id>', amount: 301.99 },
});
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

await fetch('http://localhost:4000/api/payments/webhook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Signature': `t=${t},v1=${v1}`,
  },
  body: rawBody,
});
```

The `amount` must match the order's `total` within 0.01, otherwise `400 AMOUNT_MISMATCH`. Duplicate event ids return `200 {"received":true,"duplicate":true}` without state changes. Signatures older/newer than `WEBHOOK_TOLERANCE_SECONDS` (300 s) return `401 WEBHOOK_TIMESTAMP_EXPIRED`.

---

## Live Tracking (SSE)

```bash
# Bearer header
curl -N -H "Authorization: Bearer $TOKEN" http://localhost:4000/api/orders/$ORDER_ID/track

# Or query token (for browser EventSource)
curl -N "http://localhost:4000/api/orders/$ORDER_ID/track?token=$TOKEN"
```

Stream frames:

```
id: 1
event: snapshot
data: {"id":"...","status":"READY","eta_seconds":312,"rider_location":{...},"events":[...]}

id: 2
event: assignment
data: {"order_id":"...","rider_id":"...","eta_seconds":...}

id: 3
event: location
data: {"order_id":"...","lat":12.97,"lng":77.59,"eta_seconds":...}

id: 4
event: eta
data: {"order_id":"...","eta_seconds":...}

id: 5
event: status
data: {"order_id":"...","status":"PICKED_UP",...}

: keepalive
```

- Event `id:` values are monotonically increasing per connection.
- Location/eta fan-out is throttled to at most one broadcast per `SSE_LOCATION_THROTTLE_MS` (2 s default) per order.
- Keepalive comments are sent every `SSE_KEEPALIVE_MS` (15 s default).
- Closing the connection unsubscribes and cleans up all Redis/timer resources.

---

## Load Simulator (CP-10 / G2)

The simulator drives a **running** server over real HTTP - no direct DB access. It seeds actors via `/api/eval/actors`, creates and pays orders, accepts offers concurrently (including deliberate capacity races), pings rider locations, advances orders to delivered, and audits server state via `GET /api/orders/:id`.

### Prerequisites
- Server running with `ENABLE_EVAL_ACTORS=true`.
- Simulator and server share `PAYMENT_WEBHOOK_SECRET` (simulator reads `.env` via `dotenv/config`; override with `--webhook-secret` or env).

### Documented command

```bash
npm run simulate -- --riders 100 --orders 300 --duration 120
```

Useful flags: `--url <base>` (default `http://127.0.0.1:4000`, or `$SIM_URL` / `$BASE_URL`), `--restaurants` (10), `--customers` (30), `--capacity` (2), `--webhook-secret`, `--poll-interval-ms` (600), `--location-interval-ms` (5000), `--pickup-delay-ms` (600), `--deliver-delay-ms` (900), `--drain-timeout-seconds` (45), `--near-lat`/`--near-lng` (paired; default = fresh random area >= ~65 km from the default eval center to avoid stale actors from prior runs), `--verbose`, `--help`.

### Verified result (local)

```
$ npm run simulate -- --riders 100 --orders 300 --duration 120
...
{
  "ok": true,
  "elapsed_seconds": 137.93,
  "orders_created": 300,
  "orders_paid": 300,
  "orders_ready": 300,
  "offers_seen": 423,
  "offers_accepted": 300,
  "batched_accepts": 261,
  "accept_conflicts": 122,
  "accept_conflicts_by_code": { "RIDER_AT_CAPACITY": 121, "OFFER_EXPIRED": 1 },
  "location_pings": 2209,
  "orders_delivered": 300,
  "orders_unfinished": 0,
  "audit": { "checked": 300, "delivered": 300, "unfinished": 0 },
  "double_assignments": 0,
  "capacity_breaches": 0,
  "assignment_mismatches": 0,
  "errors": 0,
  "violations": [],
  "error_samples": []
}
```

Exit code is `0` only when `ok` is `true` (all orders delivered, zero double assignments, zero capacity breaches, zero assignment mismatches, zero errors).

---

## Testing & Verification

```bash
npm run lint        # ESLint, exit 0 expected
npm test            # full Vitest suite: 9 files, 81 tests
```

The suite runs sequentially (`fileParallelism: false`, `singleFork: true`) and each test file boots an isolated app runtime/database/queue prefix via `startTestApp`. It expects local MongoDB (replica set) and Redis to be reachable at the URLs configured via `.env` / environment.

Coverage map:

| Suite | Tests | Covers |
|---|---|---|
| `m1_auth_errors` | 12 | Auth, JWT claims, error envelope, validation, 400 invalid ObjectIds, eval actors hook |
| `m2_state_idempotency` | 14 | Idempotent order creation, totals/menu fallback/surge, order view/ownership, full FSM and role matrix |
| `m3_locations_offline` | 5 | Location pipeline, no per-ping Mongo write, flusher bulkWrite + TTL, offline sweeper, scheduler cadence |
| `m4_dispatch_races` | 9 | Async dispatch, offer list/expiry, atomic accept, concurrent accept race, capacity race, offline rider, retries backoff |
| `m5_tracking_eta` | 6 | ETA formula, SSE Bearer/`?token=`, snapshot, event fan-out, monotonic ids, keepalive, throttle, subscription cleanup |
| `m6_payment_webhook` | 9 | Raw-body HMAC, bad/expired signature, amount mismatch, idempotent replay, PAID + ACCEPTED + dispatch |
| `m7_ai_support` | 8 | Seven delay reasons, deterministic tools, 7-key response, ownership, LLM tool-calling path, grounding guardrail, fallback |
| `bonus_features` | 7 | B1 batching thresholds, B2 surge + widened radius, B3 sliding windows/headers/429/Retry-After |
| `eval_contract` | 11 | Black-box CP-0/CP-9 acceptance contract (health/docs/OpenAPI `$ref` resolution, exact actor shapes, status codes, SSE, cancellation matrix, eval disabled 404) |

Run a single suite: `npx vitest run m4_dispatch_races`.

---

## Deploying (Render) and Publishing (CP-12)

> Local git commit is prepared (CP-11). Creating the GitHub repository and deploying to Render are intentionally left to you; nothing is pushed or deployed automatically. Render runs Node directly, so Docker/Compose is not required for deployment either.

### 1. Publish to GitHub

```bash
# Create an empty repository on GitHub (pick one):
gh repo create tomato-live --public --source=. --remote=origin --push
# or create it in the GitHub UI and then:
git remote add origin https://github.com/<your-user>/tomato-live.git
git branch -M main
git push -u origin main
```

Verify no secrets are tracked before pushing:

```bash
# Bash
git ls-files | grep -x '.env'   # must print nothing
# PowerShell
git ls-files | Select-String -Pattern '^\.env$'   # must print nothing
```

### 2. Provision managed MongoDB + Redis

- **MongoDB Atlas** (free M0 is a replica set): create a cluster, DB user, allow Render egress (or `0.0.0.0/0` for demo), copy URI:
  `mongodb+srv://<user>:<pass>@<cluster>/tomato_live?retryWrites=true&w=majority`
- **Redis** (Render Key Value, Upstash, etc.): must allow `maxmemory-policy noeviction` for BullMQ; copy the URL (`rediss://...` if TLS).

### 3. Create the Render Web Service

- New > Web Service, connect the GitHub repo (or use a `render.yaml` Blueprint).
- Runtime: Node. Build command: `npm ci`. Start command: `npm start`. Health check path: `/healthz`.
- Environment variables:

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `MONGODB_URI` | Atlas replica-set URI |
| `REDIS_URL` | managed Redis URL |
| `JWT_SECRET` | 32+ random characters |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (or your secret) |
| `ENABLE_EVAL_ACTORS` | `true` (only if the evaluation harness calls `/api/eval/actors`; otherwise `false`) |
| `RUN_API` | `true` |
| `RUN_WORKERS` | `true` |
| `QUEUE_PREFIX` | `tomato` |
| `LLM_API_KEY` | optional (leave empty for deterministic support) |
| Other tuning vars | defaults from `.env.example` are fine |

- Deploy, then verify from your machine:

```bash
curl https://<your-service>.onrender.com/healthz
curl -I https://<your-service>.onrender.com/docs
curl https://<your-service>.onrender.com/docs/openapi.json
```

- Optional live smoke with the simulator:

```bash
npm run simulate -- --url https://<your-service>.onrender.com --riders 20 --orders 60 --duration 30
```

Share the live base URL with the evaluator (CP-12 hand-off).

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Startup fails with transaction / replica set error | MongoDB must run as a replica set (`--replSet rs0` + `rs.initiate`), not standalone. |
| Health `workers: false` or dispatch never runs | Ensure `RUN_WORKERS=true` in at least one process, and Redis is reachable. |
| `npm run local:up` says `redis-server was not found` | Put a portable Redis build under `.local/tools/redis/`, install Memurai/Redis, or set `REDIS_SERVER_BIN`. |
| `npm run local:up` says port is a standalone MongoDB | Stop the standalone service or set `MONGODB_URI` to a free port (e.g. `27018`) and rerun `npm run local:up`; transactions require `--replSet`. |
| BullMQ warns about `maxRetriesPerRequest` | Code already sets `maxRetriesPerRequest: null` on the queue connection; don't replace it with the plain API Redis client. |
| `TRANSACTION_ABORTED` / Redis `MISCONF` evictions | Set Redis `maxmemory-policy noeviction`. |
| `/docs` redirects or UI is blank | This repo serves `/docs` directly with HTTP 200 and injects `<base href="/docs/">`; make sure you're on current code and hit `/docs/openapi.json` for the spec. |
| `POST /api/eval/actors` returns 404 `NOT_FOUND` | Set `ENABLE_EVAL_ACTORS=true` on the server and restart. |
| Webhook returns 401 `INVALID_SIGNATURE` | Sign `${t}.${rawBody}` exactly as sent (no re-serialization) with `PAYMENT_WEBHOOK_SECRET`. |
| Simulator leaves unfinished orders | Increase `--drain-timeout-seconds` (offer timeouts can take up to 30 s) and ensure enough riders/capacity for the order rate. |
| Simulator sees foreign offers | Use a fresh `--near-lat/--near-lng` (default is fresh area) or restart with a clean eval namespace; old online actors from prior runs may otherwise receive offers. |

---

## License

Private evaluation project (`"private": true`). Do not commit secrets or `.env`.
