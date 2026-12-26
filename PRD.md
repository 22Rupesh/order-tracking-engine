# Tomato Live - Product Requirements Document (PRD)

Version: 1.1
Status: Implemented and locally verified (CP-0 through CP-11) + bundled React website (`client/`) served at `/`
Runtime: Node.js >= 20 (verified on Node 22.19), Express 5 (ESM), MongoDB 8.0 replica set + Mongoose 8, Redis 7.4+/Valkey (verified on Redis 8.12) + ioredis + BullMQ 5, Zod, Swagger UI / OpenAPI 3.1, React 19 + Vite 8 website.

---

## 1. Overview

Tomato Live is a concurrency-safe food-delivery order dispatch and live-tracking backend. It exposes a REST API for customers, restaurants, riders and admins, an SSE gateway for live order tracking, a signed payment webhook, a grounded AI support endpoint, and bonus capabilities: route batching (B1), demand/supply surge pricing (B2) and Redis sliding-window rate limits (B3). A bundled React website (landing page + interactive live-order demo in `client/`) is served by the same service at `/`.

The service is deployable as a single process (`server/src/server.js`) that runs:

- the Express API + SSE gateway,
- the BullMQ dispatch worker,
- the BullMQ offer-timeout worker,
- the BullMQ maintenance worker with repeatable schedulers (location flusher, offline sweeper, surge calculator),
- and Redis pub/sub fan-out for tracking.

A dedicated worker-only entrypoint (`server/src/worker.js`, equivalent to `RUN_API=false`) is also supported. The API process must never run dispatch or matching logic synchronously inside an HTTP handler; it only enqueues BullMQ jobs.

---

## 2. Goals and Non-Goals

### Goals
- Deterministic, race-free assignment of a rider to an order under concurrent HTTP load and multiple concurrent accept attempts.
- Enforced rider capacity (`activeOrderCount <= capacity`) without double assignment.
- Atomic order state transitions with role and ownership enforcement.
- Live tracking with SSE (monotonic event ids, keepalive, clean unsubscribe, zero Redis subscription leaks).
- Payment webhook integrity via HMAC-SHA256 over raw request bytes, replay protection and idempotency.
- Grounded AI order support with deterministic tools and a safe fallback when no LLM is configured.
- Bounded Redis memory for BullMQ jobs (bounded `removeOnComplete` / `removeOnFail`).
- Complete self-verification via black-box tests and a real-HTTP load simulator.

### Non-Goals
- A full payments provider integration or refunds (only the signed webhook contract).
- Multi-region/cross-tenant sharding.
- A required frontend for the evaluation contract. A React/Vite website (`client/`) is bundled and served at `/` for humans, but all evaluator checkpoints remain API-only; the interactive `/demo` page is a thin client of the public API plus one eval-gated demo-payment helper.

---

## 3. Architecture

```
Browser Website (React 19 + Vite, client/dist) / Simulator / Eval Harness
        |  HTTP + SSE
        v
Express 5 API (server/src/app.js)
  |- requestId, CORS, error envelope
  |- raw-body router: POST /api/payments/webhook (mounted before express.json)
  |- /docs + /docs/openapi.json (OpenAPI 3.1)
  |- /healthz
  |- /api/auth  /api/eval  /api/orders  /api/orders/:id/track
  |- /api/riders  /api/support  /api/web/demo (website helper, eval-gated)
  |- / + /demo -> static client/dist SPA (fallback 302 /docs when not built)
        |
        +--> MongoDB 8 replica set (transactions, unique indexes, TTL)
        +--> Redis (GEO, hashes, sorted sets, sets, pub/sub, rate limits, surge)
        +--> BullMQ queues (dispatch, offer-timeout, maintenance + schedulers)
                    |
                    +--> in-process workers (or dedicated worker process)
```

### Core invariants
1. HTTP handlers never run dispatch/matching synchronously. `ACCEPTED -> READY` enqueues a `dispatch` job and returns immediately. Payment success enqueues dispatch as part of becoming `ACCEPTED`.
2. Order transitions and rider acceptance use MongoDB multi-document transactions and atomic conditional updates.
3. No order can have more than one `ACTIVE` `DispatchAssignment`; no order can have more than one `PENDING` offer at a time (unique partial indexes).
4. A rider's `activeOrderCount` is incremented in the same transaction that accepts an offer, only when `isOnline === true` and `activeOrderCount < capacity`, and decremented exactly once at delivery or release.
5. Every non-2xx JSON response uses the canonical error envelope and `X-Request-Id` equals `error.request_id`.
6. Malformed Mongo ObjectIds return 400, never 500.

---

## 4. Configuration (Environment Variables)

