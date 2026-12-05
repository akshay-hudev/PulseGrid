import { randomUUID } from 'node:crypto';
import { plannedSendTime, requestHash, type NormalizedSchedule } from '../domain/schedule';
import { EmailStatus, Prisma, type Batch } from '../generated/prisma/client';
import { AppError } from '../lib/errors';
import { errorFields } from '../lib/logger';
import { emailJob } from '../queue/email-queue';
import type { AppContext } from '../runtime/context';

export interface BatchSummary {
  id: string;
  senderAccountId: string;
  subject: string;
  recipientCount: number;
  startAt: string;
  delayBetweenEmailsMs: number;
  hourlyLimit: number;
  createdAt: string;
}

export interface ScheduleOutcome {
  batch: BatchSummary;
  /** True when the idempotency key matched an earlier identical request. */
  replayed: boolean;
}

export const CANCELLABLE: EmailStatus[] = [EmailStatus.SCHEDULED, EmailStatus.QUEUED, EmailStatus.RETRYING];
const ENQUEUE_CHUNK = 500;

function summarize(batch: Batch): BatchSummary {
  return {
    id: batch.id,
    senderAccountId: batch.senderAccountId,
    subject: batch.subject,
    recipientCount: batch.recipientCount,
    startAt: batch.startAt.toISOString(),
    delayBetweenEmailsMs: batch.delayBetweenEmailsMs,
    hourlyLimit: batch.hourlyLimit,
    createdAt: batch.createdAt.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function scheduleBatch(
  context: AppContext,
  input: { userId: string; isDemo: boolean; idempotencyKey: string; schedule: NormalizedSchedule },
): Promise<ScheduleOutcome> {
  const { prisma, config } = context;
  const { userId, idempotencyKey, schedule } = input;
  const hash = requestHash(schedule);

  const replay = async (): Promise<ScheduleOutcome | null> => {
    const existing = await prisma.batch.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey } } });
    if (!existing) return null;
    if (existing.requestHash !== hash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request. Generate a new key for a new batch.',
        { batchId: existing.id },
      );
    }
    // The first request may have committed but died before enqueueing; finish the job.
    await enqueuePending(context, existing.id);
    return { batch: summarize(existing), replayed: true };
  };

  const earlier = await replay();
  if (earlier) return earlier;

  if (input.isDemo && schedule.recipients.length > config.DEMO_MAX_RECIPIENTS) {
    throw new AppError(422, 'DEMO_LIMIT', `The demo account can schedule at most ${config.DEMO_MAX_RECIPIENTS} recipients per batch.`);
  }

  const sender = await prisma.senderAccount.findFirst({
    where: { id: schedule.senderAccountId, userId, isActive: true },
    select: { id: true, hourlyLimit: true, minDelayMs: true },
  });
  if (!sender) throw AppError.notFound('Active sender account');

  if (input.isDemo) {
    // The demo workspace is public and shared. Its sender's own defaults are the
    // ceiling, and pending mail is capped, so one visitor cannot flood the sandbox
    // gateway or fill the free database.
    if (schedule.hourlyLimit > sender.hourlyLimit || schedule.delayBetweenEmailsMs < sender.minDelayMs) {
      throw new AppError(
        422,
        'DEMO_LIMIT',
        `The demo account sends at most ${sender.hourlyLimit} emails per hour, at least ${sender.minDelayMs / 1_000} s apart.`,
      );
    }
    const pending = await prisma.email.count({ where: { userId, status: { in: [...CANCELLABLE, EmailStatus.SENDING] } } });
    if (pending + schedule.recipients.length > config.DEMO_MAX_OPEN_EMAILS) {
      throw new AppError(
        429,
        'DEMO_QUEUE_FULL',
        `The shared demo workspace already has ${pending} emails waiting. Cancel some, or try again once they have been sent.`,
      );
    }
  }

  const batchId = randomUUID();
  let batch: Batch;
  try {
    [batch] = await prisma.$transaction([
      prisma.batch.create({
        data: {
          id: batchId,
          userId,
          senderAccountId: sender.id,
          idempotencyKey,
          requestHash: hash,
          subject: schedule.subject,
          textBody: schedule.textBody,
          htmlBody: schedule.htmlBody,
          startAt: schedule.startAt,
          delayBetweenEmailsMs: schedule.delayBetweenEmailsMs,
          hourlyLimit: schedule.hourlyLimit,
          recipientCount: schedule.recipients.length,
        },
      }),
      prisma.email.createMany({
        data: schedule.recipients.map((toEmail, index) => ({
          id: randomUUID(),
          userId,
          senderAccountId: sender.id,
          batchId,
          toEmail,
          scheduledAt: plannedSendTime(schedule.startAt, schedule.delayBetweenEmailsMs, index),
        })),
      }),
    ]);
  } catch (error) {
    // A concurrent request with the same key won the insert race.
    if (isUniqueViolation(error)) {
      const raced = await replay();
      if (raced) return raced;
    }
    throw error;
  }

  await enqueuePending(context, batch.id);
  return { batch: summarize(batch), replayed: false };
}

