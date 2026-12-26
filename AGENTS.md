# AGENTS.md — Tomato Live Backend (MERN + Redis/BullMQ)

## Stack & Architectural Rules
- Stack: Node.js 24 LTS (code is compatible with Node >= 20), Express 5 (ES Modules, strict JavaScript + JSDoc), MongoDB 8.0 + Mongoose 8 (Replica Set), Redis 7.4+/Valkey + ioredis + BullMQ 5.x, Zod validation, React 18/19 + Vite optional frontend under `client/`.
- Keep the API deployable as one service (`server/`), running Express API + SSE Gateway + BullMQ Dispatch Worker + Sweeper Worker (with optional separate worker entrypoint `npm run worker` supported via `RUN_WORKERS=false`).
- BullMQ connection MUST set `maxRetriesPerRequest: null` and queues MUST set `removeOnComplete` and `removeOnFail` bounds.
- NEVER run dispatch/matching logic synchronously inside an HTTP request handler. Enqueue a BullMQ job and return immediately.
- NEVER mutate order status, rider assignment, or rider capacity without atomic conditional updates / MongoDB transactions.
- ALWAYS capture raw request bytes before JSON parsing on `POST /api/payments/webhook` for HMAC-SHA256 verification.
- Exact test-hook paths and JSON shapes defined in `PRD.md` are IMMUTABLE. Do not rename keys, nest payloads, or change status semantics.

## Consistent Error Format
Every non-2xx JSON response MUST match:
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

## Non-Negotiable Self-Verification Discipline

1. Before marking ANY checkpoint `CP-N` complete, you MUST execute its exact verification commands in the terminal and inspect the actual stdout/stderr and exit codes.
2. NEVER assume code works by reading it. If a test fails, fix the root cause and re-run the entire verification suite for that checkpoint.
3. For every checkpoint report, output a Markdown evidence table:
`| Check ID | Command Run | Exit Code | Key Assertion / Metric | Status (PASS/FAIL) |`
4. Do NOT start `CP-(N+1)` while ANY row in `CP-N` is `FAIL` or unexecuted.
5. Never commit `.env`, secrets, or hardcoded JWT secrets. Keep `.env.example` updated.
6. After modifying any API endpoint, regenerate/update OpenAPI spec served at `/docs` and verify `/docs/openapi.json` returns valid HTTP 200 JSON.
