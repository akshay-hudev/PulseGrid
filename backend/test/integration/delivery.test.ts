import { randomUUID } from 'node:crypto';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermanentDeliveryError, messageIdFor } from '../../src/delivery/transport';
import { EmailStatus } from '../../src/generated/prisma/client';
import type { EmailJobData } from '../../src/queue/email-queue';
import { Reconciler } from '../../src/reconciler/reconciler';
import { closeContext, type AppContext } from '../../src/runtime/context';
import { scheduleBatch } from '../../src/services/batches';
import { createEmailProcessor } from '../../src/worker/process-email';
import { startEmailWorker, type RunningWorker } from '../../src/worker/email-worker';
import { createUser, FakeTransport, resetState, sleep, testContext, waitFor } from './helpers';

const contexts: AppContext[] = [];
const workers: RunningWorker[] = [];

function newContext(overrides: Record<string, string> = {}): AppContext {
  const context = testContext(overrides);
  contexts.push(context);
  return context;
}

const context = newContext({ JOB_ATTEMPTS: '3' });

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.close()));
});

afterAll(async () => {
  await Promise.all(contexts.map((each) => closeContext(each)));
});

beforeEach(async () => {
  await resetState(context);
});

async function schedule(
  target: AppContext,
  options: { recipients?: string[]; isDemo?: boolean; startAt?: Date; hourlyLimit?: number; delayMs?: number } = {},
) {
  // Demo batches may not exceed their sender's defaults, so give the sender loose ones.
  const { userId, senderId } = await createUser(target.prisma, { isDemo: options.isDemo ?? false, hourlyLimit: 10_000, minDelayMs: 0 });
  const outcome = await scheduleBatch(target, {
    userId,
    isDemo: options.isDemo ?? false,
    idempotencyKey: randomUUID(),
    schedule: {
      senderAccountId: senderId,
      recipients: options.recipients ?? ['a@example.com', 'b@example.com', 'c@example.com'],
      subject: 'Hello',
      textBody: 'Body',
      htmlBody: null,
      startAt: options.startAt ?? new Date(),
      delayBetweenEmailsMs: options.delayMs ?? 0,
      hourlyLimit: options.hourlyLimit ?? 1_000,
    },
  });
  return { userId, senderId, batchId: outcome.batch.id };
}

function emailsOf(target: AppContext, batchId: string) {
  return target.prisma.email.findMany({ where: { batchId }, orderBy: { toEmail: 'asc' } });
}

/** A minimal stand-in for a BullMQ job, for driving the processor directly. */
function fakeJob(emailId: string, attemptsMade = 0, attempts = 3): Job<EmailJobData> & { delayedUntil?: number } {
  const job = {
    id: emailId,
    data: { emailId },
    opts: { attempts },
    attemptsMade,
    moveToDelayed: (timestamp: number) => {
      job.delayedUntil = timestamp;
      return Promise.resolve();
    },
  } as unknown as Job<EmailJobData> & { delayedUntil?: number };
  return job;
}