/**
 * Publishes SCHEDULED rows of a batch to BullMQ. If Redis is down the batch is
 * still accepted: the rows are durable and the reconciler will enqueue them.
 */
export async function enqueuePending(context: AppContext, batchId: string): Promise<boolean> {
  const { prisma, queue, logger } = context;
  try {
    for (;;) {
      const pending = await prisma.email.findMany({
        where: { batchId, status: EmailStatus.SCHEDULED },
        select: { id: true, scheduledAt: true },
        orderBy: { id: 'asc' },
        take: ENQUEUE_CHUNK,
      });
      if (pending.length === 0) return true;
      const now = Date.now();
      await queue.addBulk(pending.map((email) => emailJob(email.id, email.scheduledAt, now)));
      await prisma.email.updateMany({
        where: { id: { in: pending.map((email) => email.id) }, status: EmailStatus.SCHEDULED },
        data: { status: EmailStatus.QUEUED },
      });
      if (pending.length < ENQUEUE_CHUNK) return true;
    }
  } catch (error) {
    logger.error({ batchId, ...errorFields(error) }, 'enqueue failed; the reconciler will retry');
    return false;
  }
}

export async function cancelEmail(context: AppContext, userId: string, emailId: string): Promise<{ status: EmailStatus }> {
  const { prisma } = context;
  const cancelled = await prisma.email.updateManyAndReturn({
    where: { id: emailId, userId, status: { in: CANCELLABLE } },
    data: { status: EmailStatus.CANCELLED, completedAt: new Date(), nextAttemptAt: null },
    select: { id: true, senderAccountId: true },
  });
  if (cancelled.length === 0) {
    const email = await prisma.email.findFirst({ where: { id: emailId, userId }, select: { status: true } });
    if (!email) throw AppError.notFound('Email');
    if (email.status === EmailStatus.CANCELLED) return { status: email.status };
    throw AppError.conflict(`An email that is ${email.status.toLowerCase()} cannot be cancelled`, { status: email.status });
  }
  await dropJobs(context, cancelled);
  return { status: EmailStatus.CANCELLED };
}

export async function cancelBatch(context: AppContext, userId: string, batchId: string): Promise<{ cancelled: number }> {
  const { prisma } = context;
  const batch = await prisma.batch.findFirst({ where: { id: batchId, userId }, select: { id: true } });
  if (!batch) throw AppError.notFound('Batch');
  const cancelled = await prisma.email.updateManyAndReturn({
    where: { batchId, userId, status: { in: CANCELLABLE } },
    data: { status: EmailStatus.CANCELLED, completedAt: new Date(), nextAttemptAt: null },
    select: { id: true, senderAccountId: true },
  });
  await dropJobs(context, cancelled);
  return { cancelled: cancelled.length };
}

/**
 * Best effort: the CANCELLED row is already the source of truth. A job that is
 * running right now cannot be removed, but its claim UPDATE will not match a
 * CANCELLED row, so it completes without sending.
 */
async function dropJobs(context: AppContext, emails: Array<{ id: string; senderAccountId: string }>): Promise<void> {
  const { queue, allocator, logger } = context;
  for (let index = 0; index < emails.length; index += 100) {
    await Promise.all(
      emails.slice(index, index + 100).map(async (email) => {
        try {
          await queue.remove(email.id);
          await allocator.release(email.senderAccountId, email.id);
        } catch (error) {
          logger.debug({ emailId: email.id, ...errorFields(error) }, 'could not remove job for cancelled email');
        }
      }),
    );
  }
}
