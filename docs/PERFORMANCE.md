# Performance

Everything below was measured on one laptop on 2026-12-05 with
[`backend/loadtest/run.ts`](../backend/loadtest/run.ts). Raw output of every run is in
[`docs/perf/`](perf/). These are numbers for this machine and this setup, not
capacity claims for any hosted environment.

## Setup

| | |
|---|---|
| Machine | 12th Gen Intel Core i5-1235U (10 cores, 12 threads), 16 GB RAM, Windows 11 |
| Runtime | Node 22.14.0; API and workers run from the production build (`dist/`), each worker a separate Node process |
| Datastores | PostgreSQL 16.13 and Redis 7.4.8 in Docker Desktop containers on the same laptop |
| SMTP | An in-process sink (`smtp-server`) that accepts every message after a fixed **50 ms** and records when each Message-ID arrives |
| Worker settings | `WORKER_CONCURRENCY=10` per process, everything else default |

What is measured:

- **Throughput**: messages received by the sink divided by the time between the first and
  the last arrival.
- **Schedule drift**: arrival time at the sink minus the email's planned `scheduledAt`.
- **Over-grants**: recomputed after the run from the grant timestamps recorded in Postgres
  (`lastAttemptAt` is the allocator's Redis-time grant): for every sender, any 10 s (or
  60 min) window holding more grants than the batch limit, and any two consecutive grants
  closer than the batch gap.
- **Duplicate deliveries**: Message-IDs that reached the sink more than once.
- **Allocator denials per email**: how many times a job was told "not yet" before it was
  granted, from each worker's counters at shutdown.

## Scenarios

1. **Throughput, 1 vs 4 workers.** 20 senders x 100 emails = 2,000 emails, all planned for
   the same instant, no gap, cap not binding (10,000/hour). Drift here is how long the
   backlog takes to drain, so it mainly measures throughput.
2. **Rate cap binding.** 5 senders x 120 emails = 600 emails, 100 ms gap, at most 30 per
   rolling window, 4 workers. The window is shortened to 10 s with `RATE_WINDOW_MS` so four
   windows fit into a 35 s run; the code path is identical to the 60-minute window.
   Drift here is dominated by the cap, by design.
3. **API ingest.** `POST /api/schedule` with 10 recipients per batch, 2,000 requests over 20
   connections ([autocannon](https://github.com/mcollina/autocannon)), each with a fresh
   idempotency key, while no workers run. Each request is one transaction (1 batch row +
   10 email rows) plus a BullMQ `addBulk`.

## Results

Runs 2 and 3 use the current code. Run 1 was taken before the allocator returned its wait
in Redis time (commit `42194b2`); it is kept because it shows why that change was made.

| Scenario | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Throughput, 1 worker (emails/s) | 108.7 | *3.5, see note* | 117.8 |
| Throughput, 4 workers (emails/s) | 252.7 | 261.4 | 212.7 |
| Drift p50 / p95, 1 worker (s) | 11.4 / 18.9 | *see note* | 8.8 / 16.7 |
| Drift p50 / p95, 4 workers (s) | 4.5 / 8.1 | 4.6 / 8.1 | 5.5 / 10.0 |
| Cap binding: throughput (emails/s) | 17.1 | 16.0 | 17.5 |
| Cap binding: drift p95 (s) | 23.9 | 25.0 | 22.9 |
| Cap binding: allocator denials per email | 7.67 | 4.92 | 4.92 |
| **Over-grants (window + gap), all scenarios** | **0** | **0** | **0** |
| Duplicate deliveries, all scenarios | 0 | 6 (1-worker phase, see note) | 0 |
| API ingest (requests/s) | 133 | 69 | 105 |
| API ingest latency p50 / p99 (ms) | 138 / 302 | 198 / 1,775 | 145 / 733 |

Every email of every run was delivered and recorded `SENT`.

### What the numbers say

- **Workers scale, but not linearly.** One worker with 10 concurrent jobs delivered
  109-118 emails/s against a sink that takes 50 ms per message (the sink alone would allow
  200/s at that concurrency; the rest is Postgres and Redis round trips per email). Four
  workers delivered 213-261 emails/s, about 2x. All processes, Postgres and Redis share the
  same 10-core laptop, so the datastores become the bottleneck before the workers do.
- **The limiter held under contention.** Zero window or gap violations in every run,
  including 4 workers competing for 5 senders with a binding cap. The cap-binding
  throughput (16-17.5/s) matches the configured ceiling: 5 senders x 30 per 10 s = 15/s
  steady state, plus the first window filling at the 100 ms gap.
- **Denials per email under contention: 4.9.** Most are `MIN_GAP`: a job that wakes a few
  milliseconds after its reserved slot pushes every later slot of that sender back slightly,
  and the next job, arriving on time for its own slot, is told to wait a few more
  milliseconds. With slots only 100 ms apart this cascades. Each denial is one Redis call,
  one Postgres write and a re-delay; no attempt is consumed. Letting a late grant shift the
  following reservations would remove most of these (listed as future work).
- **Run 1 vs run 2/3 (clock skew).** Before `42194b2`, a worker re-delayed itself until the
  Redis-time `retryAt` using its own clock. Docker Desktop's VM clock and the Windows clock
  differ by a few milliseconds, so jobs woke "early", got `RESERVED`, and re-asked every
  20 ms. Scheduling the retry as "now + wait measured by Redis" cut denials per email from
  7.67 to 4.92.

### Notes on anomalies (reported, not removed)

- **Run 2, 1-worker phase:** the phase took 577 s instead of about 17 s, and 6 messages were
  delivered twice. The 4-worker phase that followed was normal. The most likely cause is
  the laptop or the Docker VM pausing during the phase (it is not reproducible: run 3,
  identical code, took 17 s). The duplicates are the documented at-least-once behaviour:
  jobs were stalled longer than the 120 s `SENDING` lease, so another attempt resent them
  with the same Message-ID, and the claim-token fence recorded exactly one outcome per email.
- **`MIN_GAP` denials with a zero gap (43 and 40 in the 1-worker phase of runs 2 and 3; run 1 did not record reasons):** with no gap
  configured, this reason can only appear if Redis' clock stepped backwards between two
  calls (Docker Desktop VM time sync). The allocator then treats the earlier grant as
  newer than "now" and defers, which is the safe direction.
- **API ingest varies 2x between runs** (69-133 requests/s); everything shares one laptop
  with Docker Desktop, so treat it as an order of magnitude.

## Reproduce

```bash
# Throwaway Postgres 16 and Redis 7 (the load test TRUNCATES and FLUSHES them)
docker run -d --name lt-pg -e POSTGRES_USER=pg -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=lt -p 55440:5432 postgres:16-alpine
docker run -d --name lt-redis -p 56390:6379 redis:7-alpine
cd backend
npm ci && npm run build
DATABASE_URL=postgresql://pg:pg@localhost:55440/lt npm run db:deploy
LOADTEST_DATABASE_URL=postgresql://pg:pg@localhost:55440/lt LOADTEST_REDIS_URL=redis://localhost:56390 npm run loadtest
```

`LOADTEST_SINK_LATENCY_MS` changes the simulated SMTP latency (default 50).
