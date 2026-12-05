# ADR 0002: At-least-once delivery with leases, a reconciler and a stable Message-ID

- Status: accepted
- Date: 2026-12-04

## Context

SMTP offers no idempotency key. If a worker dies after the SMTP server accepted a
message but before `SENT` is written, nobody can know whether the message went out.
Two failure modes need an answer:

1. **Worker crash mid-send.** The old code only skipped rows that were already
   `SENT`, so BullMQ's stall recovery re-sent `SENDING` rows immediately and with no
   record that it was a resend.
2. **Redis data loss.** BullMQ keeps the delayed-job index in Redis. Reconciliation
   ran once at API start-up, for at most 1,000 rows, and ignored `RETRYING` and
   `SENDING` rows.

Exactly-once delivery is not achievable here; the choice is between at-most-once
(never resend, sometimes lose mail) and at-least-once (never lose, sometimes resend).

## Decision

At-least-once, made visible and deduplicable:

- **Lease.** Before sending, the worker claims the row with a compare-and-set:
  `UPDATE ... SET status='SENDING', claimToken=<uuid>, claimedAt=<grant time>
  WHERE status IN ('SCHEDULED','QUEUED','RETRYING')`. Cancel uses the same kind of
  conditional update, so send and cancel are mutually exclusive: whichever commits
  first wins.
- **Live lease.** A job that finds a `SENDING` row with a fresh lease postpones
  itself until the lease expires instead of sending in parallel.
- **Expired lease.** After `SENDING_LEASE_MS` (default 120 s, validated to be longer
  than the delivery timeout) the row is presumed abandoned and is sent again. The
  attempt counter shows it.
- **Stable Message-ID.** Every send of an email uses `Message-ID: <emailId@pulsegrid.mail>`
  and an `X-PulseGrid-Email-Id` header, so a receiving system can drop the duplicate.
- **Outcome writes are awaited and fenced.** `SENT`, `RETRYING` and `FAILED` updates
  include `claimToken` in their `WHERE`, so a worker that lost its lease cannot
  overwrite the outcome of the worker that took over. The final `FAILED` write
  happens inside the job, before BullMQ is told the job failed; the `failed` event
  handler is only a backstop, and shutdown waits for its writes.
- **Reconciler.** Postgres is the source of truth. Every `RECONCILE_INTERVAL_MS`
  (default 60 s) one process (Redis lock) walks all open rows with keyset
  pagination and repairs drift: missing job -> enqueue; expired `SENDING` lease with
  no live job -> enqueue (the processor then resends); job failed for good but row
  still open -> `FAILED`; job completed but row still open -> run again. The BullMQ
  job id is the email id, so enqueueing twice is a no-op.
- **Accepted, then enqueued.** `POST /api/schedule` commits the rows first. If Redis
  is down when enqueueing, the request still succeeds and the reconciler enqueues
  later.

## Consequences

- A crash after the provider accepted a message can produce one duplicate, after the
  lease expires, carrying the same Message-ID. Tested end to end: a worker is killed
  mid-send, Redis is flushed, and the email is recovered and resent with the same
  Message-ID (`backend/test/integration/delivery.test.ts`).
- Losing Redis delays mail by up to one reconciler interval (plus the lease, for rows
  that were mid-send); it does not lose mail.
- A `SENDING` row whose job exhausted its attempts is marked `FAILED` with "outcome
  unknown" rather than resent indefinitely.
- The reconciler scans every open row each interval. That is fine at this scale
  (thousands of rows); at millions it would need a `nextCheckAt` index instead.