All variables are parsed/validated by `server/src/config/env.js` (Zod). `.env.example` documents defaults. Never commit a real `.env`.

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `4000` | HTTP listen port |
| `NODE_ENV` | `development` | `development` / `test` / `production` |
| `MONGODB_URI` | `mongodb://localhost:27017/tomato_live?replicaSet=rs0` | Must point to a replica set (transactions) |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ requires `maxmemory-policy noeviction` |
| `JWT_SECRET` | (required, min 16 chars) | Use 32+ random chars in production; HS256 |
| `JWT_EXPIRES_IN` | `24h` | JWT lifetime |
| `ENABLE_EVAL_ACTORS` | `false` | Public `POST /api/eval/actors` enabled only when `true`; otherwise 404 `NOT_FOUND` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for webhook + simulator |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Reject stale signatures with 401 `WEBHOOK_TIMESTAMP_EXPIRED` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Offer expiry and timeout job delay |
| `RIDER_OFFLINE_SECONDS` | `60` | Heartbeat staleness threshold for sweeper/dispatch |
| `DISPATCH_RADII_KM` | `2,4,8,15` | GEOSEARCH radii ascending (surge starts at the 2nd radius) |
| `DISPATCH_MAX_RETRIES` | `10` | Max no-rider dispatch retries; backoff `min((attempt+1)*2000, 6000)` ms = 2s, 4s, 6s, 6s... |
| `DELIVERY_FEE` | `2.99` | Flat fee added after surge |
| `BASE_SPEED_KMH` | `25` | Default rider speed for ETA |
| `DEFAULT_RIDER_CAPACITY` | `2` | Default capacity for rider registration / eval actors |
| `BATCH_RESTAURANT_RADIUS_KM` | `1.0` | B1: max restaurant-to-restaurant gap |
| `BATCH_DETOUR_KM` | `2.0` | B1: max dropoff-to-dropoff detour |
| `SURGE_MAX_MULTIPLIER` | `2.0` | B2 cap (range 1.0-2.0) |
| `SURGE_CALC_INTERVAL_MS` | `10000` | B2 recalculation period |
| `LOC_FLUSH_INTERVAL_MS` | `10000` | Location flusher periodic cadence |
| `OFFLINE_SWEEP_INTERVAL_MS` | `10000` | Offline sweeper cadence (configurable; task guidance mentions a 60s staleness threshold and periodic sweeps) |
| `SSE_KEEPALIVE_MS` | `15000` | `: keepalive` comment interval |
| `SSE_LOCATION_THROTTLE_MS` | `2000` | Max one location/eta SSE broadcast per order per window |
| `TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS` | `900` | Delay classifier threshold for `TRAFFIC_OR_DISTANCE` |
| `RATE_LIMIT_ENABLED` | `true` | Enable B3 sliding-window limits |
| `RATE_LIMIT_ORDERS_PER_MIN` | `60` | Per customer on `POST /api/orders` |
| `RATE_LIMIT_SUPPORT_PER_MIN` | `10` | Per user on `POST /api/support/ask` |
| `RATE_LIMIT_AUTH_PER_MIN` | `20` | Per IP on each auth bucket (register, login separately) |
| `RATE_LIMIT_LOCATION_PER_MIN` | `300` | Per rider on location pings |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window |
| `RUN_WORKERS` | `true` | Start BullMQ workers in this process |
| `RUN_API` | `true` | Start HTTP listener (`false` = worker-only) |
| `QUEUE_PREFIX` | `tomato` | Namespace for queues, schedulers, rate-limit keys |
| `LLM_API_BASE_URL` | `https://api.groq.com/openai/v1` | OpenAI-compatible base URL |
| `LLM_API_KEY` | `""` | Empty -> deterministic grounded fallback only |
| `LLM_MODEL` | `openai/gpt-oss-20b` | Model id |
| `LLM_TIMEOUT_MS` | `8000` | Upstream timeout; any failure falls back deterministically |

`APP_NAME` is listed in `.env.example` for deployment metadata and is not parsed by the runtime.

Local launcher-only variables (consumed by `scripts/local-services.js`, not by the server): `REDIS_SERVER_BIN` (override redis-server executable), `MONGOD_BIN` (override mongod executable), `TOMATO_LOCAL_DIR` (data/log/pid directory, default `.local`).

---

## 5. Error Contract

Every non-2xx JSON response is:

```json
{
  "error": {
    "code": "MACHINE_READABLE_CODE",
    "message": "Human readable explanation",
    "details": null,
    "request_id": "uuid"
  }
}
```

- `X-Request-Id` response header equals `error.request_id`. A caller-supplied `X-Request-Id` is echoed when present.
- Invalid JSON -> 400 `INVALID_JSON`.
- Zod validation failures -> 400 `VALIDATION_ERROR` with `details` describing issues.
- Invalid Mongo ObjectId path/body values -> 400 `VALIDATION_ERROR` (never 500).
- Unknown route -> 404 `NOT_FOUND`.
- Missing/invalid/expired JWT -> 401 `UNAUTHORIZED` / `INVALID_TOKEN`.
- Authenticated but role/ownership not allowed -> 403 `FORBIDDEN`.
- Missing resources -> 404 `NOT_FOUND`, `ORDER_NOT_FOUND`, `OFFER_NOT_FOUND`, `RIDER_NOT_FOUND`, `RESTAURANT_NOT_FOUND`.
- Rate limited -> 429 `RATE_LIMITED` with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`.
- Unexpected errors -> 500 `INTERNAL_ERROR` (no stack trace leaked).

Common domain codes: `MISSING_IDEMPOTENCY_KEY`, `IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_IN_PROGRESS`, `PAYMENT_REQUIRED`, `INVALID_STATE_TRANSITION`, `NO_RIDER_ASSIGNED`, `OFFER_ALREADY_RESOLVED`, `OFFER_CANCELLED`, `OFFER_EXPIRED` (410), `ORDER_ALREADY_ASSIGNED`, `RIDER_AT_CAPACITY`, `RIDER_OFFLINE`, `INVALID_SIGNATURE`, `WEBHOOK_TIMESTAMP_EXPIRED`, `AMOUNT_MISMATCH`, `CONCURRENT_MODIFICATION`, `EMAIL_ALREADY_EXISTS`, `INVALID_CREDENTIALS`.

---

## 6. API Contract

Base URL local: `http://localhost:4000`. All JSON except the payment webhook requires raw bytes and SSE. Auth is `Authorization: Bearer <JWT>` unless noted.

### 6.1 Health and Docs

- `GET /healthz` -> 200 when Mongo connected, Redis PONG and workers running, else 503:
  ```json
  { "status": "ok", "mongo": "connected", "redis": "ready", "workers": true }
  ```
- `GET /docs` -> 200 HTML Swagger UI directly (no 301 redirect); includes `<base href="/docs/">` so assets resolve.
- `GET /docs/openapi.json` -> 200 JSON OpenAPI 3.1.0 with resolvable local component `$ref`s.
- `GET /openapi.json` -> 302 to `/docs/openapi.json`.
- `GET /` -> 200 HTML website (`client/dist/index.html`) when the client has been built; otherwise 302 to `/docs`. Never a 404 JSON error.
- `GET /demo` (and other extension-less non-API GET paths) -> 200 HTML SPA shell when built; `/api/*`, `/docs*`, `/healthz` and missing static files keep their normal JSON 404/handlers.
- The website build is an optional artifact (`client/dist` is gitignored). The 13 OpenAPI paths below remain the complete evaluator contract; the website-only helper in section 6.9 is intentionally not added to `/docs/openapi.json`.

### 6.2 Auth

- `POST /api/auth/register` (public, rate-limited per IP):
  Request `{ email, password (min 6), role: customer|restaurant|rider|admin, name?, capacity? (rider 1..20, default DEFAULT_RIDER_CAPACITY) }`
  Response 201: `{ user: { id, role, email }, token }`. Duplicate email -> 409 `EMAIL_ALREADY_EXISTS`.
- `POST /api/auth/login` (public, rate-limited per IP):
  Request `{ email, password }` -> 200 `{ user: { id, role, email }, token }`. Bad credentials -> 401 `INVALID_CREDENTIALS`.
