# Tomato Live

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Frontend: ReactJS 19](https://img.shields.io/badge/Frontend-ReactJS%2019-61DAFB?logo=react&logoColor=20232A)](#tech-stack)
[![Vite 8](https://img.shields.io/badge/Build-Vite%208-646CFF?logo=vite&logoColor=white)](#tech-stack)
[![Node.js >= 20](https://img.shields.io/badge/Runtime-Node.js%20%3E%3D20-339933?logo=nodedotjs&logoColor=white)](#tech-stack)
[![Express 5](https://img.shields.io/badge/API-Express%205-000000?logo=express&logoColor=white)](#tech-stack)
[![MongoDB 8 + Mongoose 8](https://img.shields.io/badge/Database-MongoDB%208%20%2B%20Mongoose-47A248?logo=mongodb&logoColor=white)](#tech-stack)
[![Redis + BullMQ 5](https://img.shields.io/badge/Cache%20%26%20Queue-Redis%20%2B%20BullMQ%205-DC382D?logo=redis&logoColor=white)](#tech-stack)
[![OpenAPI 3.1 + Swagger](https://img.shields.io/badge/Docs-OpenAPI%203.1%20%2B%20Swagger-85EA2D?logo=swagger&logoColor=black)](#api-reference)
[![Vitest 3 - 85 tests](https://img.shields.io/badge/Tests-Vitest%203%20%C2%B7%2085%20passing-6E9F18?logo=vitest&logoColor=white)](#testing--verification)

**Concurrency-safe food-delivery order dispatch, live tracking, payments and grounded AI support — plus a bundled ReactJS 19 interactive website.**

Built with **ReactJS 19 + React Router 7 + Vite 8** (frontend) and **Node.js (>= 20) + Express 5 (ESM) + MongoDB 8 replica set + Mongoose 8 (ACID transactions) + Redis + BullMQ 5 + Server-Sent Events + Zod** (backend).

- **Repository:** <https://github.com/22Rupesh/order-tracking-engine>
- **Product/API contract:** [`PRD.md`](./PRD.md)
- **Run locally:** open <http://localhost:4000/> (website), <http://localhost:4000/demo> (live demo), <http://localhost:4000/docs> (Swagger UI)

| At a glance | Value |
|---|---|
| Frontend | **ReactJS 19** (JSX) + React Router 7 + Vite 8 SPA in `client/`, styled with hand-written CSS (no UI framework) |
| Backend | Node.js `>= 20` + Express 5 + MongoDB 8 replica set + Mongoose 8 + Redis + BullMQ 5 (ESM JavaScript + JSDoc) |
| API surface | 13 OpenAPI paths + 1 eval-gated website payment helper (intentionally outside OpenAPI) |
| Website | React 19 SPA in `client/`, served by Express from `client/dist` at `/` (landing) and `/demo` (live order demo) |
| Automated tests | **10 Vitest files / 85 tests** (sequential, isolated DB + queue prefix per file) plus ESLint |
| Live smoke test | `npm run smoke` — 20 end-to-end checks against a running server |
| Load simulator | `npm run simulate -- --riders 100 --orders 300 --duration 120` — verified **300/300 delivered, 0 double assignments, 0 capacity breaches, 0 errors** |
| Docker required? | **No** — `npm run local:up` starts local Redis + MongoDB replica set; Docker Compose is an optional alternative |
| Verified on | Windows, Node 22.19.0, MongoDB 8.0 replica set `rs0`, Redis 8.12.2 |

---

## Table of Contents

1. [Overview](#overview)
2. [System Architecture](#system-architecture)
3. [Tech Stack](#tech-stack)
4. [Tools & Technologies Used](#tools--technologies-used)
5. [Project Layout](#project-layout)
6. [Quick Start (From Fresh Clone)](#quick-start-from-fresh-clone)
7. [Running the Service](#running-the-service)
8. [Website & Interactive Demo](#website--interactive-demo)
9. [Environment Variables](#environment-variables)
10. [End-to-End Process Workflows](#end-to-end-process-workflows)
11. [API Reference](#api-reference)
12. [Testing & Verification](#testing--verification)
13. [Load Simulator](#load-simulator)
14. [Deploying (Vercel + Render)](#deploying-vercel--render)
15. [Scripts Reference](#scripts-reference)
16. [Troubleshooting](#troubleshooting)
17. [Security Notes](#security-notes)
18. [License](#license)

---

## Overview

Tomato Live is a single deployable Node service (API + SSE gateway + BullMQ workers + bundled website) for food-delivery order dispatch and live tracking. The ReactJS SPA can also be hosted separately on Vercel with `VITE_API_BASE_URL` pointing at the Render backend — see [Deploying (Vercel + Render)](#deploying-vercel--render).

**Core capabilities**

- **Auth** — register/login with bcrypt and HS256 JWTs (`sub`, `role`, `iat`, `exp`).
- **Eval actors hook** — `POST /api/eval/actors` (only when `ENABLE_EVAL_ACTORS=true`) seeds online riders in MongoDB + Redis GEO (50–400 m jitter), restaurants with menus and customers, returning `{id, token}` pairs. A restaurant actor's `id` is the Restaurant document id and its `token` belongs to the owning restaurant User.
- **Idempotent orders** — `POST /api/orders` requires `Idempotency-Key`; identical replay returns `200` with `X-Idempotent-Replay: true`, payload conflict returns `409`, server computes all money, and order views include dynamic ETA, rider location, batch group and audit events.
- **Order state machine** — `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` plus role-scoped cancellations, payment gate (`PAYMENT_REQUIRED`), terminal immunity, capacity release and offer cancellation.
- **Async dispatch & atomic offers** — `ACCEPTED -> READY` only enqueues a BullMQ job; offers expire after 30 s; accepting is a MongoDB transaction with capacity/assignment invariants and `410 OFFER_EXPIRED` past `expiresAt`.
- **Hot-path rider locations** — one Redis pipeline per ping (`GEOADD`/`HSET`/`ZADD`/`SADD`), batched Mongo flusher (`bulkWrite`), 7-day TTL `RiderLocationLog`, Lua-guarded offline sweeper.
- **Live tracking SSE** — `/api/orders/:id/track` starts with `snapshot`, then `status`, `location`, `eta`, `assignment` events with monotonic `id:`, 15 s keepalives, throttled location broadcasts and zero leaked Redis subscriptions.
- **Signed payment webhook** — raw-body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>` over `${t}.${rawBody}`), 300 s timestamp tolerance, amount verification, idempotent `ProcessedWebhookEvent`, atomic `PAID` + `PLACED -> ACCEPTED`.
- **Grounded AI support** — `/api/support/ask` with deterministic tools (`get_order_status`, `get_order_events`, `get_rider_eta`, `classify_delay_reason`), seven delay reasons, exactly 7 response keys, optional OpenAI-compatible LLM layer with grounding guardrail and deterministic fallback.
- **Bonus B1: route batching** — second order onto a rider with one active order when `capacity >= 2`, restaurant gap `<= 1 km`, dropoff detour `<= 2 km`, shared `batch_group_id`, `batched: true`.
- **Bonus B2: surge pricing** — demand/supply per `geohash5` zone (1.0–2.0, refreshed every 10 s) and widened dispatch radii under surge.
- **Bonus B3: rate limits** — Redis Lua sliding-window limits with `RateLimit-*` headers and `429 RATE_LIMITED` + `Retry-After`.
- **Canonical error envelope** — every non-2xx JSON response is `{ "error": { "code", "message", "details", "request_id" } }` with matching `X-Request-Id`.
- **Docs** — Swagger UI at `/docs` (HTTP 200 directly, no redirect) and OpenAPI 3.1 JSON at `/docs/openapi.json`.
- **Website** — `/` landing page and `/demo` interactive live order demo calling the real API, with SSE live map, autopilot riders and grounded support chat.

---

## System Architecture

```mermaid
flowchart LR
  subgraph Clients
    B["Browser website<br/>/ and /demo"]
    S["Load simulator<br/>scripts/simulator.js"]
    T["Tests / evaluator<br/>Vitest + Supertest"]
  end

  B -->|"HTTP + SSE"| API["Express 5 app<br/>server/src/app.js"]
  S --> API
  T --> API

  API --> ROUTES["Routes: auth · eval · orders · riders<br/>track · payments · support · web demo"]
  ROUTES --> SVC["Services: order · dispatch · location<br/>tracking · eta · payment · support"]
  SVC --> M[("MongoDB 8 replica set<br/>transactions · unique indexes · TTL")]
  SVC --> R[("Redis<br/>GEO · hashes · ZSETs · pub/sub<br/>rate limits · surge")]
  SVC --> Q[["BullMQ queues<br/>dispatch · offer-timeout · maintenance"]]

  Q --> W["Workers + repeatable schedulers<br/>loc-flusher · offline-sweeper · surge-calc"]
  W --> M
  W --> R
  R -. "pub/sub order:track:<orderId>" .-> API
  API -->|"HTML / JS / CSS"| B
```

**Request path**

1. `requestId` middleware assigns/propagates `X-Request-Id`.
2. Raw-body router handles `POST /api/payments/webhook` **before** `express.json()` so HMAC verifies the exact bytes.
3. JSON parser, CORS, static SPA (`client/dist`) and API routers.
4. Routes apply rate limits, authentication, Zod validation and ownership checks.
5. Services talk to MongoDB (transactions), Redis (hot path/pub-sub) and BullMQ queues.
6. Errors pass through the single error handler and become the canonical envelope.

**One service by default**

`npm start` runs the HTTP API + SSE + BullMQ workers + maintenance schedulers in one process. You can split them with `RUN_API` / `RUN_WORKERS` (see [Running the Service](#running-the-service)).

---

## Tech Stack

| Layer | Choice |
|---|---|
| **Frontend** | **ReactJS 19** (JSX, `react` + `react-dom`) + React Router 7 + Vite 8 in `client/`; hand-written CSS; served by Vercel (split deploy) or by Express from `client/dist` at `/` and `/demo` (single service) |
| Backend runtime | Node.js `>= 20` (ESM JavaScript + JSDoc), verified on Node 22.19.0 |
| HTTP API | Express 5, Zod 3 validation, CORS |
| Database | MongoDB 8 replica set (required for transactions), Mongoose 8 |
| Queue/cache | Redis 7.4+ / Valkey (verified on Redis 8.12.2), ioredis 5, BullMQ 5 |
| Realtime | Server-Sent Events + Redis Pub/Sub |
| Auth | jsonwebtoken 9 (HS256), bcryptjs 3 |
| Docs | swagger-ui-express + hand-authored OpenAPI 3.1 |
| AI support | Deterministic tool layer + optional OpenAI-compatible LLM (Groq `openai/gpt-oss-20b` default) |
| Tests/tooling | Vitest 3, Supertest 7, ESLint 9 |
| Deployment | **Vercel** (static ReactJS SPA) + **Render** Web Service (Express API + SSE + workers) via the `render.yaml` Blueprint + Redis (`REDIS_URL` pointing to Render Key Value or any Redis-compatible URL) + **MongoDB Atlas** M0 replica set — see [Deploying (Vercel + Render)](#deploying-vercel--render) |
| License | MIT ([`LICENSE`](./LICENSE)) |

> **ReactJS vs JavaScript on GitHub:** GitHub's language bar uses Linguist, which classifies `.js` / `.jsx` files as JavaScript — React is a UI library, not a separate Linguist language. The frontend here is **ReactJS 19** (JSX in `client/src/`, see `client/package.json`), and the badges at the top plus the table below list ReactJS and every other tool used.

---

## Tools & Technologies Used

| Tool / Library | Version (in repo) | Used for |
|---|---|---|
| **ReactJS** (`react`, `react-dom`) | `^19.3.1` | Frontend UI library for the `/` landing page and `/demo` live order demo (JSX) |
| **React Router** (`react-router-dom`) | `^7.18.8` | Client-side routing between `/` and `/demo` |
| **Vite** + `@vitejs/plugin-react` | `^8.4.6` + `^6.4.0` | React dev server (with API proxy), JSX transform and production build into `client/dist` |
| **Node.js** | `>= 20` (verified 22.19.0) | Runtime for the API, SSE streams, BullMQ workers and scripts (ESM) |
| **Express** | `^5.1.0` | HTTP API, SSE endpoints and static SPA serving |
| **MongoDB** | 8.0 single-node replica set `rs0` | Durable data store and ACID transactions (orders, offers, assignments, capacity, payments) |
| **Mongoose** | `^8.9.5` | Schemas, indexes, queries and transactions |
| **Redis** | 7.4+ (verified 8.12.2) | GEO index, rider hot state, Pub/Sub, sorted-set rate limits and surge zones |
| **ioredis** | `^5.4.2` | Redis client (including the BullMQ connection with `maxRetriesPerRequest: null`) |
| **BullMQ** | `^5.34.0` | Async dispatch jobs, offer-timeout jobs, retries and repeatable maintenance schedulers |
| **Zod** | `^3.24.1` | Request body/query validation and startup env validation |
| **jsonwebtoken** | `^9.0.2` | HS256 JWT signing/verification (`sub`, `role`, `iat`, `exp`) |
| **bcryptjs** | `^3.0.2` | Password hashing (bcrypt, cost 10) |
| **swagger-ui-express** | `^5.0.1` | Swagger UI served at `/docs` from the repo's OpenAPI 3.1 spec |
| **cors** | `^2.8.5` | CORS middleware for the API |
| **dotenv** | `^16.4.7` | `.env` loading in the server, simulator and smoke script |
| **Server-Sent Events** (browser + Node built-ins) | native | Live tracking stream (`/api/orders/:id/track`) with keepalives and monotonic ids |
| **OpenAPI 3.1** | hand-authored (`server/src/docs/openapi.js`) | API contract at `/docs/openapi.json` (exactly 13 paths) |
| **Vitest** | `^3.0.4` | Test runner (10 files / 85 tests, sequential fork) |
| **Supertest** | `^7.0.0` | HTTP integration assertions in the test suites |
| **ESLint** (`@eslint/js`, `globals`) | `^9.18.0`, `^15.14.0` | Static analysis (`npm run lint`, flat config) |
| **Docker Compose** (optional) | `mongo:8.0`, `redis:7.4-alpine` | Optional infrastructure alternative; not required thanks to `npm run local:up` |
| **OpenAI-compatible LLM API** (optional) | Groq `openai/gpt-oss-20b` default | Optional tool-calling layer for AI support when `LLM_API_KEY` is set; deterministic fallback otherwise |
| **Render** | — | Backend hosting (Express API + SSE + BullMQ workers) via the `render.yaml` Blueprint; Redis comes from a Render Key Value instance or any Redis-compatible URL passed as `REDIS_URL` |
| **Vercel** | — | Frontend hosting for the ReactJS SPA (`vercel.json` / `client/vercel.json`, `VITE_API_BASE_URL` -> Render API) |
| **MongoDB Atlas** | — | Managed MongoDB replica set (free M0) for the production `MONGODB_URI` |

---

## Project Layout

```text
.
├── AGENTS.md                  # Engineering + verification rules
├── PRD.md                     # Complete requirements / API / design contract
├── README.md
├── LICENSE                    # MIT License (Copyright (c) 2026 22Rupesh)
├── docker-compose.yml         # Optional MongoDB 8 replica set (rs0) + Redis (noeviction)
├── .env.example               # All supported environment variables
├── render.yaml                # Render Blueprint: backend web service (prompts for MONGODB_URI + REDIS_URL)
├── vercel.json                # Vercel config when Root Directory is the repo root
├── .gitignore                 # Excludes .env, .local, node_modules, logs, dist, coverage
├── eslint.config.js
├── vitest.config.js
├── package.json
├── package-lock.json
├── scripts/
│   ├── local-services.js      # Docker-free local Redis + MongoDB replica-set launcher
│   ├── simulator.js           # Real-HTTP load simulator (100 riders / 300 orders)
│   └── smoke.js               # Live 20-check end-to-end smoke test (npm run smoke)
├── client/                    # React 19 + Vite 8 website (built to client/dist; Vercel or Express serves it)
│   ├── index.html
│   ├── package.json
│   ├── package-lock.json
│   ├── .env.example           # VITE_API_BASE_URL for split Vercel + Render deployments
│   ├── vercel.json            # Vercel config when Root Directory is client (/demo SPA rewrite)
│   ├── vite.config.js         # Dev proxy for /api, /healthz, /docs, /openapi.json -> :4000
│   ├── public/favicon.svg
│   └── src/
│       ├── main.jsx / App.jsx / styles.css
│       ├── pages/             # Home.jsx (landing), Demo.jsx (interactive live demo)
│       ├── components/        # Header, Footer, HealthPill, TomatoLogo, MapView,
│       │                      # LiveOrderPanel, SupportCard
│       └── lib/               # api.js (fetch + error envelope + menu), useAutopilot.js
└── server/
    ├── src/
    │   ├── app.js             # Express app wiring (raw webhook before JSON parser; SPA at /)
    │   ├── server.js          # Entrypoint (API + SSE + workers)
    │   ├── worker.js          # Worker-only entrypoint (RUN_API=false)
    │   ├── runtime.js         # Mongo/Redis/BullMQ boot + graceful shutdown
    │   ├── workers.js         # BullMQ workers + repeatable maintenance jobs
    │   ├── queue.js           # Queue names, maxRetriesPerRequest:null, bounded jobs
    │   ├── db.js / redis.js   # Connections + replica set assertion
    │   ├── errors.js          # AppError
    │   ├── config/env.js      # Zod-validated environment config (dotenv)
    │   ├── docs/openapi.js    # OpenAPI 3.1 specification
    │   ├── middleware/        # auth, requestId, errorHandler, validate, rateLimit
    │   ├── models/            # User, Restaurant, Order, Offer, DispatchAssignment,
    │   │                      # IdempotencyKey, ProcessedWebhookEvent, OrderEvent,
    │   │                      # RiderLocationLog
    │   ├── routes/            # auth, eval, orders, riders, tracking, payments, support,
    │   │                      # webDemo (website demo payment helper)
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
        ├── web_demo.test.js
        └── eval_contract.test.js
```

---

## Quick Start (From Fresh Clone)

### Prerequisites

| Requirement | Notes |
|---|---|
| Node.js `>= 20` + npm | Verified on Node 22.19.0 |
| MongoDB 8 (`mongod`) | Must run as a **replica set** (`--replSet rs0` + `rs.initiate`) — transactions require it. A standalone MongoDB on port 27017 is not sufficient. |
| Redis 7.4+ / Valkey / Memurai | `maxmemory-policy noeviction` recommended for BullMQ. A portable Redis under `.local/tools/redis/` is auto-detected. |
| Docker / Docker Compose | **Optional** — not required for local setup, tests or the website |

### Docker-free setup (recommended)

```bash
git clone https://github.com/22Rupesh/order-tracking-engine.git
cd order-tracking-engine

# 1. Install root dependencies (uses package-lock.json)
npm ci

# 2. Start local Redis + single-node MongoDB replica set (rs0)
#    - creates .env from .env.example with a random JWT_SECRET if missing
#    - stores data/logs under .local/ (gitignored)
#    - skips starting a service that is already reachable
npm run local:up

# 3. Build the React website into client/dist (installs client deps on first run)
npm run build

# 4. Start API + SSE + workers + website
npm start
```

> **If port 27017 is already occupied by a standalone MongoDB (or another service):**
> set a free port in `.env` before running `npm run local:up`, for example:
>
> ```dotenv
> MONGODB_URI=mongodb://127.0.0.1:27018/tomato_live?replicaSet=rs0
> ```
>
> Then rerun `npm run local:up`. The local launcher starts its own `mongod` on the port from `MONGODB_URI`. This exact configuration (Mongo replica set `rs0` on `127.0.0.1:27018`, Redis on `127.0.0.1:6379`) was verified on Windows.

### Verify it is running

```bash
npm run local:status
# [local] Redis:   redis://127.0.0.1:6379 -> READY
# [local] MongoDB: 127.0.0.1:27018 (replSet rs0) -> READY (PRIMARY)
# [local] API:     http://127.0.0.1:4000/healthz -> 200 {"status":"ok","mongo":"connected","redis":"ready","workers":true}

curl.exe http://localhost:4000/healthz
# Windows PowerShell: use curl.exe (plain `curl` is an alias without -I/-H flags)
curl.exe -I http://localhost:4000/docs
curl.exe http://localhost:4000/docs/openapi.json
```

| URL | What it serves |
|---|---|
| <http://localhost:4000/> | Built website landing page (`200 text/html`; falls back to `302 /docs` only if `client/dist` is missing) |
| <http://localhost:4000/demo> | Interactive live order demo (real API + SSE) |
| <http://localhost:4000/docs> | Swagger UI (`200` directly, no redirect) |
| <http://localhost:4000/docs/openapi.json> | OpenAPI 3.1 JSON (exact 13 evaluator paths) |
| <http://localhost:4000/healthz> | Health JSON `{status, mongo, redis, workers}` |

- The interactive `/demo` page needs `ENABLE_EVAL_ACTORS=true` in `.env` (default in `.env.example`).
- `npm run local:up` only starts services that are not already reachable. `npm run local:down` stops only processes it started itself (tracked in `.local/pids.json`); externally started Redis/MongoDB and your API server are left untouched.

### Alternative: Docker Compose

```bash
docker compose up -d      # MongoDB 8 (rs0, ports 27017) + Redis 7.4 (noeviction, port 6379)
cp .env.example .env      # optional: edit JWT_SECRET
npm ci
npm run build
npm start
```

### Alternative: existing/managed MongoDB + Redis

Set `MONGODB_URI` (a replica-set URI, e.g. Atlas) and `REDIS_URL` in `.env`, then `npm ci && npm run build && npm start`. No local launcher needed.

**Never commit `.env`.** `.gitignore` excludes `.env`, `.env.*` (except `.env.example`) and `.local/`.

---

## Running the Service

| Mode | Command | Notes |
|---|---|---|
| Single process (API + SSE + workers + schedulers) | `npm start` | Default for local use and Render |
| Development watch | `npm run dev` | Restarts `server/src/server.js` on file changes |
| API only | `RUN_API=true RUN_WORKERS=false npm start` | Uses a separate worker process |
| Worker only | `npm run worker` | Sets `RUN_API=false`; no HTTP listener |
| Local services + watch | `npm run local:dev` | Runs `local:up` then `node --watch server/src/server.js` |
| Website hot-reload dev server | `npm run client:dev` | Vite on `:5173`, proxies `/api`, `/healthz`, `/docs`, `/openapi.json` to `http://127.0.0.1:4000` |
| Build website | `npm run build` | Runs `npm --prefix client ci` (clean locked install) and builds `client/dist` |

**Split API + worker example (bash):**

```bash
# Terminal 1 — HTTP API only (no workers)
RUN_API=true RUN_WORKERS=false npm start

# Terminal 2 — worker + maintenance schedulers only
npm run worker
```

Ensure `RUN_WORKERS=true` in at least one process; otherwise orders reaching `READY` will not dispatch. Both processes must share the same `MONGODB_URI`, `REDIS_URL` and `QUEUE_PREFIX`.

---

## Website & Interactive Demo

The bundled client (`client/`) is a React 19 + Vite 8 single-page app with no external CSS framework, font, map-tile or runtime network dependencies — everything is bundled locally.

| Route | What it is |
|---|---|
| `/` | Landing page — Tomato-brand hero with animated order card, live `/healthz` status pill, feature cards, 4-step flow, architecture diagram and CTA |
| `/demo` | Interactive live demo — drives a real order end-to-end through the public API |
| `/docs` | Swagger UI |
| `/docs/openapi.json` | OpenAPI 3.1 spec |
| `/healthz` | Health JSON |

### Split hosting (Vercel frontend + Render backend)

`client/src/lib/api.js` exposes `apiUrl(path)`, used by every API call, SSE stream (`EventSource`), `/healthz` poll and `/docs` link. When `VITE_API_BASE_URL` is set at build time (e.g. `https://<backend>.onrender.com`), all of those point at the Render backend; when it is empty, they stay same-origin (local Vite proxy or single-service Express). See [Deploying (Vercel + Render)](#deploying-vercel--render). The API enables CORS (`cors()`), and SSE authenticates with `?token=<jwt>` so cross-origin `EventSource` works.

### SPA serving behavior

- `GET /` returns `200 text/html` with the built SPA when `client/dist/index.html` exists; otherwise `302 /docs`.
- Extension-less non-API GET paths (including `/demo`) return the SPA. `/api/*`, `/docs*`, `/healthz` and missing static files keep their normal handlers/JSON 404 envelopes.
- `client/dist/` and `client/node_modules/` are gitignored; run `npm run build` after cloning, let Vercel build it (`vercel.json` / `client/vercel.json`), or use the single-service Render build command `npm ci && npm run build`.

### How the demo works (every step is a real API call)

1. **Sign in** — `POST /api/auth/register` (customer) or `POST /api/auth/login`, or **Quick demo account** which registers a random `demo_*@tomato.test` customer. Session is kept in `localStorage` under `tomato.session.v1`.
2. **Start the demo kitchen** — `POST /api/eval/actors` with `{riders: 4, restaurants: 1, customers: 0, near, rider_capacity: 4}`. The returned restaurant id/token and four rider ids/tokens are stored under `tomato.kitchen.v1`. Requires `ENABLE_EVAL_ACTORS=true`; otherwise the endpoint and demo pay helper return the canonical `404 NOT_FOUND` envelope.
3. **Pick food + place order** — menu mirrors the backend's default menu (Margherita Pizza ₹299, Garlic Bread ₹149, Tomato Pasta ₹249, Coke ₹60). `POST /api/orders` with a fresh `Idempotency-Key` (UUID) and a drop-off ~1.6 km from the kitchen; totals/surge/fee are computed by the server.
4. **Pay** — `POST /api/web/demo/pay/:id` (customer owner or admin). The server builds a deterministic `evt_demo_<orderId>` `payment.succeeded` payload, signs it with `PAYMENT_WEBHOOK_SECRET` using HMAC-SHA256 and feeds it through the real `processPaymentWebhook` pipeline — payment + `PLACED -> ACCEPTED` commit atomically, and repeat calls return `duplicate: true` without state changes.
5. **Autopilot (kitchen + riders)** — while the page is open (toggleable on the live panel), a browser loop uses the eval actors' tokens against the public API:
   - `ACCEPTED` -> after ~2 s the restaurant marks the order `READY` via `POST /api/orders/:id/status` (enqueues the BullMQ dispatch job).
   - `READY` -> riders poll `GET /api/riders/:id/offers`; the first to see the order accepts via `POST /api/riders/:id/offers/:offerId/accept`.
   - The assigned rider streams `POST /api/riders/:id/location` pings toward the drop-off, marks `PICKED_UP` (~25% of the way) and `DELIVERED` on arrival.
   - Idle demo riders send a location heartbeat every 12 s so the offline sweeper (`RIDER_OFFLINE_SECONDS=60`) keeps them dispatchable.
   - The live panel shows a stepper, totals, live ETA, an SVG map with kitchen/drop-off/rider markers, the audit timeline and the raw SSE wire log.
6. **SSE tracking** — `new EventSource(apiUrl('/api/orders/:id/track?token=<customer JWT>'))` receives `snapshot`, `status`, `location`, `eta`, `assignment` plus offer/dispatch lifecycle events, with 1.8 s REST polling as a safety net.
7. **Grounded AI support** — `POST /api/support/ask` for the active order (quick chips: where is my order, why delayed, when will it arrive). Answers display the detected `delay_reason`, `eta_seconds`, `status`, `grounded` flag and `tool_calls_used`.
8. **Recent orders** — the last 10 orders placed in this browser are remembered under `tomato.orders.v1` (the API has no list-orders endpoint); reset demo data clears kitchen/order/support state.

**Security notes for the demo helper:** `PAYMENT_WEBHOOK_SECRET` never reaches the browser; the helper is disabled unless `ENABLE_EVAL_ACTORS=true` (keep it `false` in production unless you intentionally want the public eval/demo surface). It is documented in this README and `PRD.md` but intentionally not added to `/docs/openapi.json` so the evaluator's exact 13-path OpenAPI contract stays unchanged.

---

## Environment Variables

All variables are validated at startup by `server/src/config/env.js` (Zod). `.env.example` lists every supported key. Do not commit `.env`.

### Core

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `NODE_ENV` | `development` | Runtime mode |
| `MONGODB_URI` | `mongodb://localhost:27017/tomato_live?replicaSet=rs0` | MongoDB replica-set URI |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL |
| `JWT_SECRET` | generated by `local:up` into `.env` | HS256 signing secret (min 16 chars; use 32+ random chars) |
| `JWT_EXPIRES_IN` | `24h` | Token lifetime |
| `ENABLE_EVAL_ACTORS` | `false` (`.env.example` sets `true`) | Enables `/api/eval/actors` and `/api/web/demo/pay/:id` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for payment webhooks (change in production) |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Allowed signature timestamp skew |

### Dispatch, pricing & batching

| Variable | Default | Purpose |
|---|---|---|
| `OFFER_TIMEOUT_SECONDS` | `30` | Offer expiry and timeout job delay |
| `RIDER_OFFLINE_SECONDS` | `60` | Heartbeat staleness threshold |
| `DISPATCH_RADII_KM` | `2,4,8,15` | GEOSEARCH radii ascending (surge starts at the 2nd radius) |
| `DISPATCH_MAX_RETRIES` | `10` | No-rider retry cap; delay `min((attempt+1)*2000, 6000)` ms |
| `DELIVERY_FEE` | `2.99` | Flat fee added after surge |
| `BASE_SPEED_KMH` | `25` | Default rider speed for ETA |
| `DEFAULT_RIDER_CAPACITY` | `2` | Capacity when a rider registers without `capacity` |
| `BATCH_RESTAURANT_RADIUS_KM` | `1.0` | B1 max restaurant-to-restaurant gap |
| `BATCH_DETOUR_KM` | `2.0` | B1 max dropoff-to-dropoff detour |
| `SURGE_MAX_MULTIPLIER` | `2.0` | B2 cap (range 1.0–2.0) |

### Intervals, SSE & tracking

| Variable | Default | Purpose |
|---|---|---|
| `SURGE_CALC_INTERVAL_MS` | `10000` | B2 recalculation period |
| `LOC_FLUSH_INTERVAL_MS` | `10000` | Location flusher scheduler period |
| `OFFLINE_SWEEP_INTERVAL_MS` | `10000` | Offline sweeper scheduler period |
| `SSE_KEEPALIVE_MS` | `15000` | SSE `: keepalive` comment interval |
| `SSE_LOCATION_THROTTLE_MS` | `2000` | Max one location/eta SSE broadcast per order per window |
| `TRACK_ETA_TRAFFIC_THRESHOLD_SECONDS` | `900` | Delay classifier threshold for `TRAFFIC_OR_DISTANCE` |

### Rate limits & processes

| Variable | Default | Purpose |
|---|---|---|
| `RATE_LIMIT_ENABLED` | `true` | Master switch for sliding-window limits |
| `RATE_LIMIT_ORDERS_PER_MIN` | `60` | Per customer (or admin) order creation limit |
| `RATE_LIMIT_SUPPORT_PER_MIN` | `10` | Per user support question limit |
| `RATE_LIMIT_AUTH_PER_MIN` | `20` | Per IP auth register/login bucket limit |
| `RATE_LIMIT_LOCATION_PER_MIN` | `300` | Per rider location ping limit |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding-window size |
| `RUN_API` | `true` | Set `false` for worker-only process (`npm run worker`) |
| `RUN_WORKERS` | `true` | Set `false` for API-only process |
| `QUEUE_PREFIX` | `tomato` | Namespace prefix for BullMQ queues, rate-limit keys and schedulers |

### AI support

| Variable | Default | Purpose |
|---|---|---|
| `LLM_API_BASE_URL` | `https://api.groq.com/openai/v1` | OpenAI-compatible base URL |
| `LLM_API_KEY` | empty | Empty -> deterministic tool-only support; set -> tool-calling LLM with grounding fallback |
| `LLM_MODEL` | `openai/gpt-oss-20b` | Model name |
| `LLM_TIMEOUT_MS` | `8000` | Per-request LLM timeout |

### Frontend build (Vercel)

| Variable | Default | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | empty | Build-time backend origin for split hosting (e.g. `https://<backend>.onrender.com`); empty = same-origin relative URLs. Documented in `client/.env.example`; Vite inlines it at build time and the backend does not read it. |

`APP_NAME` is listed in `.env.example` for deployment metadata and is not parsed by the runtime.

---

## End-to-End Process Workflows

### Actors: accounts, JWT auth and eval seeding

**Registration and login**

- `POST /api/auth/register` (per-IP auth rate limit, `20/min` default): body `{ email, password, role, name?, capacity? }`.
  - `role` is one of `customer | restaurant | rider | admin`; `email` is trimmed/lowercased; `password` must be 6–200 chars; rider `capacity` is 1–20 (defaults to `DEFAULT_RIDER_CAPACITY=2`).
  - Passwords are hashed with bcrypt (cost 10) and never returned. Duplicate email -> `409 EMAIL_ALREADY_EXISTS` (pre-check plus unique-index race safety).
  - Returns `201 { user: { id, role, email }, token }`. New users start offline with `activeOrderCount = 0`; riders become dispatchable only after a location ping or eval seeding.
- `POST /api/auth/login`: body `{ email, password }` -> `200 { user, token }`, or `401 INVALID_CREDENTIALS` (same response for unknown email and wrong password). Login and register share the per-IP auth limit.
- **JWTs:** HS256 signed with `JWT_SECRET`, lifetime `JWT_EXPIRES_IN` (`24h` default), claims `sub` (user id), `role`, `iat`, `exp`.
  - Authenticated HTTP calls send `Authorization: Bearer <token>`; SSE (`/api/orders/:id/track`) also accepts `?token=<jwt>` because browser `EventSource` cannot set headers.
  - Missing token -> `401 UNAUTHORIZED`; malformed/expired token or deleted user -> `401 INVALID_TOKEN`. `authenticate` reloads the user from MongoDB on every request so role/capacity/online state are never stale.
  - Wrong role -> `403 FORBIDDEN`; ownership rules apply on top (order owner/assigned rider/restaurant owner/admin).

**Eval actor seeding (`POST /api/eval/actors`)**

- Available only when `ENABLE_EVAL_ACTORS=true`; otherwise the route returns the canonical `404 NOT_FOUND` envelope before validation.
- Body (all optional): `{ riders: 1, restaurants: 1, customers: 1, near: { lat, lng }, rider_capacity }`; bounds: riders 0–500, restaurants 0–200, customers 0–1000, rider capacity 1–20; `near` defaults to `{ lat: 12.9716, lng: 77.5946 }`.
- Riders are inserted online in MongoDB (`isOnline = true`, `activeOrderCount = 0`) and hot-indexed in Redis in one pipeline: `GEOADD riders:geo`, `HSET rider:meta:<id>`, `ZADD riders:last_seen`, `SADD riders:online`, `SADD riders:dirty`. Each rider/restaurant is jittered 50–400 m around `near`.
- Restaurants get the default menu (Margherita Pizza 299, Garlic Bread 149, Tomato Pasta 249, Coke 60) and a restaurant-owner user; customers are plain customer users.
- Response `201`:
  - `riders: [{ id, token, capacity }]`
  - `restaurants: [{ id, token }]` (`id` is the Restaurant document id; `token` belongs to its owner)
  - `customers: [{ id, token }]`

### 1. Happy path: order to delivery

```mermaid
sequenceDiagram
    autonumber
    participant C as Customer
    participant API as Express API
    participant M as MongoDB (replica set)
    participant R as Redis / BullMQ
    participant W as Workers
    participant K as Restaurant
    participant D as Rider
    participant S as SSE stream

    C->>API: POST /api/orders (Idempotency-Key + items)
    API->>R: read surge:zone:<geohash5>
    API->>M: transaction: PLACED / PENDING + IdempotencyKey + ORDER_PLACED
    API-->>C: 201 order view (server totals)

    C->>API: POST /api/payments/webhook (X-Signature)
    API->>M: transaction: PAID + PLACED->ACCEPTED + PAYMENT_RECEIVED
    API->>R: enqueue bounded dispatch job
    API-->>S: status / payment events

    K->>API: POST /api/orders/:id/status READY
    API->>M: transaction: ACCEPTED->READY
    API->>R: enqueue dispatch job (async)
    R->>W: dispatch job
    W->>R: GEOSEARCH candidates
    W->>M: create PENDING Offer (expires in 30s) + OFFER_CREATED
    W->>R: enqueue offer-timeout job
    W-->>S: offer_created

    D->>API: GET /api/riders/:id/offers
    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>M: transaction: assign rider, activeOrderCount++, ACTIVE assignment
    API-->>S: assignment + status

    D->>API: POST /api/riders/:id/location (every 5s)
    API->>R: pipeline GEOADD + HSET + ZADD + SADD
    API-->>S: throttled location / eta events

    D->>API: POST /api/orders/:id/status PICKED_UP
    API->>M: transaction: READY->PICKED_UP
    D->>API: POST /api/orders/:id/status DELIVERED
    API->>M: transaction: PICKED_UP->DELIVERED, release capacity
    API-->>S: status events (eta 0)
```

### 2. Order creation, pricing & idempotency

- **Who:** authenticated `customer` or `admin`; header `Idempotency-Key` is required.
- **Body:** `restaurant_id`, `items: [{ name, price?, qty }]`, `dropoff: { lat, lng }` (or `delivery_address: { lat, lng }` / address object).
- **Item pricing:** if `price` is omitted, the price is taken from the restaurant menu (or the built-in fallback menu). Prices are `>= 0`, `qty >= 1`.
- **Totals (always server-side):**
  - `subtotal = round2(sum(price * qty))`
  - `surge_multiplier = surge:zone:<geohash5(restaurant)>` clamped to `1.0–2.0` (default `1.0`)
  - `delivery_fee = round2(DELIVERY_FEE)` (`2.99`)
  - `total = round2(subtotal * surge_multiplier + delivery_fee)`
- **Idempotency:** the `(userId, key)` record stores a hash of the request payload and the created order id.
  - Same key + same payload -> `200` replay of the order view with `X-Idempotent-Replay: true`.
  - Same key + different payload -> `409 IDEMPOTENCY_CONFLICT`.
  - Concurrent identical requests -> exactly one order is created; the other waits and replays.
- **Atomic persistence:** order + `ORDER_PLACED` event + idempotency reservation are written in one MongoDB transaction.

### 3. Payment webhook & `PLACED -> ACCEPTED`

- `POST /api/payments/webhook` is public but must carry `X-Signature: t=<unix_seconds>,v1=<hex>` where `v1 = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "${t}.${exactRawBody}")` using the **exact raw request bytes**.
- Checks in order: raw body capture (before JSON parser) -> timestamp tolerance (`WEBHOOK_TOLERANCE_SECONDS`, default 300 s) -> HMAC signature (`401 INVALID_SIGNATURE` / `401 WEBHOOK_TIMESTAMP_EXPIRED`) -> JSON/schema validation -> order exists -> event type `payment.succeeded` -> amount matches `order.total` within `0.01` (`400 AMOUNT_MISMATCH`) -> idempotency via unique `ProcessedWebhookEvent(eventId)`.
- **Success transaction:** set `payment_status = PAID` + `paid_at`, record a payment event, transition `PLACED -> ACCEPTED` (if still `PLACED`), enqueue a dispatch job.
- **Duplicate event id (or already-paid order):** `200 { received: true, duplicate: true }` with no further state change.
- **Response:** `200 { received: true, duplicate: false, event_id, order_id, status, payment_status: "PAID" }`.
- An already-paid order that has advanced (`READY` / `PICKED_UP` / `DELIVERED`) never regresses on a settled webhook replay.
- The website helper `POST /api/web/demo/pay/:id` builds and signs a deterministic `evt_demo_<orderId>` payload server-side and sends it through this same pipeline.

**Signing example (Node):**

```js
import crypto from 'node:crypto';

const secret = process.env.PAYMENT_WEBHOOK_SECRET; // whsec_aiopen_r2_test by default
const rawBody = JSON.stringify({
  id: 'evt_demo_1',
  type: 'payment.succeeded',
  data: { order_id: '<order id>', amount: 301.99 }, // must equal order.total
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

### 4. Async dispatch, offers & atomic acceptance

1. `ACCEPTED -> READY` (restaurant/admin) only transitions state and enqueues a BullMQ `dispatch` job — HTTP handlers never run matching logic synchronously.
2. The dispatch worker takes `lock:dispatch:<orderId>` (5 s TTL Lua release) so concurrent attempts do not double-offer.
3. **Candidate search:** `GEOSEARCH riders:geo FROMLONLAT <restaurant> BYRADIUS <r> km ASC WITHDIST COUNT 50` across `DISPATCH_RADII_KM` `[2, 4, 8, 15]`; under surge (`> 1.05`) it skips the smallest radius (`[4, 8, 15]`). Only online, non-excluded, non-offline riders with `activeOrderCount < capacity` are eligible.
4. **Selection:** prefers a B1-batchable rider (`activeOrderCount === 1`, capacity `>= 2`, active restaurant within 1 km, dropoff detour within 2 km), then the nearest free rider (`activeOrderCount === 0`), preferring riders without a live pending offer; riders already holding a pending offer remain fallback.
5. Creates exactly one `PENDING` offer (`unique partial index: one PENDING offer per order`) with `expiresAt = now + OFFER_TIMEOUT_SECONDS` (30 s), enqueues an `offer-timeout` job at `expiresAt`, records `OFFER_CREATED`, publishes `offer_created` to SSE, and notifies the rider.
6. **No rider found:** records a `NO_RIDER_AVAILABLE` diagnostic event, publishes `dispatch_retry`; while `attempt < DISPATCH_MAX_RETRIES` (10), enqueues the next attempt with delay `min((attempt + 1) * 2000, 6000)` ms -> 2 s, 4 s, 6 s, 6 s, ...; then stops.
7. **Offer timeout:** the `offer-timeout` worker marks the offer `EXPIRED`, excludes the rider for that order, records `OFFER_EXPIRED` (`RIDER_OFFLINE` if due to offline sweep) and re-dispatches.
8. **Accepting an offer** (`POST /api/riders/:id/offers/:offerId/accept`): atomic MongoDB transaction, re-reading `Offer`/`Order` and recomputing `now`: flips Offer `PENDING -> ACCEPTED` only if unexpired; assigns the order only if `assignedRiderId == null`; increments the rider's `activeOrderCount` only if online and below capacity; inserts a unique `ACTIVE` `DispatchAssignment`; for B1 links both orders with a shared `batch_group_id`; records events; publishes SSE `assignment`/`batch_updated`.
   - Past `expiresAt` (even before the timeout job runs) -> `410 OFFER_EXPIRED`.
   - Rider offline -> `409 RIDER_OFFLINE`; capacity -> `409 RIDER_AT_CAPACITY`; offer already handled -> `409 OFFER_ALREADY_HANDLED`.
9. **Job options:** BullMQ connection always sets `maxRetriesPerRequest: null`; queues set bounded `removeOnComplete` / `removeOnFail` retention so Redis never grows unbounded.

### 5. Order state machine (FSM)

| From | To | Allowed actor | Preconditions / side effects |
|---|---|---|---|
| `PLACED` | `ACCEPTED` | restaurant owner / admin | Requires `payment_status = PAID`, else `409 PAYMENT_REQUIRED`; enqueues dispatch asynchronously |
| `PLACED` | `CANCELLED` | customer / restaurant / admin | Sets `cancel_reason`, publishes status |
| `ACCEPTED` | `READY` | restaurant owner / admin | Enqueues one BullMQ dispatch job (never matches synchronously) |
| `ACCEPTED` | `CANCELLED` | customer / restaurant / admin | Cancels pending offers and timeout jobs |
| `READY` | `PICKED_UP` | assigned rider / admin | `409 NO_RIDER_ASSIGNED` if unassigned |
| `READY` | `CANCELLED` | restaurant owner / admin | Releases rider/capacity, cancels pending offers and timeout jobs |
| `PICKED_UP` | `DELIVERED` | assigned rider / admin | Decrements `activeOrderCount` exactly once, marks assignment `COMPLETED`, `eta_seconds = 0` |
| `PICKED_UP` | `CANCELLED` | admin only | Releases rider/capacity |
| `DELIVERED` / `CANCELLED` | any | none | Terminal: `409 INVALID_STATE_TRANSITION` |

### 6. Rider location hot path, flusher & offline sweeper

**Per ping (`POST /api/riders/:id/location`)** — matching rider or admin only, rate-limited, validated `{ lat, lng, heading?, speed_kmh? }`:

1. One Redis pipeline per ping: `GEOADD riders:geo`, `HSET rider:meta:<id>`, `ZADD riders:last_seen <now>`, `SADD riders:dirty`, `SADD riders:online`.
2. **No MongoDB write** on the per-ping hot path.
3. SSE `location` / `eta` broadcast for orders assigned to this rider is throttled per order (`SSE_LOCATION_THROTTLE_MS`, default 2 s).

**Repeatable maintenance schedulers** (BullMQ job schedulers, all in-process workers):

| Scheduler | Interval | What it does |
|---|---|---|
| `loc-flusher` | `LOC_FLUSH_INTERVAL_MS` (10 s) | `SPOP` dirty riders in batches (up to 500 × 5), one unordered `bulkWrite` updating `User.lastLocation` and inserting `RiderLocationLog` rows; `RiderLocationLog` has a 7-day TTL index (`expireAfterSeconds = 604800`) |
| `offline-sweeper` | `OFFLINE_SWEEP_INTERVAL_MS` (10 s) | Evicts riders whose `riders:last_seen < now - RIDER_OFFLINE_SECONDS` via a Lua guard (never races a fresh ping): removes last_seen/geo/online/meta, sets Mongo `isOnline = false`, expires their PENDING offers, re-dispatches pending orders, records `RIDER_OFFLINE`, notifies tracking streams of already-assigned orders |
| `surge-calc` | `SURGE_CALC_INTERVAL_MS` (10 s) | B2 demand/supply per `geohash5` cell; writes `surge:zone:<geohash5>` with TTL 120 s; multiplier clamped `1.0–2.0` |

**ETA formula** (`computeEta`):

- Terminal (`DELIVERED` / `CANCELLED`): `eta_seconds = 0`, `eta_iso = null`, `distance_km = 0`.
- Pre-pickup (`status !== PICKED_UP`): `totalKm = haversine(rider -> restaurant) [if located] + haversine(restaurant -> dropoff)` plus a 120 s prep buffer.
- Post-pickup (`PICKED_UP`): `totalKm = haversine(rider -> dropoff)` (fallback restaurant -> dropoff if no rider location).
- Speed: rider rolling `speed_kmh` if `> 3`, else `BASE_SPEED_KMH` (25), clamped `[10, 45]`.
- `eta_seconds = max(0, round(totalKm / speed * 3600) + (prePickup ? 120 : 0))`; `eta_iso = now + eta_seconds` (or `null` when terminal).

### 7. Live tracking via SSE

```bash
# Bearer header
curl -N -H "Authorization: Bearer $TOKEN" http://localhost:4000/api/orders/$ORDER_ID/track

# Query token (for browser EventSource)
curl -N "http://localhost:4000/api/orders/$ORDER_ID/track?token=$TOKEN"
```

Stream frames:

```text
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

- Authentication: `Authorization: Bearer <jwt>` or `?token=<jwt>`; ownership rules match `GET /api/orders/:id` (owner customer, assigned rider, restaurant owner, admin).
- Lifecycle/push events can also include `offer_created`, `offer_expired`, `offer_cancelled`, `dispatch_retry`, `rider_offline`, `batch_updated`.
- Event `id:` values are monotonically increasing per connection.
- Keepalive comments every `SSE_KEEPALIVE_MS` (15 s); closing the connection unsubscribes and cleans up all Redis/timer resources (zero leaks).
- Fan-out uses Redis Pub/Sub channel `order:track:<orderId>`.

### 8. Grounded AI support

`POST /api/support/ask` — authenticated owning customer or admin (other customers and non-customer/non-admin roles -> `403 FORBIDDEN`); rate-limited per user.

Request: `{ order_id, question }` (`question` 1–1000 chars).

Response `200` with **exactly 7 keys**:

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

**Deterministic tools (single source of truth):**

| Tool | Reads |
|---|---|
| `get_order_status(order_id)` | status, payment status, totals, batch/assignment summary |
| `get_order_events(order_id)` | audit trail from `OrderEvent` |
| `get_rider_eta(order_id)` | dynamic `computeEta` + rider location/offline state |
| `classify_delay_reason(order_id)` | maps live state to one of the 7 delay reasons |

**Optional LLM layer:** when `LLM_API_KEY` is set, an OpenAI-compatible tool-calling loop (max 4 rounds, timeout `LLM_TIMEOUT_MS`) answers using those tools. A post-validation grounding guardrail rejects any known status enum mentioned in the answer that differs from the live DB status; upstream errors, timeouts or ungrounded output fall back to the deterministic answer. With `LLM_API_KEY` empty (default) the deterministic answer is always returned.

### 9. Bonus workflows

**B1 — Route batching**

- A second order can batch onto a rider with `activeOrderCount === 1`, rider `capacity >= 2`, active restaurant within `BATCH_RESTAURANT_RADIUS_KM` (1.0 km) of the new restaurant, and dropoff-to-dropoff detour within `BATCH_DETOUR_KM` (2.0 km).
- The offer carries `batched: true`; on accept both orders share a `batch_group_id`; response `batched: true`; events `ORDER_BATCHED` and SSE `batch_updated` are emitted.
- Orders outside either threshold are offered as non-batched (`batched: false`, `batch_group_id: null`).
- `PICKED_UP` dissolves the batch for future batching decisions (existing `batch_group_id` stays as audit data).

**B2 — Demand/supply surge + widened dispatch radius**

- `computeSurge` groups active orders (`PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`) by `geohash5(restaurant)` for demand and fresh-heartbeat online riders by `geohash5(rider location)` for supply.
- `multiplier = clamp(1 + (demand / max(supply, 1) - 1) * 0.25, 1.0, SURGE_MAX_MULTIPLIER)`, stored in `surge:zone:<geohash5>` for 120 s.
- New orders read the restaurant zone's multiplier for totals; dispatch with surge `> 1.05` skips the smallest radius and searches wider radii immediately.

**B3 — Redis sliding-window rate limits**

- Lua script over a ZSET log per bucket: `ZREMRANGEBYSCORE` -> `ZCARD` -> allow and `ZADD` + `PEXPIRE`, atomically returning allowed/remaining/retry-after.
- Every response includes `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; blocked requests get `429 RATE_LIMITED`, `Retry-After`, and `details: { retry_after_seconds }`.
- Buckets: auth register/login per IP (`20/min`), orders per user (`60/min`), support per user (`10/min`), rider location per rider (`300/min`). Rejected requests are not counted; key prefix includes `QUEUE_PREFIX` so test apps are isolated. The limiter **fails open** if Redis errors so it never takes the API down.

### 10. Canonical error envelope

Every non-2xx JSON response:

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

`X-Request-Id` on the response always matches `error.request_id` (a caller-provided `X-Request-Id` is honored).

| Status | Example codes |
|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `INVALID_ID`, `IDEMPOTENCY_KEY_REQUIRED`, `AMOUNT_MISMATCH` |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `INVALID_CREDENTIALS`, `INVALID_SIGNATURE`, `WEBHOOK_TIMESTAMP_EXPIRED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND`, `ORDER_NOT_FOUND`, `RESTAURANT_NOT_FOUND` |
| 409 | `EMAIL_ALREADY_EXISTS`, `IDEMPOTENCY_CONFLICT`, `PAYMENT_REQUIRED`, `INVALID_STATE_TRANSITION`, `NO_RIDER_ASSIGNED`, `RIDER_AT_CAPACITY`, `RIDER_OFFLINE`, `OFFER_ALREADY_HANDLED`, `ORDER_NOT_PAYABLE` |
| 410 | `OFFER_EXPIRED` |
| 429 | `RATE_LIMITED` (+ `Retry-After`) |
| 500 | `INTERNAL_ERROR` |

---

## API Reference

Base URL: `http://localhost:4000`. Full schemas and examples: `/docs` and `/docs/openapi.json`. The OpenAPI path list is **exactly 13 paths** (kept immutable for the evaluator contract); the website helper below is intentionally described only in README/PRD.

| Method & Path | Auth | Summary |
|---|---|---|
| `GET /healthz` | public | `{status, mongo, redis, workers}` |
| `GET /docs` | public | Swagger UI (`200 text/html`, no redirect) |
| `GET /docs/openapi.json` | public | OpenAPI 3.1 JSON (13 paths, resolvable `$ref`s) |
| `POST /api/auth/register` | public, rate-limited | Create user (`customer`/`restaurant`/`rider`/`admin`) -> `201 {user:{id,role,email}, token}` |
| `POST /api/auth/login` | public, rate-limited | `200 {user, token}` or `401 INVALID_CREDENTIALS` |
| `POST /api/eval/actors` | public only if `ENABLE_EVAL_ACTORS=true` | Seed `{riders, restaurants, customers, near, rider_capacity}`; returns `{riders, restaurants, customers}` with `{id, token}`; eval-disabled -> `404 NOT_FOUND` |
| `POST /api/orders` | customer/admin + `Idempotency-Key` | Create order (`201`), replay (`200` + `X-Idempotent-Replay: true`), conflict (`409`) |
| `GET /api/orders/:id` | owner customer / assigned rider / restaurant owner / admin | Order view with `events`, `eta_seconds`, `eta_iso`, `rider_location`, `batch_group_id` |
| `POST /api/orders/:id/status` | role-scoped | `{status, reason?}` FSM transition |
| `GET /api/orders/:id/track` | Bearer or `?token=` | SSE: `snapshot`, then `status` / `location` / `eta` / `assignment` events + keepalive |
| `POST /api/riders/:id/location` | matching rider / admin | `{lat, lng, heading?, speed_kmh?}` -> `200 {ok:true}`; Redis pipeline only |
| `GET /api/riders/:id/offers` | matching rider / admin | `200 {offers:[{offer_id, order_id, expires_at, distance_km, batched}]}` (PENDING + unexpired) |
| `POST /api/riders/:id/offers/:offerId/accept` | matching rider / admin | Atomic accept; `409` capacity/taken/offline; `410 OFFER_EXPIRED` |
| `POST /api/payments/webhook` | public + `X-Signature` | HMAC-verified idempotent payment success -> `PAID` + `ACCEPTED` |
| `POST /api/support/ask` | owning customer / admin | Grounded answer with exactly 7 keys |
| `POST /api/web/demo/pay/:id` | owner customer/admin; only if `ENABLE_EVAL_ACTORS=true` | **Website helper (not in OpenAPI):** signs + runs a real `evt_demo_<orderId>` payment webhook server-side; `duplicate: true` for already-PAID orders; `409 ORDER_NOT_PAYABLE` for unpaid `CANCELLED`/`DELIVERED` |
| `GET /`, `GET /demo` | public | Website SPA from `client/dist` (or `302 /docs` at `/` when unbuilt) |

**Order view keys:** `id` (top-level string), `customer_id`, `restaurant_id`, `status`, `payment_status`, `items`, `subtotal`, `delivery_fee`, `surge_multiplier`, `total`, `assigned_rider_id`, `assigned_at`, `batch_group_id`, `delivery_address`, `eta_seconds`, `eta_iso`, `distance_km`, `rider_location`, `dispatch_attempt`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`, `paid_at`, `cancel_reason`, `events`, `created_at`, `updated_at`.

**Default menu** (when a restaurant has no menu or item price is omitted): Margherita Pizza 299, Garlic Bread 149, Tomato Pasta 249, Coke 60.

---

## Testing & Verification

### Golden rule: stop the dev server before running tests

`npm test` boots isolated app runtimes (unique MongoDB database + unique BullMQ queue prefix per test file), **but the rider hot-path keys in local Redis are shared** (`riders:geo`, `riders:last_seen`, `riders:online`, `riders:dirty`, `surge:zone:*`). A running dev server or stray worker with active schedulers could sweep riders/flush locations during a test and cause timing flakes. Therefore:

1. Make sure Redis + MongoDB replica set are up (`npm run local:up`).
2. **Stop `npm start` / `npm run dev` / `npm run worker` / any stray Node server** in another terminal (`Ctrl+C`).
3. Run lint and tests. Restart the server afterwards if you need the website.

### Commands

```bash
# 1. Services (Redis + MongoDB replica set) must be reachable; no HTTP server needed
npm run local:up
npm run local:status   # shows Redis/Mongo/PRIMARY; API line is informational

# 2. Stop any running API/worker process, then:
npm run lint           # ESLint, exit 0 expected
npm test               # full Vitest suite: 10 files, 85 tests
```

Expected tail of a clean run:

```text
 Test Files  10 passed (10)
      Tests  85 passed (85)
```

Run a single suite or the race suite:

```bash
npx vitest run server/tests/m4_dispatch_races.test.js
npm run test:race      # alias for m4_dispatch_races
npx vitest run server/tests/web_demo.test.js
```

**How test isolation works** (`server/tests/helpers/app.js`):

- Each test file calls `startTestApp({ name, config })`, which creates a unique database `tomato_test_<name>_<suffix>` and queue prefix `t-<name>-<suffix>`, then drops the database and closes its runtime on teardown.
- Vitest runs files sequentially in a single fork (`fileParallelism: false`, `singleFork: true`) because all files share the local Redis instance.
- Tests load `.env` via `dotenv/config`; override endpoints with `TEST_MONGODB_URI` / `TEST_REDIS_URL` if needed.
- Maintenance intervals are pushed far into the future in most tests; dedicated tests drive the flusher/sweeper/schedulers deterministically (including a 300 ms scheduler test).
- Config passed to `startTestApp` overrides defaults (e.g. `enableEvalActors: false` for disabled-gate tests).

### Coverage map (10 files, 85 tests)

| Suite | Tests | Covers | Checkpoint |
|---|---|---|---|
| `m1_auth_errors` | 12 | Register/login/JWT claims, duplicate email, validation, canonical error envelope, invalid ObjectIds, malformed JSON, request IDs, eval actors hook/gate | CP-1 (M1) |
| `m2_state_idempotency` | 14 | Order creation/totals/menu fallback/surge, idempotent replay + concurrent idempotency, conflict, ownership, full FSM and role matrix, terminal immunity, capacity release, dynamic ETA in views | CP-2 (M2) |
| `m3_locations_offline` | 5 | Hot-path Redis pipeline with no per-ping Mongo write, `bulkWrite` flusher + 7-day TTL index, offline sweeper + offer expiry/re-dispatch + `rider_offline` SSE, 300 ms maintenance scheduler | CP-3 (M3) |
| `m4_dispatch_races` | 9 | Async dispatch enqueue, single PENDING offer + bounded timeout job, offer listing/ownership/expiry, atomic accept, concurrent accepts succeed once, capacity race, offline rider rejection, 410 past `expiresAt`, no duplicate re-dispatch, retry backoff up to max | CP-4 (M4) |
| `m5_tracking_eta` | 6 | ETA formula pre/post pickup + speed clamp, SSE auth (Bearer/`?token=`) and errors, initial snapshot + keepalive, status/offer/assignment/location/eta events with monotonic ids, location throttle window, subscriber isolation + zero Redis subscription leaks | CP-5 (M5) |
| `m6_payment_webhook` | 9 | Missing/malformed/bad signatures, timestamp tolerance, exact raw bytes (whitespace/multi-v1), atomic `PAID` + `PLACED -> ACCEPTED`, idempotent event id, concurrent duplicate delivery, amount mismatch without consuming event id, payload validation, settled replay never regresses state | CP-6 (M6) |
| `m7_ai_support` | 8 | 4 tool definitions + 7 delay reasons, auth/ownership/validation, deterministic fallbacks (`PAYMENT_PENDING`, `CANCELLED`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, `TRAFFIC_OR_DISTANCE`, `ON_TIME`), optional OpenAI-compatible LLM tool loop + grounding guardrail + timeout/error fallback | CP-7 (M7) |
| `bonus_features` | 7 | B1 batching accepted/denied thresholds, B2 surge per geohash5 + clamp + totals + widened radius, B3 sliding-window limits for auth register/login, orders, support and rider locations with headers and `Retry-After` | CP-8 (B1–B3) |
| `web_demo` | 4 | Website payment helper: unauth/foreign/invalid id, server-signed webhook -> `PAID` + `ACCEPTED`, idempotent duplicate without extra events, cancelled -> `409 ORDER_NOT_PAYABLE`, unknown -> `404 ORDER_NOT_FOUND`, eval-disabled -> `404 NOT_FOUND` | Website addendum |
| `eval_contract` | 11 | Black-box CP-0/CP-9 acceptance contract: `/healthz`, `/docs` + resolvable OpenAPI `$ref`s + exact 13 paths, root website 200 + `/demo` SPA fallback when built (else 302 `/docs`), eval actor shapes, order idempotency/shape, envelope/400s, webhook raw-byte HMAC, support 7-key shape, bounded jobs/offers, atomic accept + SSE monotonic ids + location + delivery, capacity race, cancellation matrix + terminal immutability, eval-disabled 404 | CP-0 / CP-9 |

**Total: 12 + 14 + 5 + 9 + 6 + 9 + 8 + 7 + 4 + 11 = 85 tests.**

### Live end-to-end smoke test (`npm run smoke`)

With the server running (`npm start`) and `ENABLE_EVAL_ACTORS=true`, run in a second terminal:

```bash
npm run smoke
# or against a deployed service:
npm run smoke -- --url https://<your-service>.onrender.com
# or: SMOKE_URL=https://<your-service>.onrender.com npm run smoke
```

`scripts/smoke.js` drives only the public HTTP API: register -> eval actors (1 restaurant + 4 riders) -> order -> support (`PAYMENT_PENDING`) -> demo pay -> duplicate pay -> support (`RESTAURANT_PREP_DELAY`) -> READY -> rider offer/accept -> SSE snapshot -> 5 location pings + `PICKED_UP` -> `DELIVERED` -> audit trail -> support (`ON_TIME`) -> idempotent payment replay on delivered order. It prints one `PASS`/`FAIL` line per check and exits `0` only when all **20 checks** pass (`SMOKE_RESULT=ALL_PASS`). Each run seeds its actors in a fresh random area (>= ~65 km from the eval default center), so stale online riders from earlier runs or the website demo cannot intercept its offer - repeated `npm run smoke` runs pass back-to-back.

> Do not run `npm run smoke` or the simulator at the same time as `npm test`; both use the same local Redis hot keys.

### Full verification sequence

```bash
# A. Clean static + automated verification (server stopped)
npm ci
npm run lint
npm test

# B. Build and start
npm run build
npm start          # leave running in terminal 1

# C. Live checks (terminal 2)
npm run local:status
curl.exe http://localhost:4000/healthz
curl.exe -I http://localhost:4000/docs
curl.exe http://localhost:4000/docs/openapi.json
npm run smoke

# D. Optional load simulation against the running server
npm run simulate -- --riders 100 --orders 300 --duration 120
```

### Verified local results (this repository)

| Check | Result |
|---|---|
| `npm ci` / `npm run build` | exit 0; Vite 8 builds 34 modules into `client/dist` |
| `npm run lint` | exit 0 (ESLint clean) |
| `npm test` | exit 0 — **10 files / 85 tests passed** (sequential, ~80–120 s) |
| `npm run smoke` | exit 0 — **20/20 checks PASS**, `SMOKE_RESULT=ALL_PASS` |
| `GET /` / `GET /demo` | `200 text/html` built SPA (`<div id="root"></div>`) |
| `GET /docs` / `GET /docs/openapi.json` | `200` Swagger UI; `200` OpenAPI 3.1 JSON with 13 paths |
| `GET /healthz` | `200 {"status":"ok","mongo":"connected","redis":"ready","workers":true}` |
| Unknown API route | `404` canonical envelope `NOT_FOUND` with `request_id` |
| Simulator (100 riders / 300 orders / 120 s) | exit 0 — 300 delivered, 0 double assignments, 0 capacity breaches, 0 assignment mismatches, 0 errors |

---

## Load Simulator

The simulator drives a **running** server over real HTTP (no direct DB access): seeds actors via `/api/eval/actors`, creates and pays orders, accepts offers concurrently (including deliberate capacity races), pings rider locations, advances orders to delivered, and audits server state via `GET /api/orders/:id`.

**Prerequisites:** server running with `ENABLE_EVAL_ACTORS=true`, and simulator + server share `PAYMENT_WEBHOOK_SECRET` (simulator loads `.env` via `dotenv/config`; override with `--webhook-secret`).

```bash
npm run simulate -- --riders 100 --orders 300 --duration 120
```

Useful flags: `--url <base>` (default `http://127.0.0.1:4000` or `$SIM_URL`/`$BASE_URL`), `--restaurants` (10), `--customers` (30), `--capacity` (2), `--webhook-secret`, `--poll-interval-ms` (600), `--location-interval-ms` (5000), `--pickup-delay-ms` (600), `--deliver-delay-ms` (900), `--drain-timeout-seconds` (45), `--near-lat`/`--near-lng` (paired; default is a fresh random area >= ~65 km from the default eval center to avoid stale actors from prior runs), `--verbose`, `--help`.

**Verified local result:**

```json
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

## Deploying (Vercel + Render)

Recommended topology: **Vercel** serves the static ReactJS SPA (`client/`), **Render** runs the backend (`tomato-live-api`: Express API + SSE gateway + BullMQ workers) with a Redis-compatible datastore (a Render Key Value instance, or any managed Redis URL), and **MongoDB Atlas** provides the managed replica set. The API has CORS enabled, so the Vercel origin can call the Render origin directly. Nothing is deployed automatically by this repository; the steps below use your own Vercel, Render and Atlas accounts.

Deployment files already in the repo:

| File | Purpose |
|---|---|
| `render.yaml` | Render Blueprint: free Node web service `tomato-live-api` (region `oregon`, `npm ci`, `npm start`, health `/healthz`), auto-generates `JWT_SECRET`, and prompts for `MONGODB_URI` and `REDIS_URL` (see the Redis note below) |
| `client/vercel.json` | Vercel config when the project Root Directory is `client/` (Vite auto-detected; `/demo` rewrite to `/index.html`) |
| `vercel.json` | Vercel config when the project Root Directory is the repo root (`npm --prefix client ci`, `npm --prefix client run build`, output `client/dist`, `/demo` rewrite) |
| `client/.env.example` | Documents `VITE_API_BASE_URL` for the split frontend -> backend connection |

> **Why doesn't `render.yaml` create the Redis instance itself?** Render free workspaces allow only **one** free Key Value instance. If the workspace already has one, a Blueprint that defines a second Key Value fails the whole sync with `creating redis: cannot have more than 1 free tier Key Value instance` and the web service is never created. The Blueprint therefore prompts for `REDIS_URL`: paste the existing Key Value's internal URL (same region) or any Redis-compatible URL. If your workspace has no free Key Value yet, create one from the dashboard (step 2.1) or enable the commented Key Value block at the bottom of `render.yaml` to let the Blueprint create it.

> **Single-service alternative:** to host everything on one origin, skip Vercel and create the Render Web Service with build command `npm ci && npm run build`. Express then serves the React SPA at `/` and `/demo` alongside the API. The `render.yaml` Blueprint is tuned for the split deployment, so it only runs `npm ci` on the backend side.

### 1. Create a free MongoDB Atlas replica set

1. Sign in at [cloud.mongodb.com](https://cloud.mongodb.com) -> **Create** -> **M0 Free** (pick a region near Render's `oregon`, e.g. AWS `us-west-2`), and create the cluster.
2. **Database Access** -> add a database user with a strong password.
3. **Network Access** -> **Add IP Address** -> allow `0.0.0.0/0` (needed for Render's egress on the free plan; restrict this later for production).
4. **Connect** -> **Drivers** -> copy the SRV URI and add the database name `tomato_live` before the `?`:

   ```text
   mongodb+srv://<user>:<password>@<cluster-host>/tomato_live?retryWrites=true&w=majority
   ```

   Atlas clusters are replica sets, so multi-document transactions and the startup replica-set assertion work. URL-encode special characters in the password.

### 2. Prepare Redis and deploy the backend on Render (Blueprint, ~3 minutes)

1. Make sure a Redis-compatible instance is available in **oregon** (the region set in `render.yaml`):
   - **Already have a free Render Key Value?** Open it in the Render Dashboard -> **Connect** -> copy the **Internal** connection string (`redis://red-xxxxxxxxxxxxxxxxxxxx:6379`). It must be in the same region as `tomato-live-api`; if it lives in another region, either edit `region:` in `render.yaml` to match before syncing, or use an external TLS Redis URL instead.
   - **No free Key Value yet?** **New +** -> **Key Value** -> **Free**, region `oregon`, Maxmemory Policy `noeviction`, IP allow list empty (private network only) -> **Create Key Value**. Copy the **Internal** URL from **Connect**.
   - Each Render workspace can have only **one** free Key Value instance. Reuse the existing one, or delete it first only if it is an unused leftover.
2. Open the one-click Blueprint link (or Render Dashboard -> **New +** -> **Blueprint** -> connect `22Rupesh/order-tracking-engine`):

   **https://render.com/deploy?repo=https://github.com/22Rupesh/order-tracking-engine**

3. Sign in with GitHub and grant Render access to the repository. Render reads `render.yaml` from `main` and shows one resource: `tomato-live-api` (Web Service, Free, Oregon).
4. When prompted, paste the Atlas URI into `MONGODB_URI` and the Internal Redis URL into `REDIS_URL`. `JWT_SECRET` is generated automatically.
   - **Already have a failed/older Blueprint sync?** Render only prompts for `sync: false` variables (like `MONGODB_URI` and `REDIS_URL`) during the initial Blueprint creation; later syncs ignore them. Push/sync the latest `render.yaml`, and if `tomato-live-api` is created without those values, open it -> **Environment** -> add `MONGODB_URI` and `REDIS_URL` -> **Save Changes** (this triggers a redeploy).
5. Click **Apply / Deploy** and wait for the build (`npm ci`) and the `/healthz` health check to pass. Copy the service URL from the dashboard — it is usually `https://tomato-live-api.onrender.com`, but Render appends a suffix if the name is already taken, so always use the exact URL shown.
6. Sanity-check from your machine (free Render services cold-start in ~30–60 s after 15 minutes of inactivity, so the first request may be slow):

   ```bash
   curl https://<backend>.onrender.com/healthz
   # -> {"status":"ok","mongo":"connected","redis":"ready","workers":true}
   curl.exe -I https://<backend>.onrender.com/docs           # 200 Swagger UI
   curl https://<backend>.onrender.com/docs/openapi.json     # OpenAPI 3.1, 13 paths
   curl.exe -I https://<backend>.onrender.com/               # 302 -> /docs (the SPA lives on Vercel)
   ```

7. Optional: run the live smoke test / simulator against the deployment (`ENABLE_EVAL_ACTORS=true` is already set in `render.yaml`):

   ```bash
   npm run smoke -- --url https://<backend>.onrender.com
   npm run simulate -- --url https://<backend>.onrender.com --riders 20 --orders 60 --duration 30
   ```

Blueprint environment variables (already in `render.yaml`; adjust in the Render Dashboard if you deploy manually):

| Key | Value |
|---|---|
| `NODE_ENV` | `production` |
| `NODE_VERSION` | `22.19.0` |
| `MONGODB_URI` | Atlas SRV URI (prompted at Blueprint creation) |
| `REDIS_URL` | Internal URL of a Render Key Value in `oregon` (prompted at Blueprint creation), or any Redis-compatible URL |
| `JWT_SECRET` | `generateValue: true` (256-bit random) |
| `JWT_EXPIRES_IN` | `24h` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (change for production; must match the simulator/webhook clients) |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` |
| `ENABLE_EVAL_ACTORS` | `true` (enables `/api/eval/actors`, the `/demo` backend and `/api/web/demo/pay/:id`; set `false` to remove the public eval/demo surface) |
| `RUN_API`, `RUN_WORKERS` | `true`, `true` (API, SSE, workers and schedulers all run in this one web service) |
| `QUEUE_PREFIX` | `tomato` |
| `LLM_API_KEY` | empty (deterministic support); add a Groq key in the dashboard to enable the tool-calling LLM |

> Notes: Render sets `PORT` automatically, so do not set it in the dashboard. Free web services spin down after 15 minutes without traffic and wake on the next request (the first `/healthz` may take ~30–60 s). While asleep, workers and schedulers are paused with the service. The free Render Key Value is in-memory only (25 MB, 50 connections): if it restarts, unfinished BullMQ jobs are gone and the offline sweeper re-dispatches affected orders.

### 3. Point the Vercel frontend at the Render backend

1. Vercel Dashboard -> your project -> **Settings** -> **Environment Variables** -> add `VITE_API_BASE_URL` = `https://<backend>.onrender.com` (no trailing slash) for **Production** (add it for Preview too if you use preview deployments).
2. Confirm the project's **Root Directory**:
   - Repo root (`./`) — uses the tracked root `vercel.json` (`npm --prefix client ci`, `npm --prefix client run build`, output `client/dist`, `/demo` SPA rewrite); or
   - `client/` — Vercel auto-detects Vite and uses `client/vercel.json` for the `/demo` rewrite.

   Both configurations are supported; the Vercel build needs no backend code. (The old `client/package.json` accidentally listed the repo root as a `file:..` dependency; that stray link was removed so Vercel installs only React/Vite packages.)
3. **Redeploy** the project (Deployments -> ... -> Redeploy, or push a commit). Vite inlines `VITE_API_BASE_URL` at build time, so adding the variable alone does not update the existing bundle.
4. Verify the split deployment:
   - Open the Vercel URL: the header health pill turns live (it polls `apiUrl('/healthz')`) and the footer API docs links open the Render `/docs`.
   - Open `https://<vercel-app>/demo`, place a demo order and watch SSE updates arrive from the Render backend.
   - If the SPA calls the Vercel origin `/api/*` and gets 404s, `VITE_API_BASE_URL` was missing at build time — set it and redeploy.

### 4. Deploy the frontend on Vercel (if not deployed yet)

1. [vercel.com/new](https://vercel.com/new) -> import `22Rupesh/order-tracking-engine`.
2. Framework preset: **Vite** (auto-detected when Root Directory is `client/`), or **Other** with the root `vercel.json`; build command/output come from the config file.
3. Add `VITE_API_BASE_URL` (step 3) before the first deploy, then **Deploy**.
4. Optional: test the same production build locally before pushing:

   ```bash
   npm --prefix client ci
   VITE_API_BASE_URL=https://<backend>.onrender.com npm --prefix client run build
   # PowerShell: $env:VITE_API_BASE_URL="https://<backend>.onrender.com"; npm --prefix client run build
   ```

### 5. Optional: manual Render setup (without the Blueprint)

- **Key Value**: reuse your existing free instance or create New + -> Key Value -> Free, region `oregon`, max memory policy `noeviction`, persistence off, IP allow list empty (private network only). Only one free Key Value instance is allowed per workspace.
- **Web Service**: New + -> Web Service -> connect the repo -> Runtime **Node**, region `oregon` (or the same region as your Key Value), build command **`npm ci`**, start command **`npm start`**, health check path **`/healthz`** (use build command `npm ci && npm run build` if you want Express to serve the SPA too).
- Add the environment variables from the table above, using the Key Value's **internal** connection string for `REDIS_URL`.

Share the deployed backend base URL (and the Vercel URL) with the evaluator.

---

## Scripts Reference

| Command | Description |
|---|---|
| `npm start` | Start API + SSE + BullMQ workers + maintenance schedulers |
| `npm run dev` | Start with `node --watch` |
| `npm run worker` | Worker-only process (`RUN_API=false`) |
| `npm run local:up` | Start local Redis + MongoDB replica set without Docker (creates `.env` if missing) |
| `npm run local:status` | Print Redis / MongoDB / API health; exits 1 when services are down |
| `npm run local:down` | Stop only the services started by `npm run local:up` |
| `npm run local:dev` | Run `local:up`, then start the server with `node --watch` |
| `npm test` | Full Vitest suite (10 files / 85 tests, sequential isolated DBs) |
| `npm run test:race` | Dispatch race suite only (`m4_dispatch_races`) |
| `npm run lint` | ESLint over the repo |
| `npm run smoke` | Live 20-check end-to-end smoke test against a running server (`-- --url <base>`) |
| `npm run simulate -- [flags]` | Real-HTTP load simulator |
| `npm run build` | Clean-installs client deps from `client/package-lock.json` (`npm --prefix client ci`) + builds the website into `client/dist` |
| `npm run client:dev` | Vite dev server for the website on `:5173` (proxies API to `:4000`) |
| `npm run client:install` / `client:build` | Clean-install (`npm ci`) / build only the React client under `client/` |

---

## Troubleshooting

### Setup and runtime

| Symptom | Fix |
|---|---|
| Startup fails with transaction / replica set error | MongoDB must run as a replica set (`--replSet rs0` + `rs.initiate`), not standalone. It must also be listed in `MONGODB_URI` with `?replicaSet=rs0`. |
| `npm run local:up` says port 27017 is a standalone MongoDB | Stop it or set `MONGODB_URI` to a free port (e.g. `mongodb://127.0.0.1:27018/tomato_live?replicaSet=rs0`) in `.env` and rerun `npm run local:up`. |
| `npm run local:up` says `redis-server was not found` | Put a portable Redis build under `.local/tools/redis/`, install Memurai/Redis, or set `REDIS_SERVER_BIN`. |
| `EADDRINUSE` on port 4000 | Another server is running. Stop it, or change `PORT` in `.env`. |
| Health `workers: false` or dispatch never runs | Ensure `RUN_WORKERS=true` in at least one process and Redis is reachable. |
| BullMQ warns about `maxRetriesPerRequest` | Code already sets `maxRetriesPerRequest: null` on the queue connection; don't replace it with the plain API Redis client. |
| `TRANSACTION_ABORTED` / Redis `MISCONF` evictions | Set Redis `maxmemory-policy noeviction`. |
| `/docs` redirects or UI is blank | This repo serves `/docs` directly with HTTP 200 and injects `<base href="/docs/">`; verify `/docs/openapi.json` returns the spec. |
| `/` shows Swagger (302 to `/docs`) instead of the website | `client/dist` has not been built. Run `npm run build` and restart the server; build output is gitignored. |
| `/demo` says the demo kitchen is disabled (`404 NOT_FOUND`) | Set `ENABLE_EVAL_ACTORS=true` in `.env` and restart the server; `/api/eval/actors` and `/api/web/demo/pay/:id` are intentionally gated. |
| `POST /api/eval/actors` returns `404 NOT_FOUND` | Set `ENABLE_EVAL_ACTORS=true` in `.env` and restart. |
| Webhook returns `401 INVALID_SIGNATURE` | Sign `${t}.${rawBody}` exactly as sent (no re-serialization) with `PAYMENT_WEBHOOK_SECRET`; system clock skew beyond `WEBHOOK_TOLERANCE_SECONDS` gives `WEBHOOK_TIMESTAMP_EXPIRED`. |
| Simulator leaves unfinished orders | Increase `--drain-timeout-seconds` (offer timeouts can take up to 30 s) and ensure enough riders/capacity for the order rate. |
| Simulator sees foreign offers | Use a fresh `--near-lat/--near-lng` (default is a fresh area) or restart with a clean eval namespace; old online actors from prior runs may otherwise receive offers. |
| Windows PowerShell `curl -I` fails | Use `curl.exe` (PowerShell's `curl` alias does not accept `-I`/`-H` the same way). |

### Deployment (Vercel + Render)

| Symptom | Fix |
|---|---|
| Vercel site loads but the health pill is offline and `/demo` API calls return 404 | `VITE_API_BASE_URL` was not set at build time. Add it in Vercel -> Settings -> Environment Variables (`https://<backend>.onrender.com`, no trailing slash) and redeploy. |
| Vercel build installs backend packages or fails around `file:..` | Ensure Root Directory is either repo root (tracked `vercel.json` runs `npm --prefix client ci`) or `client/` (Vite preset). The stray `tomato-live: file:..` dependency was removed from `client/package.json`; if an old project cached it, trigger a clean redeploy. |
| Render Blueprint sync fails with `creating redis: cannot have more than 1 free tier Key Value instance` | Your Render workspace already has a free Key Value instance. `render.yaml` no longer creates a second one — it prompts for `REDIS_URL`. Sync the latest `render.yaml`; if Redis is not prompted on a re-sync, add `REDIS_URL` manually in `tomato-live-api` -> Environment (the existing Key Value's **Internal** URL, same region). If the existing instance is an unused leftover, delete it or keep it for reuse. |
| Render service was created without `MONGODB_URI` / `REDIS_URL` (health check fails, app falls back to localhost) | `sync: false` values are only prompted during the initial Blueprint creation. Open `tomato-live-api` -> **Environment** -> add `MONGODB_URI` and `REDIS_URL` -> **Save Changes** (auto-redeploys), or delete the Blueprint/service and re-run the one-click link. |
| Render deploy fails its health check or `/healthz` returns 503 | Check Render logs. `MONGODB_URI` must be an Atlas replica-set SRV URI with the database user password URL-encoded; allow `0.0.0.0/0` in Atlas Network Access; `REDIS_URL` must be the same-region Key Value connection string with `noeviction` (or an external TLS Redis URL); `RUN_WORKERS=true`. `/healthz` stays 503 until Mongo, Redis and workers are all ready. |
| First request to Render after a quiet period returns 502/503 or times out | The free web service spun down after 15 minutes of inactivity; wait ~30–60 s for it to wake and retry. While asleep, BullMQ workers and schedulers are paused with the service. |
| `curl.exe -I https://<backend>.onrender.com/` returns `302` to `/docs` | Expected for the split deployment (SPA is hosted on Vercel). For single-service hosting, set the Render build command to `npm ci && npm run build` so `client/dist` exists. |
| Demo/SSE works on localhost but not from the Vercel domain | Confirm `VITE_API_BASE_URL` equals the Render `https://` origin (no trailing slash) and that the Vercel deployment was rebuilt after setting it; cross-origin SSE needs `ENABLE_EVAL_ACTORS=true` on the backend for the demo actors and CORS is already enabled server-side. |

### Tests and smoke

| Symptom | Fix |
|---|---|
| `npm test` has random failures in sweeper / scheduler / LLM timing tests | Stop any running `npm start`, `npm run dev`, `npm run worker` or stray `node server/src/server.js` process before running tests. The test suite needs exclusive access to local Redis hot keys. Check with `Get-Process node` (PowerShell) or `ps aux \| grep node`. |
| Tests fail with `ECONNREFUSED 127.0.0.1:27017/27018` or `6379` | Redis/MongoDB are not running or `.env` points to the wrong ports. Run `npm run local:up` and check `npm run local:status`. |
| Tests fail because MongoDB is not a replica set (`Transaction numbers are only allowed on a replica set member or mongos`) | Start MongoDB with `--replSet rs0` and run `rs.initiate` (use `npm run local:up` or Docker Compose). |
| `npm run build` fails in `client/` | Delete `client/node_modules` and rerun `npm run build` (`npm --prefix client ci` runs automatically). Do not run `npm --prefix client install` from the repo root: npm would treat the root package as a `file:..` dependency and re-add it to `client/package.json`. |
| `npm run smoke` fails at eval actors with 404 | Server is not running with `ENABLE_EVAL_ACTORS=true` in the same environment (`.env`) as the server; restart the server. |
| `npm run smoke` gets `429 RATE_LIMITED` on register | Per-IP auth limit (`RATE_LIMIT_AUTH_PER_MIN`, default 20/min) is exhausted. Wait for the 60 s window or restart the server/test window. |
| `npm run smoke` times out waiting for an offer | Ensure `RUN_WORKERS=true` and Redis is reachable by the server. The smoke script seeds its own riders in a fresh random area each run, so earlier actors cannot intercept the offer; if it still times out, restart the server and rerun. |
| `npm run local:status` exits 1 with API unreachable | The API server is not running (`npm start`) — expected when only Redis/Mongo are up. |

---

## Security Notes

- **Never commit `.env`** or real secrets; `.gitignore` excludes `.env`, `.env.*` (except `.env.example`) and `.local/`. Use strong random `JWT_SECRET` (32+ chars) and a production `PAYMENT_WEBHOOK_SECRET`.
- **Webhook integrity:** HMAC-SHA256 over exact raw request bytes (`${t}.${rawBody}`) with timestamp tolerance; amount verification and idempotency via unique event id. Signature checks happen before JSON parsing/validation.
- **Eval seam:** `/api/eval/actors` and `/api/web/demo/pay/:id` are disabled unless `ENABLE_EVAL_ACTORS=true`. Set it `false` in production if you do not want the public eval/demo surface (the landing page and docs still work).
- **Demo payment helper:** signs the deterministic payload server-side; `PAYMENT_WEBHOOK_SECRET` never reaches the browser. Requires authenticated owner customer or admin; already-paid orders return an idempotent duplicate without further state changes.
- **Authorization:** order views/actions enforce ownership and role checks; rider endpoints require the matching rider (or admin); support requires the owning customer (or admin).
- **Rate limits:** Redis sliding-window limits are active on auth, orders, support and rider locations (fail-open only if Redis errors).
- **Money integrity:** totals, surge multipliers and delivery fees are always computed server-side; webhook amounts must match the stored order total within 0.01.
- **Concurrency:** assignment/capacity changes happen only inside MongoDB transactions with conditional updates and unique indexes; never in untrusted client state.

---

## License

This project is licensed under the **MIT License** — see the [`LICENSE`](./LICENSE) file for the full text.

Copyright (c) 2026 22Rupesh

The MIT License permits use, copy, modification, merge, publication, distribution, sublicensing and/or sale of the software, provided the copyright notice and permission notice are included in all copies or substantial portions. The software is provided "as is", without warranty of any kind.
