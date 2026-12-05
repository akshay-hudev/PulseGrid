import { randomUUID } from 'node:crypto';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import type { Config } from '../config/env';
import { PermanentDeliveryError, messageIdFor, type DeliveryResult, type DeliveryTransport } from '../delivery/transport';
import { EmailStatus, type PrismaClient } from '../generated/prisma/client';
import { errorMessage } from '../lib/errors';
import { errorFields, type Logger } from '../lib/logger';
import type { EmailJobData } from '../queue/email-queue';
import type { SendSlotAllocator } from '../rate-limit/send-slot-allocator';

export interface ProcessorDeps {
  prisma: PrismaClient;
  allocator: SendSlotAllocator;
  transport: DeliveryTransport;
  logger: Logger;
  config: Pick<Config, 'SENDING_LEASE_MS' | 'DELIVERY_MODE'>;
  /** Observability hooks; the load test counts allocator decisions with these. */
  metrics?: { granted(): void; denied(reason: string): void };
}

export type ProcessOutcome =
  | { result: 'sent'; providerMessageId: string }
  | { result: 'skipped'; reason: string };

/** Rows in these states may be claimed for sending. */
const CLAIMABLE: EmailStatus[] = [EmailStatus.SCHEDULED, EmailStatus.QUEUED, EmailStatus.RETRYING];
/** Pauses between retries of the SENT write after the provider accepted a message. */
const SENT_WRITE_RETRY_DELAYS_MS = [250, 1_000, 3_000];
const TERMINAL: ReadonlySet<EmailStatus> = new Set([EmailStatus.SENT, EmailStatus.FAILED, EmailStatus.CANCELLED]);

function backoffMs(previousFailures: number): number {
  // Mirrors the queue's exponential backoff (5 s base) so nextAttemptAt is accurate.
  return 5_000 * 2 ** previousFailures;
}