describe('email worker (real BullMQ, real Postgres and Redis)', () => {
  it('sends every email once, records SENT, and uses a Message-ID derived from the email id', async () => {
    const transport = new FakeTransport();
    workers.push(startEmailWorker(context, transport));
    const { batchId } = await schedule(context);

    const emails = await waitFor(async () => {
      const rows = await emailsOf(context, batchId);
      return rows.every((row) => row.status === EmailStatus.SENT) && rows;
    }, { label: 'all emails SENT' });

    expect(transport.sent).toHaveLength(3);
    for (const email of emails) {
      expect(email.attemptCount).toBe(1);
      expect(email.completedAt).not.toBeNull();
      expect(email.claimToken).toBeNull();
      expect(transport.sent.find((sent) => sent.emailId === email.id)?.messageId).toBe(messageIdFor(email.id));
    }
  });

  it('respects the batch rate limit across two workers sharing the queue', async () => {
    const transport = new FakeTransport();
    workers.push(startEmailWorker(context, transport), startEmailWorker(context, transport));
    const { batchId } = await schedule(context, {
      recipients: Array.from({ length: 6 }, (_, index) => `r${index}@example.com`),
      delayMs: 300,
    });

    await waitFor(async () => (await emailsOf(context, batchId)).every((row) => row.status === EmailStatus.SENT), {
      label: 'rate-limited batch sent',
    });
    const grants = (await emailsOf(context, batchId)).map((row) => row.lastAttemptAt?.getTime() ?? 0).sort((a, b) => a - b);
    for (let index = 1; index < grants.length; index += 1) {
      expect((grants[index] as number) - (grants[index - 1] as number)).toBeGreaterThanOrEqual(300);
    }
  });

  it('retries a transient failure and records RETRYING in between', async () => {
    const transport = new FakeTransport().failNext(new Error('connection reset'));
    workers.push(startEmailWorker(context, transport));
    const { batchId } = await schedule(context, { recipients: ['only@example.com'] });

    await waitFor(async () => (await emailsOf(context, batchId))[0]?.status === EmailStatus.RETRYING, { label: 'RETRYING' });
    const [row] = await waitFor(async () => {
      const rows = await emailsOf(context, batchId);
      return rows[0]?.status === EmailStatus.SENT && rows;
    }, { timeoutMs: 30_000, label: 'SENT after retry' });
    expect(row?.attemptCount).toBe(2);
  });

  it('uses every configured attempt before marking FAILED', async () => {
    const twoAttempts = newContext({ JOB_ATTEMPTS: '2' });
    const transport = new FakeTransport().failNext(new Error('greylisted'), new Error('greylisted again'));
    workers.push(startEmailWorker(twoAttempts, transport));
    const { batchId } = await schedule(twoAttempts, { recipients: ['slow@example.com'] });

    const [row] = await waitFor(async () => {
      const rows = await emailsOf(twoAttempts, batchId);
      return rows[0]?.status === EmailStatus.FAILED && rows;
    }, { timeoutMs: 30_000, label: 'FAILED after two attempts' });
    expect(row?.attemptCount).toBe(2);
    expect(row?.lastError).toBe('greylisted again');
  });

  it('marks a permanent rejection FAILED without retrying', async () => {
    const transport = new FakeTransport().failNext(new PermanentDeliveryError('550 mailbox unavailable'));
    workers.push(startEmailWorker(context, transport));
    const { batchId } = await schedule(context, { recipients: ['bounce@example.com'] });

    const [row] = await waitFor(async () => {
      const rows = await emailsOf(context, batchId);
      return rows[0]?.status === EmailStatus.FAILED && rows;
    }, { label: 'FAILED' });
    expect(row?.attemptCount).toBe(1);
    expect(row?.lastError).toContain('550');
    expect(transport.sent).toHaveLength(0);
  });
});