- JWT: HS256 signed with `JWT_SECRET`; payload includes `sub` (user id), `role`, `iat`, `exp`.

### 6.3 Eval Actors Hook (evaluation/test seam)

- `POST /api/eval/actors` (public only when `ENABLE_EVAL_ACTORS=true`; otherwise 404 `NOT_FOUND`).
- Request:
  ```json
  { "riders": 10, "restaurants": 3, "customers": 5,
    "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
  ```
  Defaults: 1 rider, 1 restaurant, 1 customer, capacity `DEFAULT_RIDER_CAPACITY`, `near = { lat: 12.9716, lng: 77.5946 }`.
- Response 201:
  ```json
  {
    "riders": [{ "id": "<rider User id>", "token": "<JWT>", "capacity": 2 }],
    "restaurants": [{ "id": "<Restaurant document id>", "token": "<owner User JWT>" }],
    "customers": [{ "id": "<customer User id>", "token": "<JWT>" }]
  }
  ```
  Important semantics:
  - A restaurant actor's `id` is the **Restaurant document `_id`** (used as `restaurant_id` when creating orders), while its `token` is the owner **User** JWT (`sub` = owner User id; owner User has `restaurantId = restaurant._id`; `Restaurant.ownerId = owner User id`).
  - Riders are inserted online in MongoDB, seeded into Redis GEO within 50-400 m jitter around `near`, with `riders:last_seen` heartbeat, `rider:meta:<id>`, `riders:dirty` and membership in `riders:online`.
  - Restaurants are created with a 4-item default menu (Margherita Pizza 299, Garlic Bread 149, Tomato Pasta 249, Coke 60).

### 6.4 Orders

- `POST /api/orders` (customer or admin; `Idempotency-Key` header required; rate-limited per customer):
  - Request: `{ restaurant_id, items: [{ name, price?, qty? }], delivery_address?: { lat, lng, text? }, dropoff?: { lat, lng, text? } }`.
  - `price` omitted -> looked up by name from restaurant menu (else 0); `qty` defaults 1.
  - `subtotal = round2(sum(price * qty))`; `surge_multiplier` read from `surge:zone:<geohash5(restaurant)>` clamped 1..2 (default 1.0); `delivery_fee = round2(DELIVERY_FEE)`; `total = round2(subtotal * surge_multiplier + delivery_fee)`.
  - Delivery dropoff: `delivery_address`, else `dropoff`, else a deterministic point 3 km from the restaurant.
  - Success: 201 with order view (top-level string `id`, string `status` = `PLACED`, numeric `total`, `payment_status` = `PENDING`, ...).
  - Replay with same key + same payload -> 200 with the identical stored body and header `X-Idempotent-Replay: true`.
  - Same key + different payload -> 409 `IDEMPOTENCY_CONFLICT`.
  - Missing header -> 400 `MISSING_IDEMPOTENCY_KEY`.
  - Concurrent identical requests: exactly one order (`IdempotencyKey` unique on `(key, userId)` + transaction; TTL 24h).
- `GET /api/orders/:id` (authenticated owner customer, assigned rider, restaurant owner, admin):
  - Order view keys include: `id`, `customer_id`, `restaurant_id`, `status`, `payment_status`, `items`, `subtotal`, `delivery_fee`, `surge_multiplier`, `total`, `assigned_rider_id`, `assigned_at`, `batch_group_id`, `delivery_address`, `eta_seconds`, `eta_iso`, `distance_km`, `rider_location` (`{lat,lng,heading,speed_kmh,updated_at}` or null), `dispatch_attempt`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`, `paid_at`, `cancel_reason`, `events` (serialized `OrderEvent`s with `id,type,from,to,actor_id,actor_role,reason,metadata,created_at`), `created_at`, `updated_at`.
  - `eta_seconds` / `eta_iso` computed dynamically via `computeEta`; terminal orders have `eta_seconds = 0`, `eta_iso = null`.
- `POST /api/orders/:id/status` (authenticated; `{ status, reason? }`):
  - See FSM in section 7.

### 6.5 Riders

- `POST /api/riders/:id/location` (matching rider or admin; admin id existence check -> 404 `RIDER_NOT_FOUND`; rate-limited per rider):
  - Request `{ lat, lng, heading?, speed_kmh?, timestamp? }`.
  - Single Redis pipeline:
    1. `GEOADD riders:geo lng lat <riderId>`
    2. `HSET rider:meta:<id> lat lng heading speed updatedAt`
    3. `ZADD riders:last_seen <nowMs> <riderId>`
    4. `SADD riders:dirty <riderId>`
    5. `SADD riders:online <riderId>`
  - No MongoDB location write on the per-ping hot path (MongoDB is updated by the batched flusher).
  - Response 200 `{ ok: true, rider_id, lat, lng, heading, speed_kmh, updated_at, online: true }` (shape documented in OpenAPI).
  - SSE broadcast of location/eta to orders assigned to this rider is throttled per order (`SSE_LOCATION_THROTTLE_MS`).
- `GET /api/riders/:id/offers` (matching rider or admin):
  - Response 200 `{ offers: [{ offer_id, order_id, expires_at, distance_km, batched }] }` containing only `PENDING` offers with `expiresAt > now`.
- `POST /api/riders/:id/offers/:offerId/accept` (matching rider or admin):
  - Atomic MongoDB transaction: flips Offer `PENDING -> ACCEPTED` only if unexpired, assigns Order `assignedRiderId` only if null, increments Rider `activeOrderCount` only if online and below capacity, inserts unique `ACTIVE` `DispatchAssignment`, creates a shared `batch_group_id` when `batched` (B1), records events, publishes SSE assignment.
  - Response 200:
    ```json
    { "offer_id": "...", "order_id": "...", "status": "ACCEPTED",
      "rider_active_count": 1, "batched": false, "batch_group_id": null }
    ```
  - 410 `OFFER_EXPIRED` if past `expiresAt` (checked even before the timeout job fires);
  - 409 `OFFER_ALREADY_RESOLVED` / `OFFER_CANCELLED` / `ORDER_ALREADY_ASSIGNED` / `RIDER_AT_CAPACITY` / `RIDER_OFFLINE`.

### 6.6 Live Tracking SSE

- `GET /api/orders/:id/track` (auth via `Authorization: Bearer <jwt>` OR `?token=<jwt>`; ownership/roles as `GET /api/orders/:id`).
- Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
- Frame format: `id: <n>\nevent: <name>\ndata: <json>\n\n` with monotonically increasing integer ids per connection.
- Initial event `event: snapshot` with the order view, then fan-out via Redis Pub/Sub `order:track:<orderId>` for `status`, `location`, `eta`, `assignment` (and `offer_created`, `offer_expired`, `rider_offline`, `batch_updated`, `dispatch_retry` where applicable).
- `: keepalive\n\n` comment every `SSE_KEEPALIVE_MS` (15s default).
- Location broadcasts to subscribers are throttled at most once per `SSE_LOCATION_THROTTLE_MS` (2s default) per order.
- On disconnect, the Redis subscriber connection and timers are cleaned up; tests assert zero leaked subscriptions.

### 6.7 Payments Webhook

- `POST /api/payments/webhook` (public; raw body captured before JSON parsing; limit 1mb).
- Header `X-Signature: t=<unix_seconds>,v1=<hex>` where `v1 = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")` using the exact raw request bytes.
- Missing/bad signature -> 401 `INVALID_SIGNATURE`. Timestamp older/newer than `WEBHOOK_TOLERANCE_SECONDS` (300s) -> 401 `WEBHOOK_TIMESTAMP_EXPIRED`.
- Body: `{ id, type: "payment.succeeded", data: { order_id, amount } }`.
- Amount must match `order.total` within 0.01 -> else 400 `AMOUNT_MISMATCH`.
- Idempotent via unique `ProcessedWebhookEvent(eventId)`: duplicate -> 200 `{ received: true, duplicate: true }` with no state change.
- Success: in a transaction atomically set `paymentStatus = PAID`, `paidAt`, record payment event, and transition `PLACED -> ACCEPTED` (if still `PLACED`) and enqueue async dispatch. Returns 200 `{ received: true, duplicate: false, event_id, order_id, status, payment_status: "PAID" }`.
- Raw body is parsed/validated after signature verification; malformed JSON -> 400 `INVALID_JSON`.

