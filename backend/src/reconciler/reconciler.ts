import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { EmailStatus } from '../generated/prisma/client';
import { errorFields } from '../lib/logger';
import { emailJob, type EmailJobData } from '../queue/email-queue';
import type { AppContext } from '../runtime/context';

export interface ReconcileReport {
  scanned: number;
  enqueued: number;
  markedFailed: number;
  demoBatchesPruned: number;
}

const OPEN_STATUSES: EmailStatus[] = [EmailStatus.SCHEDULED, EmailStatus.QUEUED, EmailStatus.RETRYING, EmailStatus.SENDING];

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/**
 * Postgres is the source of truth; Redis only holds the delayed-job index. The
 * reconciler walks every open row (keyset pagination by id) and repairs drift:
 *
 *  - open row with no BullMQ job (enqueue failed, Redis lost data) -> enqueue it
 *  - SENDING row whose lease expired and whose job is gone or finished -> re-enqueue;
 *    the processor then resends it (at-least-once)
 *  - open row whose job already failed for good (the FAILED write was lost) -> FAILED
 *  - open row whose job "completed" without a terminal status -> run it again
 *
 * A Redis lock keeps two processes from sweeping at the same time. Enqueueing is
 * idempotent anyway (job id = email id), so the lock is an optimisation, not a
 * correctness requirement.
 */
export class Reconciler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;
  private stopped = false;

  public constructor(
    private readonly context: AppContext,
    private readonly options: { pageSize?: number; settleMs?: number; lockKey?: string } = {},
  ) {}

  public start(): void {
    const { config, logger } = this.context;
    const tick = (): void => {
      if (this.stopped) return;
      this.running = this.runLocked()
        .then((report) => {
          if (report && (report.enqueued || report.markedFailed || report.demoBatchesPruned)) {
            logger.info({ report }, 'reconciler repaired state');
          }
        })
        .catch((error: unknown) => logger.error(errorFields(error), 'reconciler sweep failed'))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, config.RECONCILE_INTERVAL_MS);
        });
    };
    // First sweep shortly after boot so a restart recovers quickly.
    this.timer = setTimeout(tick, 1_000);
    logger.info({ intervalMs: config.RECONCILE_INTERVAL_MS }, 'reconciler started');
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  /** Runs one sweep if no other process holds the lock. Returns null when skipped. */
  public async runLocked(): Promise<ReconcileReport | null> {
    const { redis, config } = this.context;
    const key = this.options.lockKey ?? 'pulsegrid:reconciler:lock';
    const token = randomUUID();
    const acquired = await redis.set(key, token, 'PX', Math.max(config.RECONCILE_INTERVAL_MS * 2, 30_000), 'NX');
    if (acquired !== 'OK') return null;
    try {
      return await this.runOnce();
    } finally {
      await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    }
  }

  public async runOnce(now = new Date()): Promise<ReconcileReport> {
    const { prisma, queue, config } = this.context;
    const pageSize = this.options.pageSize ?? 500;
    // Rows touched very recently are probably mid-request (created but not yet
    // enqueued); leave them for the next sweep.
    const settledBefore = new Date(now.getTime() - (this.options.settleMs ?? 15_000));
    const leaseExpiredBefore = new Date(now.getTime() - config.SENDING_LEASE_MS);
    const report: ReconcileReport = { scanned: 0, enqueued: 0, markedFailed: 0, demoBatchesPruned: 0 };

    let cursor: string | undefined;
    for (;;) {
      const rows = await prisma.email.findMany({
        where: { status: { in: OPEN_STATUSES }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, status: true, scheduledAt: true, nextAttemptAt: true, claimedAt: true, updatedAt: true },
        orderBy: { id: 'asc' },
        take: pageSize,
      });
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]?.id;
      report.scanned += rows.length;

      const jobs = await Promise.all(rows.map((row) => queue.getJob(row.id)));
      const toEnqueue: Array<{ id: string; runAt: Date }> = [];

      for (const [index, row] of rows.entries()) {
        const job = jobs[index];
        if (row.status === EmailStatus.SENDING) {
          if (!row.claimedAt || row.claimedAt > leaseExpiredBefore) continue;
        } else if (row.updatedAt > settledBefore) {
          continue;
        }

        const state = job ? await jobState(job) : 'missing';
        if (state === 'alive') continue;

        if (state === 'failed') {
          const updated = await prisma.email.updateMany({
            where: { id: row.id, status: row.status },
            data: {
              status: EmailStatus.FAILED,
              completedAt: now,
              lastError:
                row.status === EmailStatus.SENDING
                  ? 'Delivery outcome unknown: the worker stopped mid-send and retries were exhausted'
                  : (job?.failedReason ?? 'Job failed').slice(0, 2_000),
              claimToken: null,
              claimedAt: null,
              nextAttemptAt: null,
            },
          });
          report.markedFailed += updated.count;
          continue;
        }

        if (state === 'completed' && job) await job.remove().catch(() => undefined);
        const runAt = row.status === EmailStatus.SENDING ? now : (row.nextAttemptAt ?? row.scheduledAt);
        toEnqueue.push({ id: row.id, runAt });
      }

      if (toEnqueue.length > 0) {
        await queue.addBulk(toEnqueue.map(({ id, runAt }) => emailJob(id, runAt, now.getTime())));
        await prisma.email.updateMany({
          where: { id: { in: toEnqueue.map(({ id }) => id) }, status: EmailStatus.SCHEDULED },
          data: { status: EmailStatus.QUEUED },
        });
        report.enqueued += toEnqueue.length;
      }
      if (rows.length < pageSize) break;
    }

    report.demoBatchesPruned = await this.pruneDemoData(now);
    return report;
  }

  /** The shared demo workspace keeps a rolling day of history. */
  private async pruneDemoData(now: Date): Promise<number> {
    const { prisma, config } = this.context;
    const cutoff = new Date(now.getTime() - config.DEMO_RETENTION_HOURS * 3_600_000);
    const deleted = await prisma.batch.deleteMany({
      where: { user: { isDemo: true }, createdAt: { lt: cutoff }, emails: { none: { status: { in: OPEN_STATUSES } } } },
    });
    return deleted.count;
  }
}

async function jobState(job: Job<EmailJobData>): Promise<'alive' | 'failed' | 'completed'> {
  // finishedOn is only set once a job is completed or has failed for good.
  if (!job.finishedOn) return 'alive';
  const state = await job.getState();
  if (state === 'failed') return 'failed';
  if (state === 'completed') return 'completed';
  return 'alive';
}
