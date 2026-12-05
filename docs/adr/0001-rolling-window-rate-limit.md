# ADR 0001: Rolling-window rate limit in one Lua script, with reserved retry slots

- Status: accepted
- Date: 2026-12-04

## Context

Each batch sets two limits for its sender: a maximum number of sends per hour and a
minimum gap between sends. Several workers, possibly on different machines, send for
the same sender at the same time, so the check and the update must be atomic.

The first version kept a counter per UTC hour (`HMGET` / `HSET` in a Lua script).
Two problems:

1. **Boundary burst.** A fixed window resets on the hour, so a sender can send its
   full limit at 10:59 and again at 11:00: up to twice the limit in any 60 minutes.
2. **Thundering herd.** Every denied job got the same retry time (the next hour, or
   the last grant plus the gap). They all woke together, one won, the rest were
   denied again. With 5,000 queued emails that is O(N²) wake-ups, each costing an
   `EVAL` and a Postgres write.

## Decision

`backend/src/rate-limit/send-slot-allocator.ts`, one script loaded with
`defineCommand` (EVALSHA), two sorted sets per sender under one hash tag:

- `grants`: the Redis-server time of every grant still inside the window. A grant
  is issued only if, at that instant, fewer than `limit` grants have a timestamp in
  `(now - window, now]` and the newest grant is at least `minGap` old. These two
  checks run against real grants only, so they are the guarantee.
- `slots`: grants plus reservations (`r:<emailId>`). A denied caller is placed at
  the tail of this schedule: the earliest time that is at least `minGap` after the
  last slot and leaves at most `limit - 1` slots in the window ending there. That
  time is returned as `retryAt`, so N denied jobs get N distinct times.

Rules that keep this safe and live:

- Reservations only decide *when to ask again*. When a job comes back, the grant
  check runs again against real grants, so a wrong reservation can delay a send but
  cannot cause an over-grant.
- A job whose reservation has arrived is checked before newcomers are considered,
  and if another grant beat it, it waits only until the next feasible instant (it
  keeps its place instead of going to the back of the queue).
- An abandoned reservation (job cancelled, worker gone) costs at most one gap:
  a newcomer is granted once `lastSlot + minGap` has passed. Cancelling an email
  also removes its reservation.
- Time comes from `redis.call('TIME')`, never from worker clocks.
- Arguments are validated before the first write, because Redis does not roll back
  a script that fails half-way.
- Entries at or before `now - window` are trimmed on every call, and both keys get
  a TTL just past the last slot plus one window.

Limits are snapshotted per batch (they used to overwrite the sender's settings, so
older batches silently inherited the newest values). Each send is checked against
its own batch's limit, counted over all of the sender's grants. A strict batch
therefore never sends while the sender is at or above the strict cap, but it can wait
while a looser batch from the same sender is using the window.

## Consequences

- Any 60-minute window contains at most `limit` grants per sender and consecutive
  grants are at least `minGap` apart. Tested with 200 simultaneous callers and a
  randomised multi-window property test against real Redis
  (`backend/test/integration/allocator.test.ts`), and re-checked from recorded grant
  times in the load test (`docs/PERFORMANCE.md`).
- Denied jobs are mostly denied once. Extra denials come from timer jitter (a job
  that wakes a few milliseconds late collides with the next slot), not from a
  shared retry time.
- Memory per sender is O(limit + waiting jobs) sorted-set entries; each call is
  O(log n).
- A slot is consumed when granted, not when the send succeeds. A failed or crashed
  send still counts. This is conservative: it can under-use the limit, never exceed it.
- If Redis loses its data, the allocator forgets recent grants and could allow up to
  one extra window's worth of sends for a sender. Accepted for this project; the
  alternative (rebuilding the window from Postgres `lastAttemptAt` on a cold start)
  is noted in the README as future work.
- `RATE_WINDOW_MS` exists so tests and the load test can use a short window. It is
  3,600,000 (one hour) in every real deployment.

## Alternatives considered

- **Fixed window plus documentation.** Simplest, but the 2x burst is exactly what
  a per-hour limit is meant to prevent.
- **Token bucket.** Smooths bursts but answers a different question ("rate over time")
  than "at most N per rolling hour", which is how mailbox providers state limits.
- **BullMQ group rate limiting.** A BullMQ Pro feature, and it cannot express a
  per-batch limit or a minimum gap.