describe('processor safety rules', () => {
  const processorFor = (transport: FakeTransport, leaseMs = 5_000) =>
    createEmailProcessor({
      prisma: context.prisma,
      allocator: context.allocator,
      transport,
      logger: context.logger,
      config: { SENDING_LEASE_MS: leaseMs, DELIVERY_MODE: 'sandbox' },
    });

  it('skips a row that was cancelled after its job started', async () => {
    const transport = new FakeTransport();
    const { batchId } = await schedule(context, { recipients: ['x@example.com'] });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');
    await context.prisma.email.update({ where: { id: email.id }, data: { status: EmailStatus.CANCELLED, completedAt: new Date() } });

    const outcome = await processorFor(transport)(fakeJob(email.id));
    expect(outcome).toEqual({ result: 'skipped', reason: 'already CANCELLED' });
    expect(transport.sent).toHaveLength(0);
  });

  it('postpones a row whose SENDING lease is still live instead of sending it twice', async () => {
    const transport = new FakeTransport();
    const { batchId } = await schedule(context, { recipients: ['x@example.com'] });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');
    const claimedAt = new Date();
    await context.prisma.email.update({
      where: { id: email.id },
      data: { status: EmailStatus.SENDING, claimToken: randomUUID(), claimedAt },
    });

    const job = fakeJob(email.id);
    await expect(processorFor(transport)(job)).rejects.toBeInstanceOf(DelayedError);
    expect(job.delayedUntil).toBeGreaterThanOrEqual(claimedAt.getTime() + 5_000);
    expect(transport.sent).toHaveLength(0);
  });

  it('resends a row whose SENDING lease expired, with the same Message-ID', async () => {
    const transport = new FakeTransport();
    const { batchId } = await schedule(context, { recipients: ['x@example.com'] });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');
    await context.prisma.email.update({
      where: { id: email.id },
      data: { status: EmailStatus.SENDING, claimToken: randomUUID(), claimedAt: new Date(Date.now() - 60_000), attemptCount: 1 },
    });

    const outcome = await processorFor(transport)(fakeJob(email.id));
    expect(outcome.result).toBe('sent');
    expect(transport.sent[0]?.messageId).toBe(messageIdFor(email.id));
    const row = await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } });
    expect([row.status, row.attemptCount]).toEqual([EmailStatus.SENT, 2]);
  });

  it('writes FAILED before reporting the last attempt as failed', async () => {
    const transport = new FakeTransport().failNext(new Error('timeout'));
    const { batchId } = await schedule(context, { recipients: ['x@example.com'] });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');

    await expect(processorFor(transport)(fakeJob(email.id, 2, 3))).rejects.toThrow('timeout');
    const row = await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe(EmailStatus.FAILED);
    expect(row.completedAt).not.toBeNull();
  });

  it('never records a delivered email as failed when the SENT write hits a database error', async () => {
    const transport = new FakeTransport();
    const { batchId } = await schedule(context, { recipients: ['x@example.com'] });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');

    // The first two SENT writes fail, as during a brief database failover.
    let failedWrites = 0;
    const emailDelegate = context.prisma.email;
    const flakyEmail = new Proxy(emailDelegate, {
      get(target, property) {
        if (property !== 'updateMany') return Reflect.get(target, property) as unknown;
        return (args: Parameters<typeof emailDelegate.updateMany>[0]) => {
          if (args.data.status === EmailStatus.SENT && failedWrites < 2) {
            failedWrites += 1;
            return Promise.reject(new Error('Connection terminated unexpectedly'));
          }
          return target.updateMany(args);
        };
      },
    });
    const prisma = new Proxy(context.prisma, {
      get: (target, property) => (property === 'email' ? flakyEmail : (Reflect.get(target, property) as unknown)),
    });
    const processor = createEmailProcessor({
      prisma,
      allocator: context.allocator,
      transport,
      logger: context.logger,
      config: { SENDING_LEASE_MS: 5_000, DELIVERY_MODE: 'sandbox' },
    });

    // Last attempt: a delivery error here would write FAILED, so this also proves the
    // database error is not treated as one.
    const outcome = await processor(fakeJob(email.id, 2, 3));
    expect(outcome.result).toBe('sent');
    expect(failedWrites).toBe(2);
    expect(transport.sent).toHaveLength(1);
    const row = await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } });
    expect([row.status, row.lastError]).toEqual([EmailStatus.SENT, null]);
  });

  it('refuses to send demo mail through a transport that is not a sandbox', async () => {
    const transport = new FakeTransport(false);
    const { batchId } = await schedule(context, { recipients: ['x@example.com'], isDemo: true });
    const [email] = await emailsOf(context, batchId);
    if (!email) throw new Error('missing email');

    await expect(processorFor(transport)(fakeJob(email.id))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(transport.sent).toHaveLength(0);
    expect((await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } })).status).toBe(EmailStatus.FAILED);
  });
});

