import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { DeliveryTransport } from '../delivery/transport';
import { EmailStatus } from '../generated/prisma/client';
import { errorMessage } from '../lib/errors';
import { errorFields, withLogContext } from '../lib/logger';
import type { EmailJobData } from '../queue/email-queue';
import { createRedis, type AppContext } from '../runtime/context';
import { createEmailProcessor, type ProcessOutcome } from './process-email';

export interface WorkerStats {
  granted: number;
  denied: Record<string, number>;
  sent: number;
  failed: number;
}

export interface RunningWorker {
  worker: Worker<EmailJobData, ProcessOutcome>;
  stats: WorkerStats;
  close(): Promise<void>;
}

export function startEmailWorker(context: AppContext, transport: DeliveryTransport): RunningWorker {
  const { config, logger, prisma } = context;
  const stats: WorkerStats = { granted: 0, denied: {}, sent: 0, failed: 0 };
  const pendingWrites = new Set<Promise<unknown>>();

  const processor = createEmailProcessor({
    prisma,
    allocator: context.allocator,
    transport,
    logger,
    config,
    metrics: {
      granted: () => (stats.granted += 1),
      denied: (reason) => (stats.denied[reason] = (stats.denied[reason] ?? 0) + 1),
    },
  });

  // BullMQ workers block on their connection, so they get a dedicated one.
  const connection = createRedis(config.REDIS_URL, 'worker', logger);
  const worker = new Worker<EmailJobData, ProcessOutcome>(
    config.EMAIL_QUEUE_NAME,
    (job: Job<EmailJobData>, token?: string) =>
      withLogContext({ jobId: job.id ?? job.data.emailId }, () => processor(job, token)),
    {
      connection,
      concurrency: config.WORKER_CONCURRENCY,
      maxStalledCount: 2,
      stalledInterval: 30_000,
    },
  );

  worker.on('completed', (job, outcome) => {
    if (outcome.result === 'sent') stats.sent += 1;
    logger.info({ jobId: job.id, emailId: job.data.emailId, outcome }, 'email job completed');
  });

  worker.on('failed', (job, error) => {
    if (!job) return;
    const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1) || error instanceof UnrecoverableError;
    logger.warn({ jobId: job.id, emailId: job.data.emailId, attemptsMade: job.attemptsMade, exhausted, ...errorFields(error) }, 'email job failed');
    if (!exhausted) return;
    stats.failed += 1;
    // The processor already wrote FAILED for failures it saw. This covers the ones
    // it could not see (for example a job failed for stalling too often). Shutdown
    // waits for these writes; the reconciler repairs any that are still lost.
    const write = prisma.email
      .updateMany({
        where: { id: job.data.emailId, status: { in: [EmailStatus.SCHEDULED, EmailStatus.QUEUED, EmailStatus.RETRYING, EmailStatus.SENDING] } },
        data: {
          status: EmailStatus.FAILED,
          lastError: errorMessage(error),
          completedAt: new Date(),
          claimToken: null,
          claimedAt: null,
          nextAttemptAt: null,
        },
      })
      .catch((writeError: unknown) => logger.error({ emailId: job.data.emailId, ...errorFields(writeError) }, 'could not persist FAILED'))
      .finally(() => pendingWrites.delete(write));
    pendingWrites.add(write);
  });

  worker.on('error', (error) => logger.error(errorFields(error), 'email worker error'));
  logger.info({ concurrency: config.WORKER_CONCURRENCY, transport: transport.name, sandbox: transport.sandbox }, 'email worker started');

  return {
    worker,
    stats,
    async close() {
      // Stops taking new jobs and waits for in-flight ones; the caller enforces the deadline.
      await worker.close();
      await Promise.allSettled([...pendingWrites]);
      await connection.quit().catch(() => connection.disconnect());
      logger.info({ stats }, 'email worker stopped');
    },
  };
}