export function createEmailProcessor(deps: ProcessorDeps) {
  const { prisma, allocator, transport, logger, config } = deps;

  async function postpone(job: Job<EmailJobData>, token: string | undefined, runAt: Date): Promise<never> {
    await job.moveToDelayed(runAt.getTime(), token);
    // DelayedError tells BullMQ the job was re-scheduled by hand: no attempt is consumed.
    throw new DelayedError();
  }

  return async function processEmail(job: Job<EmailJobData>, token?: string): Promise<ProcessOutcome> {
    const { emailId } = job.data;
    const email = await prisma.email.findUnique({
      where: { id: emailId },
      include: {
        batch: { select: { subject: true, textBody: true, htmlBody: true, hourlyLimit: true, delayBetweenEmailsMs: true } },
        senderAccount: { select: { email: true, displayName: true, isActive: true } },
        user: { select: { isDemo: true } },
      },
    });

    if (!email) return { result: 'skipped', reason: 'email row no longer exists' };
    if (TERMINAL.has(email.status)) return { result: 'skipped', reason: `already ${email.status}` };

    const now = Date.now();
    let staleClaimToken: string | null = null;

    if (email.status === EmailStatus.SENDING) {
      const leaseExpiresAt = (email.claimedAt?.getTime() ?? 0) + config.SENDING_LEASE_MS;
      if (leaseExpiresAt > now) {
        // Another attempt holds a live lease (duplicate job or a stalled worker
        // that may still be sending). Check again once the lease has expired.
        return postpone(job, token, new Date(leaseExpiresAt + 1_000));
      }
      // The previous attempt died between claiming and recording the outcome. The
      // provider may or may not have accepted the message, so this is a resend:
      // at-least-once delivery, with the same Message-ID so duplicates can be dropped.
      staleClaimToken = email.claimToken;
      logger.warn({ emailId, claimedAt: email.claimedAt }, 'resending email whose SENDING lease expired');
    }

    if (email.scheduledAt.getTime() > now + 1_000) {
      return postpone(job, token, email.scheduledAt);
    }

    if (!email.senderAccount.isActive) {
      await markFailed(emailId, staleClaimToken, 'Sender account is inactive');
      throw new UnrecoverableError('Sender account is inactive');
    }
    if (email.user.isDemo && (!transport.sandbox || config.DELIVERY_MODE !== 'sandbox')) {
      await markFailed(emailId, staleClaimToken, 'Demo emails can only be delivered to the sandbox');
      throw new UnrecoverableError('Demo emails can only be delivered to the sandbox');
    }

    const allocation = await allocator.acquire({
      senderId: email.senderAccountId,
      jobId: email.id,
      limit: email.batch.hourlyLimit,
      minGapMs: email.batch.delayBetweenEmailsMs,
    });
    if (!allocation.granted) {
      deps.metrics?.denied(allocation.reason);
      // One write per deferral so the dashboard can show when the email will go out.
      await prisma.email.updateMany({
        where: { id: emailId, status: { in: CLAIMABLE } },
        data: { nextAttemptAt: allocation.retryAt },
      });
      // Wait the allocator's delay on this host's clock (not until retryAt, which is
      // Redis time), and never less than 20 ms, so clock skew cannot cause a spin.
      return postpone(job, token, new Date(Date.now() + Math.max(allocation.retryInMs, 20)));
    }
    deps.metrics?.granted();

    // Claim the row. The status predicate is the compare-and-set that makes cancel
    // and send mutually exclusive: whichever UPDATE commits first wins.
    const claimToken = randomUUID();
    const claimed = await prisma.email.updateMany({
      where: staleClaimToken
        ? { id: emailId, status: EmailStatus.SENDING, claimToken: staleClaimToken }
        : { id: emailId, status: { in: CLAIMABLE } },
      data: {
        status: EmailStatus.SENDING,
        claimToken,
        claimedAt: allocation.at,
        attemptCount: { increment: 1 },
        lastAttemptAt: allocation.at,
        nextAttemptAt: null,
      },
    });
    if (claimed.count === 0) {
      // Cancelled (or claimed elsewhere) between the read and the claim. The slot
      // stays consumed: giving it back could let a later grant break the gap rule.
      return { result: 'skipped', reason: 'row changed before it could be claimed' };
    }

    let delivery: DeliveryResult;
    try {
      delivery = await transport.send({
        emailId,
        messageId: messageIdFor(emailId),
        from: { name: email.senderAccount.displayName ?? email.senderAccount.email, address: email.senderAccount.email },
        to: email.toEmail,
        subject: email.batch.subject,
        text: email.batch.textBody,
        ...(email.batch.htmlBody ? { html: email.batch.htmlBody } : {}),
        sandboxOnly: email.user.isDemo || config.DELIVERY_MODE === 'sandbox',
      });
    } catch (error) {
      const attempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= attempts;
      const permanent = error instanceof PermanentDeliveryError || error instanceof UnrecoverableError;

      if (permanent || isFinalAttempt) {
        await markFailed(emailId, claimToken, errorMessage(error));
        throw permanent ? new UnrecoverableError(errorMessage(error)) : error;
      }

      await prisma.email.updateMany({
        where: { id: emailId, claimToken },
        data: {
          status: EmailStatus.RETRYING,
          lastError: errorMessage(error),
          nextAttemptAt: new Date(Date.now() + backoffMs(job.attemptsMade)),
          claimToken: null,
          claimedAt: null,
        },
      });
      throw error;
    }

    // The provider has accepted the message. A database error from here on is not a
    // delivery failure, so it must not be recorded as RETRYING or FAILED: that would
    // resend the email, or show a delivered email as failed. Retry the write for a
    // few seconds; if the database stays down the row keeps its SENDING lease and the
    // at-least-once path applies.
    const sentAt = new Date();
    const recorded = await retryWrite(() =>
      prisma.email.updateMany({
        where: { id: emailId, claimToken },
        data: {
          status: EmailStatus.SENT,
          sentAt,
          completedAt: sentAt,
          providerMessageId: delivery.providerMessageId,
          previewUrl: delivery.previewUrl,
          lastError: null,
          claimToken: null,
          claimedAt: null,
        },
      }),
    ).catch((error: unknown) => {
      logger.error({ emailId, providerMessageId: delivery.providerMessageId, ...errorFields(error) }, 'delivered, but SENT could not be recorded');
      throw error;
    });
    if (recorded.count === 0) {
      logger.warn({ emailId }, 'lease was taken over before SENT was recorded; a duplicate send is possible');
    }
    return { result: 'sent', providerMessageId: delivery.providerMessageId };
  };

  async function retryWrite<T>(write: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        const pause = SENT_WRITE_RETRY_DELAYS_MS[attempt];
        if (pause === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  /** Awaited terminal write: the job is not reported failed until FAILED is durable. */
  async function markFailed(emailId: string, claimToken: string | null, reason: string): Promise<void> {
    const now = new Date();
    await prisma.email.updateMany({
      where: claimToken
        ? { id: emailId, claimToken }
        : { id: emailId, status: { in: [...CLAIMABLE, EmailStatus.SENDING] } },
      data: {
        status: EmailStatus.FAILED,
        lastError: reason.slice(0, 2_000),
        completedAt: now,
        nextAttemptAt: null,
        claimToken: null,
        claimedAt: null,
      },
    });
  }
}
