# PulseGrid

[![CI](https://github.com/akshay-hudev/PulseGrid/actions/workflows/ci.yml/badge.svg)](https://github.com/akshay-hudev/PulseGrid/actions/workflows/ci.yml)

An email scheduling service. You upload a recipient list, pick a start time, a gap
between emails and a cap per rolling hour; every recipient becomes a durable job, and
workers send them over SMTP without breaking the sender's limits, even with several
workers running, and recover on their own when a worker or Redis fails.

Next.js · Express 5 · BullMQ · PostgreSQL 16 (Prisma 7) · Redis 7 · TypeScript (strict)

> PulseGrid started as a take-home exercise and has been extended since: rolling-window
> rate limiting, end-to-end idempotency, leases and a reconciler, tests, CI and a load test.

## Contents

- [Live demo](#live-demo)
- [Architecture](#architecture)
- [Data model](#data-model)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)
- [Failure modes](#failure-modes)
- [API](#api)
- [Run it locally](#run-it-locally)
- [Configuration](#configuration)
- [Testing](#testing)
- [Performance](#performance)
- [Deployment](#deployment)
- [Known limitations and future work](#known-limitations-and-future-work)

## Live demo

- Frontend: https://pulse-grid-hazel.vercel.app (Vercel).
- API, worker and reconciler: https://pulsegrid-api-68w5.onrender.com (one Render free web
  service; `/health`, `/ready`). Postgres on Neon (us-west-2), Redis on Render Key Value.
  On the free plan the API sleeps after 15 minutes without traffic; the first request
  wakes it in about 40 seconds (see [Known limitations](#known-limitations-and-future-work)).
- **Demo workspace:** "Open the demo workspace" on the sign-in page logs you into a
  shared, seeded account without Google. It is rate-limited per visitor, capped at 25
  recipients per batch, cleared daily, and its mail only ever goes to the
  [Ethereal](https://ethereal.email) sandbox: you can open every sent message from the
  dashboard, and nothing reaches a real inbox.

## Architecture

```mermaid
flowchart LR
  B[Browser] -->|Auth.js session| N[Next.js on Vercel<br/>pages + server proxy]
  N -->|x-api-internal-secret<br/>x-user-id, x-request-id| A[Express API]
  A -->|1 transaction:<br/>Batch + Email rows| P[(PostgreSQL<br/>source of truth)]
  A -->|addBulk, jobId = emailId| Q[(Redis<br/>BullMQ delayed jobs)]
  Q --> W[Workers 1..N]
  W -->|EVALSHA, Redis TIME| L[(Redis<br/>rate allocator)]
  W -->|lease, outcome| P
  W -->|SMTP| S[Ethereal / Mailpit sandbox]
  W -.->|or HTTP, where SMTP ports are blocked| G[Next.js delivery route] -.-> S
  R[Reconciler] -->|scan open rows| P
  R -->|re-enqueue missing jobs| Q
```

What happens to one email:

1. **Submit.** The browser posts the batch to the Next.js proxy with an `Idempotency-Key`
   it keeps for the life of the compose dialog. The proxy checks the session and
   forwards to the API with the service secret and the user id.
2. **Accept.** The API validates with zod, then writes one `Batch` row (unique per
   `(userId, idempotencyKey)`, with a hash of the request) and one `Email` row per
   recipient in a single transaction. A replay returns the original batch; the same
   key with a different payload gets `409`.
3. **Enqueue.** One BullMQ delayed job per email, `jobId = email.id`, so enqueueing
   twice is a no-op. If Redis is down the request still succeeds; the reconciler
   enqueues later.
4. **Send.** At the scheduled time a worker asks the Lua allocator for a slot. Denied:
   it gets a distinct future slot and re-delays itself without consuming an attempt.
   Granted: it claims the row with a lease (`SENDING`, `claimToken`, `claimedAt`), sends
   over SMTP with `Message-ID: <emailId@pulsegrid.mail>`, and records `SENT`,
   `RETRYING` or `FAILED` fenced on its claim token.
5. **Recover.** Every minute the reconciler compares open Postgres rows with BullMQ and
   repairs anything missing, finished-but-open, or stuck in an expired lease.

The API, worker and reconciler are roles of one Node process
(`PROCESS_ROLES=api,worker,reconciler`): Docker Compose runs them as separate
containers, the free deployment runs them in one ([ADR 0003](docs/adr/0003-single-process-free-tier.md)).

## Data model

```mermaid
erDiagram
  User ||--o{ SenderAccount : owns
  User ||--o{ Batch : submits
  SenderAccount ||--o{ Batch : "sends"
  Batch ||--|{ Email : contains
  User { uuid id PK; string email UK; bool isDemo }
  SenderAccount { uuid id PK; uuid userId FK; string email; int hourlyLimit "default for the form"; int minDelayMs }
  Batch { uuid id PK; uuid userId FK; string idempotencyKey "UNIQUE(userId, key)"; char64 requestHash; string subject; text textBody; int hourlyLimit "snapshot"; int delayBetweenEmailsMs "snapshot" }
  Email { uuid id PK "also the BullMQ job id"; uuid batchId FK; string toEmail "UNIQUE(batchId, toEmail)"; enum status; uuid claimToken "lease"; timestamptz claimedAt; int attemptCount; timestamptz completedAt }
```

```mermaid
stateDiagram-v2
  [*] --> SCHEDULED: row committed
  SCHEDULED --> QUEUED: job enqueued
  QUEUED --> SENDING: slot granted + lease claimed
  RETRYING --> SENDING: slot granted + lease claimed
  SENDING --> SENT
  SENDING --> RETRYING: transient error
  SENDING --> FAILED: permanent error or last attempt
  SENDING --> SENDING: lease expired, resent
  SCHEDULED --> CANCELLED
  QUEUED --> CANCELLED
  RETRYING --> CANCELLED
```

Invariants are enforced by the database, not just the code
([migration](backend/prisma/migrations/20261204090000_batches_leases_constraints/migration.sql)):
`SENDING` rows have a claim token and time, `SENT` rows have `sentAt`, terminal rows
have `completedAt`, recipients are lower-case and unique per batch, limits are in range.
Indexes match the queries: `(userId, status, scheduledAt)` for the upcoming list,
`(userId, completedAt DESC, id DESC)` for history, `(status, id)` for the reconciler.

## Design decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| Rolling 60-minute window, enforced in one Lua script against Redis time ([ADR 0001](docs/adr/0001-rolling-window-rate-limit.md)) | A per-hour counter allows 2x the limit across an hour boundary. One script means no read-modify-write race between workers; Redis time means worker clock skew cannot matter. | One sorted-set entry per grant per sender (bounded by the limit). |
| Denied jobs reserve distinct future slots | All denied jobs used to wake at the same instant and be denied again (O(N²) wake-ups). Now each job is typically denied once. | Reservations are hints: a job that wakes late may be denied once more. |
| Limits snapshotted on each batch | Scheduling a batch used to overwrite the sender's limits, changing older batches. | A strict batch can wait while a looser batch from the same sender uses the window. |
| Idempotency key per compose session, `UNIQUE(userId, key)` plus request hash | The old client generated a key per click, so a retry after a timeout duplicated the batch; keys were also global, so two users could collide. | Clients must keep the key until they get an answer (the UI does). |
| At-least-once delivery with leases and a stable Message-ID ([ADR 0002](docs/adr/0002-at-least-once-delivery.md)) | SMTP has no idempotency key; losing mail is worse than a detectable duplicate. | A crash after the SMTP server accepts can send one duplicate, after the lease expires. |
| Postgres is the source of truth; a reconciler repairs Redis | Redis is a cache of the schedule, not the record of it. | A full scan of open rows per interval (fine for thousands of rows). |
| Real `CANCELLED` state instead of deleting rows | History and audit survive; cancel and send are mutually exclusive through conditional updates. | Rows are kept; the demo account is pruned daily. |
| Shared service secret between Next.js and the API | Simple and enough for one trusted frontend; compared in constant time. | Whoever holds the secret can act as any user (see limitations). |

## Failure modes

| What fails | What happens |
|---|---|
| Client times out and retries the submit | Same idempotency key: the API returns the original batch (`200`, `Idempotency-Replayed: true`). |
| Two identical submits race | One insert wins on the unique index; the other replays it. Tested with 10 concurrent requests. |
| Redis is down when a batch is submitted | Rows are committed and the request succeeds; the reconciler enqueues them when Redis is back. |
| Redis loses all data | The reconciler re-enqueues every open row within one interval. The allocator forgets recent grants (see limitations). |
| Worker crashes before SMTP | The job stalls, BullMQ re-runs it; the lease makes the next attempt wait until it expires, then sends. |
| Worker crashes after SMTP accepted, before `SENT` | After the lease expires the email is resent with the same Message-ID. Tested by killing a worker mid-send and flushing Redis. |
| SMTP returns 4xx / network error | `RETRYING`, exponential backoff (5 s base), up to `JOB_ATTEMPTS`; the last failure writes `FAILED` before BullMQ is told. |
| SMTP returns 5xx | `FAILED` immediately, no retries. |
| User cancels while a worker is about to send | Whichever conditional update commits first wins; the loser sees zero rows updated and backs off. |
| Rate limit reached | The job is re-delayed to its reserved slot without consuming an attempt; the dashboard shows the next slot. |
| Shutdown while sending | Readiness reports `draining`, in-flight sends get `SHUTDOWN_TIMEOUT_MS` to finish, then the process exits; unfinished rows are recovered via their lease. |
| Bad configuration | The process exits at start-up with every problem listed (zod). |

## API

All `/api` routes require `x-api-internal-secret`; user routes also require `x-user-id`.
Only the Next.js server calls them. Errors are always
`{ "error": { "code", "message", "requestId", "details?" } }`.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | Liveness: the process is up. No dependencies. |
| GET | `/ready` | Readiness: Postgres and Redis answer within 2 s and the process is not draining (else `503`). |
| POST | `/api/auth/sync` | Upsert a Google user and their default sender (called by Auth.js). |
| POST | `/api/auth/demo` | Demo sign-in; `404` unless `DEMO_LOGIN_ENABLED`, rate-limited per `x-client-ip`. |
| GET | `/api/senders` | The user's active senders. |
| POST | `/api/schedule` | Requires `Idempotency-Key`. `201` created, `200` replayed, `409` key reused with a different payload, `422` demo limit. |
| GET | `/api/emails/scheduled?limit&cursor` | Open emails, by planned time. Cursor pagination. |
| GET | `/api/emails/history?limit&cursor` | Sent, failed and cancelled, newest first. |
| GET | `/api/stats` | Count per status. |
| GET | `/api/batches` | Recent batches with per-status counts. |
| POST | `/api/emails/:id/cancel` | Idempotent; `409` if already sending or finished. |
| POST | `/api/batches/:id/cancel` | Cancels every email of the batch that has not started sending. |

Every response carries `x-request-id` (taken from the caller or generated), and every
log line for that request or job includes it.

## Run it locally

Requirements: Node 22, Docker.

```bash
# Full stack in containers: Postgres, Redis, Mailpit, migrations, API (+ reconciler), worker
cd backend
cp .env.example .env            # then set API_INTERNAL_SECRET (openssl rand -hex 32)
docker compose up --build --scale worker=3
curl localhost:4000/ready       # {"status":"ready",...}
# Sent mail: http://localhost:8025 (Mailpit)

# Frontend
cd ../frontend
cp .env.example .env.local      # same API_INTERNAL_SECRET, AUTH_SECRET, DEMO_LOGIN_ENABLED=true
npm ci && npm run dev           # http://localhost:3000, "Open the demo workspace"
```

For backend development outside Docker: `npm ci`, `npm run db:deploy`, `npm run dev`
(watches `src/runtime/main.ts` with the roles from `.env`).

## Configuration

Validated at start-up by [`backend/src/config/env.ts`](backend/src/config/env.ts); the
process refuses to start with a list of every problem. Defaults are safe for production
except where a value is required.

**Backend**

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | required | PostgreSQL connection string. |
| `REDIS_URL` | required | Redis connection string (`redis://` or `rediss://`). Needs `maxmemory-policy noeviction` for BullMQ. |
| `API_INTERNAL_SECRET` | required, 32+ chars | Shared with the Next.js server. |
| `PROCESS_ROLES` | `api` | Comma list of `api`, `worker`, `reconciler`. |
| `PORT` | `4000` | HTTP port for the `api` role. |
| `CORS_ORIGINS` | `http://localhost:3000` | Comma list. Localhost is rejected when `NODE_ENV=production`. |
| `NODE_ENV` / `LOG_LEVEL` | `development` / `info` | Logs are JSON (pino). |
| `API_RATE_LIMIT_PER_MINUTE` | `120` | Per user, stored in Redis so it holds across instances. |
| `BODY_LIMIT` | `1mb` | JSON body limit. |
| `TRUST_PROXY_HOPS` | `1` | For client IPs behind a load balancer. |
| `EMAIL_QUEUE_NAME` | `pulsegrid-email` | BullMQ queue. |
| `WORKER_CONCURRENCY` / `JOB_ATTEMPTS` | `10` / `5` | Per worker process / per email. |
| `SENDING_LEASE_MS` | `120000` | Must exceed `DELIVERY_TIMEOUT_MS`. |
| `RECONCILE_INTERVAL_MS` | `60000` | Reconciler period. |
| `SHUTDOWN_TIMEOUT_MS` | `20000` | Hard deadline for graceful shutdown. |
| `RATE_WINDOW_MS` | `3600000` | The rolling window. Only lowered by tests and the load test. |
| `DELIVERY_TRANSPORT` | `smtp` | `smtp`, or `http-gateway` to send through the Next.js delivery route. |
| `DELIVERY_MODE` | `sandbox` | `sandbox` only allows SMTP hosts in `SANDBOX_SMTP_HOSTS`; demo mail always requires a sandbox. |
| `SANDBOX_SMTP_HOSTS` | `smtp.ethereal.email,localhost,127.0.0.1,mailpit` | Hosts that capture mail instead of relaying it. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | – / `587` / `false` | Required for `smtp` transport on worker processes. |
| `SMTP_GATEWAY_URL` | – | Required for `http-gateway` transport. |
| `DELIVERY_TIMEOUT_MS` | `30000` | Per send. |
| `DEMO_LOGIN_ENABLED` | `false` | Enables `/api/auth/demo`. |
| `DEMO_MAX_RECIPIENTS` / `DEMO_MAX_OPEN_EMAILS` / `DEMO_LOGINS_PER_HOUR_PER_IP` / `DEMO_RETENTION_HOURS` | `25` / `100` / `10` / `24` | Demo limits and daily pruning. Demo batches also cannot exceed the demo sender's 60/hour and 2 s gap. |

**Frontend** (`frontend/.env.example`): `AUTH_SECRET`, `AUTH_URL`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `BACKEND_API_URL`, `API_INTERNAL_SECRET`, `DEMO_LOGIN_ENABLED`,
`DEMO_MAX_RECIPIENTS`, and for the delivery route `ETHEREAL_SMTP_HOST`,
`ETHEREAL_SMTP_PORT`, `ETHEREAL_SMTP_USER`, `ETHEREAL_SMTP_PASS`
(`SMTP_GATEWAY_ALLOW_LIVE=true` would allow a non-Ethereal host; never set for the demo).

## Testing

```bash
cd backend
npm run lint && npm run typecheck
npm test                    # unit
npm run test:integration    # real Postgres 16 + Redis 7 via Testcontainers (Docker required)
cd ../frontend && npm run lint && npm run typecheck && npm test && npm run build
```

Integration tests start throwaway containers (or use `TEST_DATABASE_URL` /
`TEST_REDIS_URL`), apply the real migrations, and exercise:

- **Allocator:** 200 simultaneous callers never exceed the cap; rolling-window rollover;
  minimum gap; denied callers get distinct slots; a randomised multi-window property
  test with concurrent workers; abandoned reservations; arguments validated before any
  write.
- **Idempotency:** replay returns the original batch; a different payload is `409`;
  10 concurrent identical submits create one batch; keys are per user; limits are
  snapshotted; a Redis failure during submit leaves rows for the reconciler.
- **Delivery:** two workers respect the gap; transient errors retry; every configured
  attempt is used; permanent errors fail at once; cancelled rows are never sent; live and
  expired leases; demo mail refuses a non-sandbox transport; a worker killed after the
  SMTP server accepted, plus a Redis flush, is recovered and resent with the same
  Message-ID; the reconciler repairs a lost `FAILED` write.
- **HTTP:** health/readiness and draining, error shape, request ids, body limits,
  malformed JSON, per-user rate limits, demo-login limits, history pagination.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all of the above plus both
builds on every pull request and push to `main`.

## Performance

Measured with [`backend/loadtest/run.ts`](backend/loadtest/run.ts): the real API and
worker processes, real Postgres and Redis, and an SMTP sink that records when each
Message-ID arrives. Full method, machine, all three runs and their anomalies:
[docs/PERFORMANCE.md](docs/PERFORMANCE.md).

On a 12th-gen Core i5 laptop (Postgres and Redis in Docker on the same machine, SMTP sink
answering in 50 ms):

| | Measured |
|---|---|
| 2,000 emails due at once, 1 worker (10 concurrent jobs) | 109-118 emails/s |
| Same, 4 worker processes | 213-261 emails/s |
| Drift p95 for that backlog, 1 vs 4 workers | 16.7-18.9 s vs 8.1-10.0 s |
| Rate cap binding (5 senders, 30 per window, 100 ms gap, 4 workers) | 16-17.5 emails/s, the configured ceiling |
| Window or gap violations, every scenario of every run | **0** |
| Allocator denials per email under contention | 4.9 (7.7 before the clock-skew fix) |
| `POST /api/schedule`, 10 recipients, 20 connections | 69-133 requests/s, p99 0.3-1.8 s |

## Deployment

The frontend deploys to Vercel with the project root set to `frontend`.

The backend is one Node service. For a free host, run every role in one process:

| Setting | Value |
|---|---|
| Build | `npm ci --include=dev && npm run build` (in `backend/`; `--include=dev` because `NODE_ENV=production` would otherwise skip TypeScript) |
| Start | `npm run start:migrate` (applies migrations, then `node dist/runtime/main.js`) |
| Single-process flag | `PROCESS_ROLES=api,worker,reconciler` |
| Health check | `GET /health` (liveness), `GET /ready` (Postgres + Redis) |
| Required env | `DATABASE_URL`, `REDIS_URL`, `API_INTERNAL_SECRET`, `CORS_ORIGINS`, `NODE_ENV=production` |
| Delivery | `DELIVERY_TRANSPORT=http-gateway` + `SMTP_GATEWAY_URL=https://<frontend>/api/internal/email-delivery` where outbound SMTP is blocked, otherwise `smtp` with `SMTP_HOST=smtp.ethereal.email` and Ethereal credentials |
| Demo | `DEMO_LOGIN_ENABLED=true` on both the backend and the frontend |

Redis must not evict keys (`maxmemory-policy noeviction`). A free web service that
sleeps when idle also pauses the worker; emails due during that time go out when it
wakes (see Known limitations).

## Known limitations and future work

- **The free hosting sleeps.** The live API, worker and reconciler share one Render free
  web service, which stops after 15 minutes without HTTP traffic and wakes on the next
  request (about 40 s). While it sleeps nothing is sent: jobs wait in Redis and rows
  wait in Postgres. On wake the worker runs every overdue job at once (still within the
  sender's limits) and the reconciler re-enqueues anything Redis lost. An email
  scheduled for a quiet period therefore goes out late, when someone next opens the
  app, not on time. Render's free Key Value also keeps no data across restarts, which
  resets the queue (rebuilt from Postgres) and the rate window (see below). A paid
  always-on instance, or a separate worker, removes this.
- **At-least-once, not exactly-once.** A crash after the SMTP server accepts a message
  can send it twice (same Message-ID). An outbox with a provider that supports
  idempotency keys would close this.
- **Redis data loss resets the rate window.** The queue is rebuilt from Postgres, but
  the allocator forgets recent grants, so a sender could exceed its cap for up to one
  window after the loss. Rebuilding the window from `lastAttemptAt` on a cold start
  would fix it.
- **One trusted frontend.** The API trusts `x-user-id` from anyone holding
  `API_INTERNAL_SECRET`. A signed, short-lived token per request would limit the blast
  radius of a leaked secret.
- **The reconciler scans all open rows** each interval. Fine for thousands of rows; at
  larger scale it should page through an index on a `nextCheckAt` column.
- **One sender per Google account,** created at sign-in; there is no UI to add senders
  or real SMTP credentials, by design for a sandbox demo.
- **Single Redis and Postgres instance.** Nothing here has been run on a multi-node
  cluster, although the allocator's keys use a hash tag so the script is Cluster-safe.

## Repository layout

```text
backend/
  src/config         zod-validated configuration
  src/runtime        entrypoint (roles, graceful shutdown) and shared context
  src/http           Express app, middleware, routes
  src/services       batch scheduling (idempotency) and cancellation
  src/rate-limit     Lua send-slot allocator
  src/worker         BullMQ processor (leases, retries) and worker wiring
  src/reconciler     Postgres -> BullMQ repair loop
  src/delivery       SMTP and HTTP-gateway transports
  prisma             schema and migrations
  test               unit and integration tests
  loadtest           load-test harness
frontend/
  src/app            landing, sign-in, dashboard, API proxy, delivery route
  src/components     dashboard and landing components
  src/lib            API client, CSV/recipient parsing, schedule preview
docs/                ADRs and performance results
```