describe('crash recovery', () => {
  it(
    'recovers a worker killed after the provider accepted the message, even if Redis lost its data',
    async () => {
      const crashing = new FakeTransport().hangAfterAccept();
      const doomed = startEmailWorker(context, crashing);
      const { batchId } = await schedule(context, { recipients: ['victim@example.com'] });

      const [email] = await waitFor(async () => {
        const rows = await emailsOf(context, batchId);
        return rows[0]?.status === EmailStatus.SENDING && crashing.sent.length === 1 && rows;
      }, { label: 'SENDING with message accepted' });
      if (!email) throw new Error('missing email');

      // Simulate the process dying mid-send, then Redis losing every key.
      await doomed.worker.close(true);
      await context.redis.flushdb();

      // Before the lease expires the reconciler must leave the row alone.
      const reconciler = new Reconciler(context, { settleMs: 0 });
      expect((await reconciler.runOnce()).enqueued).toBe(0);

      await sleep(5_200); // SENDING_LEASE_MS in tests is 5 s
      expect((await reconciler.runOnce()).enqueued).toBe(1);

      const recovery = new FakeTransport();
      workers.push(startEmailWorker(context, recovery));
      const row = await waitFor(async () => {
        const current = await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } });
        return current.status === EmailStatus.SENT && current;
      }, { label: 'SENT after recovery' });

      // At-least-once: the message went out twice, but both copies carry the same
      // Message-ID, so the receiving side can drop the duplicate.
      expect(recovery.sent[0]?.messageId).toBe(crashing.sent[0]?.messageId);
      expect(row.attemptCount).toBe(2);
    },
    40_000,
  );
});

describe('reconciler', () => {
  it('enqueues rows that never reached Redis and repairs a lost FAILED write', async () => {
    const isolated = newContext({ JOB_ATTEMPTS: '1' });
    const { batchId } = await schedule(isolated, { recipients: ['a@example.com', 'b@example.com'], startAt: new Date(Date.now() + 3_600_000) });
    const [first, second] = await emailsOf(isolated, batchId);
    if (!first || !second) throw new Error('missing emails');

    // Row 1: its job vanished (Redis data loss). Row 2: its job failed for good,
    // but the FAILED write never reached Postgres.
    await isolated.queue.remove(first.id);
    await isolated.queue.remove(second.id);
    await isolated.prisma.email.update({ where: { id: second.id }, data: { scheduledAt: new Date() } });
    await isolated.queue.add('send-email', { emailId: second.id }, { jobId: second.id, attempts: 1 });
    const failing = startEmailWorker(isolated, new FakeTransport().failNext(new PermanentDeliveryError('rejected')));
    await waitFor(async () => (await isolated.queue.getJob(second.id))?.finishedOn, { label: 'job failed' });
    await failing.close();
    await isolated.prisma.email.update({
      where: { id: second.id },
      data: { status: EmailStatus.QUEUED, completedAt: null, lastError: null, claimToken: null, claimedAt: null },
    });

    const report = await new Reconciler(isolated, { settleMs: 0 }).runOnce();
    expect(report).toMatchObject({ enqueued: 1, markedFailed: 1 });
    expect(await (await isolated.queue.getJob(first.id))?.getState()).toBe('delayed');
    expect((await isolated.prisma.email.findUniqueOrThrow({ where: { id: second.id } })).status).toBe(EmailStatus.FAILED);
  });

  it('prunes old demo batches once all their emails are finished', async () => {
    const { batchId, userId } = await schedule(context, { recipients: ['a@example.com'], isDemo: true });
    await context.prisma.email.updateMany({ where: { batchId }, data: { status: EmailStatus.CANCELLED, completedAt: new Date() } });
    await context.prisma.batch.update({ where: { id: batchId }, data: { createdAt: new Date(Date.now() - 48 * 3_600_000) } });

    const report = await new Reconciler(context, { settleMs: 0 }).runOnce();
    expect(report.demoBatchesPruned).toBe(1);
    expect(await context.prisma.email.count({ where: { userId } })).toBe(0);
  });
});
