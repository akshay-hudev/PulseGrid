# ADR 0003: One codebase, three roles; a single-process mode for free hosting

- Status: accepted
- Date: 2026-12-04

## Context

The system has three long-running responsibilities: the HTTP API, the BullMQ worker
and the reconciler. In production you want them separate (scale workers
independently, restart one without the others). The hosted demo has a budget of
zero, and free tiers generally offer web services but not background workers
(Render's free plan, for example, has no background workers and sleeps idle web
services).

## Decision

One entrypoint, `backend/src/runtime/main.ts`, reads `PROCESS_ROLES`, a comma list of
`api`, `worker` and `reconciler`, and starts only those parts. Every role shares one
validated config and one set of connections (`runtime/context.ts`).

- `docker-compose.yml` runs `api,reconciler` and `worker` as separate services and
  can scale workers (`--scale worker=N`). Correctness with several workers is what
  the allocator and lease tests cover.
- The free deployment runs `PROCESS_ROLES=api,worker,reconciler` in one web service.

Graceful shutdown is the same in both modes: readiness flips to `draining`, the HTTP
server stops accepting, the worker stops taking jobs and waits for in-flight ones,
the reconciler finishes its sweep, then connections close. A deadline
(`SHUTDOWN_TIMEOUT_MS`, default 20 s) forces exit if something hangs; any email still
mid-send keeps its lease and is recovered as described in ADR 0002.

## Consequences

- No separate code paths to keep in sync; the integration tests exercise the same
  modules that both modes run.
- In single-process mode, CPU-heavy work in one role slows the others. At demo scale
  this is not measurable; the API stays responsive because sending is I/O bound.
- A free web service that sleeps also stops the worker. Emails due while it sleeps
  are sent when it wakes (delayed jobs and the reconciler catch up). This is stated
  on the landing page and in the README.