### 6.8 Grounded AI Support

- `POST /api/support/ask` (authenticated customer owning the order, or admin; rate-limited per user):
  - Request `{ order_id, question }` (question 1..1000 chars).
  - Response 200 with **exactly 7 keys**:
    ```json
    {
      "answer": "string",
      "order_id": "...",
      "status": "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED",
      "delay_reason": "ON_TIME|PAYMENT_PENDING|RESTAURANT_PREP_DELAY|NO_RIDER_AVAILABLE|RIDER_OFFLINE|TRAFFIC_OR_DISTANCE|CANCELLED",
      "eta_seconds": 0,
      "tool_calls_used": ["get_order_status", "get_order_events", "get_rider_eta", "classify_delay_reason"],
      "grounded": true
    }
    ```
  - Deterministic tools (single source of truth):
    - `get_order_status(order_id)`
    - `get_order_events(order_id)`
    - `get_rider_eta(order_id)`
    - `classify_delay_reason(order_id)`
  - Delay reasons (7): `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, `TRAFFIC_OR_DISTANCE`, `CANCELLED`.
  - Optional LLM layer: when `LLM_API_KEY` is set, an OpenAI-compatible tool-calling loop (max 4 rounds, timeout `LLM_TIMEOUT_MS`) answers using those tools. A post-validation grounding guardrail requires any known status enum mentioned in the answer to equal the live DB status; upstream failure/timeout/ungrounded output falls back to the deterministic answer. With `LLM_API_KEY` empty the deterministic answer is always returned.
  - Ownership: other customers and non-customer/non-admin roles -> 403 `FORBIDDEN`.

### 6.9 Website Demo Helper (bundled React client)

The bundled website (`client/`, built into `client/dist`) is a landing page at `/` and an interactive demo at `/demo`. Every demo action except payment calls the public endpoints above with tokens from `/api/auth/*` or `/api/eval/actors`. To let the browser simulate a successful payment without exposing `PAYMENT_WEBHOOK_SECRET`, Express adds one website-only helper:

- `POST /api/web/demo/pay/:id` (authenticated order owner customer or admin; disabled with 404 `NOT_FOUND` unless `ENABLE_EVAL_ACTORS=true`):
  - Builds the deterministic payload `{ id: "evt_demo_<orderId>", type: "payment.succeeded", data: { order_id, amount: order.total } }`, signs the raw bytes with HMAC-SHA256 (`t=<now>,v1=<hex>` over `${t}.${rawBody}`) using the server's `PAYMENT_WEBHOOK_SECRET`, and runs the real `processPaymentWebhook` (signature check, idempotency record, amount check, atomic `PAID` + `PLACED -> ACCEPTED` transaction, dispatch enqueue, SSE events).
  - Response 200: `{ received, duplicate, event_id?, order_id, status, payment_status, demo: true }` (mirrors `/api/payments/webhook`; `duplicate: true` when the order is already `PAID` or the event was processed before, with no further state change).
  - Errors use the canonical envelope: 400 `VALIDATION_ERROR`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `ORDER_NOT_FOUND` / `NOT_FOUND` (disabled), 409 `ORDER_NOT_PAYABLE` for an unpaid `CANCELLED`/`DELIVERED` order. Any order already `PAID` returns the 200 duplicate response first (no state change), even after delivery.
  - Intentionally excluded from `/docs/openapi.json` so the evaluator's exact 13-path OpenAPI assertion stays unchanged.
- Client autopilot: using the eval restaurant/rider tokens it marks `READY`, polls rider offers, accepts, streams location pings, marks `PICKED_UP` and `DELIVERED`, and heartbeats idle riders every 12 s. The page tracks the order via `GET /api/orders/:id/track?token=<customer JWT>` (SSE) plus 1.8 s polling.
- The `/demo` page is fully functional only when the server has `ENABLE_EVAL_ACTORS=true`; the landing page and docs work regardless.

---

## 7. Order State Machine

`orderService.TRANSITIONS` (implemented in `server/src/services/orderService.js`).

| From | To | Allowed actor | Preconditions / side effects |
|---|---|---|---|
| PLACED | ACCEPTED | restaurant owner / admin | Requires `payment_status = PAID`, else 409 `PAYMENT_REQUIRED` |
| PLACED | CANCELLED | customer / restaurant / admin | Sets `cancelReason`, publishes status |
| ACCEPTED | READY | restaurant / admin | Enqueues async BullMQ dispatch; response immediate |
| ACCEPTED | CANCELLED | customer / restaurant / admin | Cancels pending offers |
| READY | PICKED_UP | assigned rider / admin | Requires `assignedRiderId`; else 409 `NO_RIDER_ASSIGNED` |
| READY | CANCELLED | restaurant / admin | Releases assigned rider, marks assignment `RELEASED`, cancels only `PENDING` offers (already `ACCEPTED` offers remain `ACCEPTED`), removes offer-timeout jobs |
| PICKED_UP | DELIVERED | assigned rider / admin | Decrements rider `activeOrderCount` exactly once, releases assignment |
| PICKED_UP | CANCELLED | admin only | Releases rider, decrements capacity, cancels pending offers |
| DELIVERED / CANCELLED | any | none | 409 `INVALID_STATE_TRANSITION` (terminal) |

- Wrong role/actor -> 403 `FORBIDDEN`.
- Order missing -> 404 `ORDER_NOT_FOUND` (or `NOT_FOUND` in some routes; both use envelope).
- Cancellation semantics: only PENDING offers become CANCELLED; already-ACCEPTED offers remain ACCEPTED.
- Conditional updates (`_id` + expected status) prevent lost updates; conflicts surface as `CONCURRENT_MODIFICATION` / `INVALID_STATE_TRANSITION`.

---

## 8. Dispatch, Offers and Concurrency

### 8.1 Async dispatch pipeline (`dispatchService.runDispatch`)
1. Job is enqueued by `orderService` on `ACCEPTED -> READY` and after payment `PLACED -> ACCEPTED` (BullMQ `dispatch` queue, bounded `removeOnComplete`/`removeOnFail`).
2. Worker checks Order is `READY`, has no `assignedRiderId`, is not cancelled, and has no live `PENDING` offer (dedupe index prevents duplicates).
3. Finds candidate riders with `GEOSEARCH riders:geo FROMLONLAT <restaurant> BYRADIUS <r> km ASC WITHDIST COUNT 50` across radii `[2, 4, 8, 15]` km (under surge `> 1.05`, starts at the second radius -> `[4, 8, 15]`, widening sooner).
4. Filters candidates: fresh heartbeat (`riders:last_seen >= now - RIDER_OFFLINE_SECONDS`), `isOnline === true`, `activeOrderCount < capacity`, not in `excludedRiderIds`.
5. Selection: prefers B1-batchable riders (`activeOrderCount === 1`, `capacity >= 2`, active restaurant within `BATCH_RESTAURANT_RADIUS_KM` = 1 km, dropoff detour within `BATCH_DETOUR_KM` = 2 km), then nearest free rider (`activeOrderCount === 0`), preferring riders without a live pending offer to spread load; riders holding a pending offer remain a fallback.
6. Creates exactly one `PENDING` offer with `expiresAt = now + OFFER_TIMEOUT_SECONDS`, enqueues an `offer-timeout` job at `expiresAt`, records `OFFER_CREATED`, publishes `offer_created` SSE and rider event.
7. If no rider: record `NO_RIDER_AVAILABLE` diagnostic event, publish `dispatch_retry`; if `attempt < DISPATCH_MAX_RETRIES` enqueue next attempt with delay `min((attempt+1)*2000, 6000)` ms (2s, 4s, 6s, 6s...), else stop with retries exhausted.
8. Offer timeout job (`runOfferTimeout`): atomically marks PENDING offer `EXPIRED` if still pending and expired, adds rider to order `excludedRiderIds`, records `OFFER_EXPIRED`, publishes SSE and re-enqueues dispatch (up to max retries). Accepting an expired offer is rejected with 410 `OFFER_EXPIRED` even before the job runs.

### 8.2 Accept transaction (`acceptOffer`)
Within a MongoDB transaction:
- Re-load Offer and Order; recompute `now` on every transaction retry.
- Validate rider matches, offer PENDING, not expired (`410 OFFER_EXPIRED`), order not cancelled/assigned, rider online (`409 RIDER_OFFLINE`), capacity (`409 RIDER_AT_CAPACITY`).
- Conditional update Offer `PENDING -> ACCEPTED` with `expiresAt > now`; conditional update Order set `assignedRiderId` only where null.
- Insert `DispatchAssignment` (`ACTIVE`); unique partial index ensures one ACTIVE assignment per order.
- Increment Rider `activeOrderCount` only when `isOnline && activeOrderCount < capacity` (conditional `findOneAndUpdate`) and push order id to `activeOrderIds`.
- B1: if offer is `batched`, link order and its paired existing order with a shared `batch_group_id`; record `ORDER_BATCHED` / `batch_updated`.
- Record `OFFER_ACCEPTED`, `STATUS_CHANGED`/assignment event, publish SSE `assignment` and order events, clear rider active cache.
- Commit; retries transient transaction errors.

Capacity race test: 3 simultaneous accepts for a capacity-2 rider yield exactly 2 successes and 1 `409 RIDER_AT_CAPACITY`; no double assignment. Full load simulation with 100 riders / 300 orders yields `double_assignments: 0`, `capacity_breaches: 0`, `assignment_mismatches: 0`.

---

## 9. Locations, Flushing, Offline Sweeper and Maintenance

### 9.1 Hot path
- `POST /api/riders/:id/location` performs a single Redis pipeline (GEOADD, HSET rider:meta, ZADD last_seen, SADD dirty, SADD online) and never writes the location to MongoDB per ping.
- Optional rider fields: `heading`, `speed_kmh`, `timestamp`.

### 9.2 Maintenance schedulers (BullMQ repeatable jobs, maintenance queue)
| Job | Cadence (default) | Behavior |
|---|---|---|
| `loc-flusher` | every `LOC_FLUSH_INTERVAL_MS` (10s) | SPOP dirty riders in batches (up to 500 x 5), build an unordered `bulkWrite` updating `User.lastLocation` and insert sampled `RiderLocationLog` docs; `RiderLocationLog` has a 7-day TTL index (`expireAfterSeconds = 604800`). |
| `offline-sweeper` | every `OFFLINE_SWEEP_INTERVAL_MS` (10s) | Atomically evicts riders whose `riders:last_seen` < now - `RIDER_OFFLINE_SECONDS` via Lua guard (never races a fresh ping): ZREM last_seen, ZREM geo, SREM online, DEL rider:meta. Sets Mongo `isOnline=false`, expires their PENDING offers, re-dispatches pending orders, records `RIDER_OFFLINE`, notifies assigned active orders' tracking streams. |
| `surge-calc` | every `SURGE_CALC_INTERVAL_MS` (10s) | B2 demand/supply per geohash5 cell; writes `surge:zone:<geohash5>` with TTL 120s; multiplier clamped 1.0-2.0. |

---

## 10. Bonus Features

### B1 - Route batching
- A second READY order can be offered to a rider with exactly one active order and `capacity >= 2` when:
  - existing restaurant and new restaurant are within `BATCH_RESTAURANT_RADIUS_KM` (1.0 km),
  - dropoff-to-dropoff detour is within `BATCH_DETOUR_KM` (2.0 km).
- Offer has `batched: true`; on accept both orders share a `batch_group_id`; `AcceptOfferResponse.batched === true`; events `ORDER_BATCHED` and SSE `batch_updated` are emitted. Orders outside either threshold are not batched (`batched: false`, `batch_group_id: null`).

### B2 - Surge pricing and widened radius
- `computeSurge` computes demand/supply by `geohash5` every 10s (and uses the same logic in tests), clamps multiplier to `[1.0, SURGE_MAX_MULTIPLIER=2.0]`, stores in Redis `surge:zone:<geohash5>`.
- New order totals multiply subtotal by the restaurant zone's surge multiplier then add `DELIVERY_FEE` (`total = round2(subtotal * surge + deliveryFee)`).
- Dispatch under surge (`> 1.05`) skips the smallest radius and searches wider radii immediately.

### B3 - Redis sliding-window rate limits
- Implemented with a Redis Lua script (ZSET log per bucket; `ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` + `PEXPIRE`), returning allowed/remaining/retry-after atomically.
- On every response: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; on 429: `Retry-After` and envelope code `RATE_LIMITED`.
- Buckets:
  - orders: per customer (fallback IP) on `POST /api/orders` (60/min);
  - auth: per IP per route (`register` and `login` separate buckets, 20/min each);
  - location: per rider on `POST /api/riders/:id/location` (300/min);
  - support: per user on `POST /api/support/ask` (10/min).
- Old entries expire individually (true sliding window), verified by tests.
- Fails open on Redis errors so rate limiting never takes down the API.

---

## 11. Data Models (Mongoose)

| Model | Key fields / indexes |
|---|---|
| `User` | email (unique, lowercase), passwordHash, role (`customer|restaurant|rider|admin`), name, restaurantId (owner -> Restaurant), capacity, isOnline, activeOrderCount, activeOrderIds, lastLocation `{lat,lng,heading,speedKmh,updatedAt}` |
| `Restaurant` | name, ownerId (User), location GeoJSON Point (2dsphere index), address, menu `[{name,price}]` |
| `Order` | customerId, restaurantId, items, subtotal, deliveryFee, surgeMultiplier, total, status enum, paymentStatus (`PENDING|PAID`), assignedRiderId, assignedAt, batchGroupId, dropoff, dispatchAttempt, excludedRiderIds, timestamps (`acceptedAt`, `readyAt`, `pickedUpAt`, `deliveredAt`, `cancelledAt`, `paidAt`, `cancelReason`) |
| `Offer` | orderId, riderId, restaurantId, status (`PENDING|ACCEPTED|EXPIRED|CANCELLED`), expiresAt, batched, distanceKm, attempt, respondedAt; unique partial index one PENDING offer per order; rider/status/expires indexes |
| `DispatchAssignment` | orderId, riderId, status (`ACTIVE|RELEASED`), assignedAt, releasedAt; unique partial index one ACTIVE assignment per order |
| `IdempotencyKey` | key + userId unique, requestHash, status (`IN_PROGRESS|COMPLETED`), responseBody, statusCode, orderId; TTL 24h on createdAt |
| `ProcessedWebhookEvent` | eventId unique, type, orderId, processedAt |
| `OrderEvent` | orderId, type, from, to, actorId, actorRole, reason, metadata, createdAt; index `{orderId, createdAt}` |
| `RiderLocationLog` | riderId, location GeoJSON Point (2dsphere), speedKmh, heading, recordedAt; 7-day TTL index |

### Redis keys
- `riders:geo` - GEO set of rider ids (lng, lat)
- `riders:last_seen` - ZSET riderId -> heartbeat ms
- `riders:online` - SET online rider ids
- `riders:dirty` - SET pending Mongo flush rider ids
- `rider:meta:<id>` - HASH `{lat,lng,heading,speed,updatedAt}`
- `rider:active:<id>` - cached active count/state (invalidated on accept/release)
- `order:track:<orderId>` - Pub/Sub channel for SSE
- `rider:events:<riderId>` - Pub/Sub channel for rider offer notifications
- `surge:zone:<geohash5>` - string multiplier with TTL
- `ratelimit:<prefix>:<bucket>:<identity>` - ZSET sliding window
- BullMQ keys with prefix `<QUEUE_PREFIX>-dispatch`, `<QUEUE_PREFIX>-offer-timeout`, `<QUEUE_PREFIX>-maintenance`; connection created with `maxRetriesPerRequest: null`; jobs bounded with `removeOnComplete: { age: 3600, count: 1000 }` and `removeOnFail: { age: 86400, count: 1000 }`.

---

## 12. ETA Formula

`computeEta({ order, restaurant, riderLoc, now, baseSpeedKmh })`:
- Terminal (`DELIVERED` or `CANCELLED`): `eta_seconds = 0`, `eta_iso = null`, `distance_km = 0`.
- Pre-pickup (`status !== PICKED_UP`): `totalKm = haversine(rider -> restaurant) [if rider located] + haversine(restaurant -> dropoff)`; add 120s prep buffer.
- Post-pickup (`PICKED_UP`): `totalKm = haversine(rider -> dropoff)` (fallback restaurant -> dropoff if no rider loc).
- Speed: rider's rolling `speed_kmh` if `> 3`, else `BASE_SPEED_KMH` (25); clamped `[10, 45]`.
- `eta_seconds = max(0, round(totalKm / speed * 3600) + (prePickup ? 120 : 0))`; `eta_iso = now + eta_seconds` (or null when 0/terminal).

---

## 13. Load Simulator (`scripts/simulator.js`)

Purpose (CP-10 / G2): drive a RUNNING server over real HTTP and verify concurrency invariants under production-like load.

### Command
```bash
npm run simulate -- --riders 100 --orders 300 --duration 120
```
Prerequisites: server running on `--url` with `ENABLE_EVAL_ACTORS=true` and the same `PAYMENT_WEBHOOK_SECRET` as the simulator (simulator loads `.env` via `dotenv/config`, or pass `--webhook-secret`).

### Behavior
- Calls `POST /api/eval/actors` with `{ riders, restaurants, customers, near: {lat,lng}, rider_capacity }` using a fresh randomized `near` area (>= ~65 km from the default eval center) when `--near-lat/--near-lng` are omitted, so stale actors from earlier runs cannot intercept this run's offers.
- Creates `orders` orders spread uniformly over `duration` seconds using `Idempotency-Key`s; sends signed `payment.succeeded` webhooks; gets orders to READY; riders poll offers and accept matching offers concurrently (`Promise.all` per rider tick) with capacity-conflict backoff (600ms -> 1.2s -> 2s, max 2s); riders advance READY -> PICKED_UP -> DELIVERED and send location pings every 5s.
- Ignores offers for orders not created by this run (`offers_ignored_foreign`).
- Checks local rider capacity plus server-returned `rider_active_count`; after the run audits every created order via `GET /api/orders/:id`, verifying `assigned_rider_id` matches the accepting rider.
- 409/410 accept responses are legitimate race outcomes and counted in `accept_conflicts` / `accept_conflicts_by_code` (not errors). Network failures or unexpected statuses are `errors`.
- Progress logs go to stderr every 15s; final JSON summary goes to stdout.
- Exit code 0 only when `ok === true` (`errors`, `double_assignments`, `capacity_breaches`, `assignment_mismatches` all 0 and created/paid/ready/delivered all equal `orders`); otherwise exit 1.

### Flags
`--url <base-url>` (default `$SIM_URL` or `$BASE_URL` or `http://127.0.0.1:4000`), `--riders` (20), `--restaurants` (10), `--customers` (30), `--capacity` (2), `--orders` (60), `--duration` (30), `--webhook-secret`, `--poll-interval-ms` (600), `--location-interval-ms` (5000), `--pickup-delay-ms` (600), `--deliver-delay-ms` (900), `--drain-timeout-seconds` (45), `--near-lat`, `--near-lng` (must be paired), `--verbose`, `--help`.

### Final JSON summary shape (key fields)
```json
{
  "ok": true,
  "scenario": { "url": "...", "riders": 100, "restaurants": 10, "customers": 30,
                "rider_capacity": 2, "orders": 300, "duration_seconds": 120,
                "near": { "lat": 12.79, "lng": 78.54 }, "webhook_secret_source": "env" },
  "elapsed_seconds": 137.93,
  "orders_created": 300, "orders_paid": 300, "orders_ready": 300,
  "offers_polled": 14028, "offers_seen": 423, "offers_ignored_foreign": 0,
  "offers_accepted": 300, "batched_accepts": 261,
  "accept_conflicts": 122, "accept_conflicts_by_code": { "RIDER_AT_CAPACITY": 121, "OFFER_EXPIRED": 1 },
  "location_pings": 2209,
  "orders_delivered": 300, "orders_unfinished": 0,
  "audit": { "checked": 300, "delivered": 300, "unfinished": 0 },
  "double_assignments": 0, "capacity_breaches": 0, "assignment_mismatches": 0,
  "errors": 0, "violations": [], "error_samples": []
}
```

### Verified full run (local, CP-10)
`npm run simulate -- --riders 100 --orders 300 --duration 120`
-> exit 0, elapsed ~139s wall (~138s sim), 300 created/paid/ready/delivered, 0 unfinished, 0 double assignments, 0 capacity breaches, 0 assignment mismatches, 0 errors, 261 batched accepts, 122 legitimate accept conflicts (121 capacity + 1 expired).

---

## 14. Testing and Verification Strategy

- Test runner: Vitest 3 (`vitest.config.js`: `fileParallelism: false`, `singleFork: true`), Supertest for HTTP, `startTestApp` per suite with an isolated database and queue prefix (`server/tests/helpers/app.js`). SSE tests use a raw HTTP helper (`server/tests/helpers/sse.js`).
- Suite files:
  - `m1_auth_errors.test.js` - auth/JWT, error envelope, validation, eval actors hook
  - `m2_state_idempotency.test.js` - order creation/idempotency/totals/surge, FSM role matrix, terminal states
  - `m3_locations_offline.test.js` - hot-path pipeline, flusher bulkWrite + TTL, offline sweeper, schedulers
  - `m4_dispatch_races.test.js` - async dispatch, offer listing, accept races, capacity race, expiry/max retries
  - `m5_tracking_eta.test.js` - ETA formula, SSE auth/snapshot/fan-out/throttle/cleanup
  - `m6_payment_webhook.test.js` - raw-body HMAC, tolerance, mismatch, idempotency, PAID transition
  - `m7_ai_support.test.js` - deterministic tools/delay reasons, 7-key response, LLM path/fallback/guardrail
  - `bonus_features.test.js` - B1 batch thresholds, B2 surge + widened radius, B3 sliding-window limits
  - `web_demo.test.js` - website demo payment helper (`POST /api/web/demo/pay/:id`): auth/ownership, server-signed webhook -> `PAID` + `ACCEPTED`, idempotent duplicate, cancelled/unknown order errors, disabled 404 gate
  - `eval_contract.test.js` - black-box acceptance contract CP-0/CP-9 (health/docs/OpenAPI refs, website root 200 + `/demo` SPA fallback when `client/dist` exists else 302 `/docs`, eval actor shapes, idempotency, envelopes, webhook, support, async dispatch, accept atomicity, SSE, delivery capacity release, cancellation matrix, eval-disabled 404)
- Final full run (after website): 10 files, 85 tests passed, 0 failed; ESLint clean (exit 0). The website SPA itself is built with `npm run build` (Vite) and served from `client/dist` (gitignored).

---

## 15. Checkpoint Plan (CP-0 .. CP-12)

| CP | Scope | Primary verification |
|---|---|---|
| CP-0 | Infrastructure and health/docs bootstrap: Mongo replica set, Redis, Express app, `/healthz`, `/docs`, `/docs/openapi.json` | `npm run local:up` fresh-start test on isolated ports (starts Redis + MongoDB, initiates `rs0`, becomes PRIMARY), `npm run local:status`, `npm run local:down`, MongoDB `hello` replica set check, live `GET /healthz` (200), `GET /docs` (200, no redirect), `GET /docs/openapi.json` (200, all `$ref`s resolve). Docker Compose is optional; Docker-free path is first-class. |
| CP-1 (M1) | Auth register/login + JWT, error envelope, validation, eval actors | `npx vitest run m1_auth_errors` (12/12) |
| CP-2 (M2) | Idempotent order creation, totals/surge, order view, FSM | `npx vitest run m2_state_idempotency` (14/14) |
| CP-3 (M3) | Location hot path, batched loc flusher + TTL, offline sweeper, schedulers | `npx vitest run m3_locations_offline` (5/5) |
| CP-4 (M4) | Async BullMQ dispatch, offers, atomic accepts, capacity/expiry races | `npx vitest run m4_dispatch_races` (9/9) |
| CP-5 (M5) | ETA formula, SSE gateway, throttle, keepalive, cleanup | `npx vitest run m5_tracking_eta` (6/6) |
| CP-6 (M6) | Raw-body HMAC payment webhook, idempotency, PAID + ACCEPTED | `npx vitest run m6_payment_webhook` (9/9) |
| CP-7 (M7) | Grounded AI support (tools, 7 delay reasons, 7-key response, LLM fallback) | `npx vitest run m7_ai_support` (8/8) |
| CP-8 | Bonus B1 batching, B2 surge/widened radius, B3 sliding-window rate limits | `npx vitest run bonus_features` (7/7) |
| CP-9 | Black-box eval contract regression suite | `npx vitest run eval_contract` (11/11) |
| CP-10 | Load simulator under real HTTP: 100 riders / 300 orders / 120s, bounded failures | `npm run simulate -- --riders 100 --orders 300 --duration 120` -> exit 0, zero double assignments/capacity breaches/errors |
| CP-11 | Docs (`PRD.md`, `README.md`), lint, full regression, local git repository/commit excluding `.env` | `npm run lint`, `npx vitest run` (81/81), `git status` clean, `git log` |
| Website addendum (post CP-11) | React 19 + Vite 8 website under `client/` (landing page `/` + interactive `/demo`), served by Express with SPA fallback; eval-gated `POST /api/web/demo/pay/:id` helper; no change to the 13 evaluator OpenAPI paths | `npm run build` (exit 0), `npm run lint` (exit 0), `npx vitest run` (10 files / 85 tests incl. `web_demo` 4/4 and `eval_contract` 11/11), live smoke of `/`, `/demo`, `/docs`, `/healthz` and full API demo flow |
| CP-12 | Publish repo and deploy live (GitHub + Render), hand live URL to evaluator | Blocked on user: requires `gh auth login` / GitHub repo creation, Render account/Mongo/Redis credentials; commands are printed in README |

---

## 16. Deployment Notes (CP-12)

### Local runtime without Docker
- `npm run local:up` (`scripts/local-services.js`) is the primary local path when Docker Compose is unavailable. It locates native binaries (`mongod` on PATH or `C:\Program Files\MongoDB\Server\<version>\bin\mongod.exe`; `redis-server` on PATH, Memurai, `.local/tools/redis/`, or `REDIS_SERVER_BIN`), creates `.env` from `.env.example` with a random `JWT_SECRET` when missing, starts Redis with `--appendonly yes --maxmemory-policy noeviction`, starts `mongod --replSet rs0` using `.local/mongo`, and initializes/waits for PRIMARY via the Node driver (no `mongosh` required).
- Data/logs/PIDs live under `.local/` (gitignored). `npm run local:down` stops only processes recorded in `.local/pids.json`.
- `docker-compose.yml` remains an optional alternative for machines that do have Docker; Render deployment uses Node directly and does not need Docker.

### GitHub and Render

- GitHub: create a repository and push the local git repo. Never commit `.env`; `.gitignore` excludes `.env`, `.env.*` (except examples), node_modules, logs, coverage, dist.
- Render (or any Node host):
  - Single Node Web Service; build `npm ci && npm run build` (builds the website into `client/dist`), start `npm start`, health check path `/healthz`.
  - Set `NODE_ENV=production`, a strong `JWT_SECRET` (32+ chars), and `PAYMENT_WEBHOOK_SECRET`.
  - Provide a MongoDB replica-set URI (e.g. MongoDB Atlas) and a Redis URL with `maxmemory-policy noeviction` (Render Key Value / Upstash).
  - Set `ENABLE_EVAL_ACTORS=true` if the evaluation harness needs the actors hook or you want the interactive `/demo` page to work; otherwise keep `false` (the demo page will show a notice; landing page, docs and API are unaffected).
  - Optional `LLM_API_KEY` (OpenAI-compatible/Groq) enables the LLM support layer; leave empty for deterministic fallback.
  - Set `RUN_API=true`, `RUN_WORKERS=true` (or run a separate worker service with `RUN_API=false`).
  - Use `QUEUE_PREFIX` to isolate environments sharing Redis.

---

## 17. Requirement Traceability

| Requirement | Implementation | Test evidence |
|---|---|---|
| Error envelope, request id, 400 for bad ObjectIds | `middleware/errorHandler.js`, `requestId.js`, `utils/ids.js` | M1, eval_contract |
| Auth/JWT | `routes/auth.routes.js`, `middleware/auth.js` | M1 |
| Eval actors + GEO seeding | `routes/eval.routes.js`, `services/evalService.js` | M1, eval_contract |
| Idempotent orders + totals/surge | `routes/orders.routes.js`, `services/orderService.js` | M2, eval_contract |
| FSM + role/ownership | `orderService.js` | M2, eval_contract |
| Hot-path locations + flusher + sweeper | `locationService.js`, `workers.js`, `models/RiderLocationLog.js` | M3 |
| Async dispatch, offers, accept transaction | `dispatchService.js`, `queue.js`, `workers.js` | M4, eval_contract |
| SSE tracking + ETA | `routes/tracking.routes.js`, `trackingService.js`, `etaService.js` | M5, eval_contract |
| Payment webhook raw HMAC/idempotency | `routes/payments.routes.js`, `paymentService.js` | M6, eval_contract |
| Grounded AI support | `routes/support.routes.js`, `supportService.js` | M7, eval_contract |
| B1 route batching | `dispatchService.js` | bonus_features |
| B2 surge + widened radius | `locationService.js`, `orderService.js`, `dispatchService.js` | bonus_features |
| B3 sliding-window limits | `middleware/rateLimit.js` | bonus_features |
| Simulator | `scripts/simulator.js` | CP-10 run log |
| Website (landing + `/demo`) | `client/src/**`, static serving in `server/src/app.js`, `server/src/routes/webDemo.routes.js` | `npm run build`, live smoke, `eval_contract` root test, `web_demo` |
| Docs/OpenAPI | `app.js`, `docs/openapi.js` | health/docs checks, eval_contract |
