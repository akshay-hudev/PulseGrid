import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';

export const EMAIL_JOB_NAME = 'send-email';

export interface EmailJobData {
  emailId: string;
}

export function createEmailQueue(name: string, connection: Redis, attempts: number): Queue<EmailJobData> {
  return new Queue<EmailJobData>(name, {
    connection,
    defaultJobOptions: {
      attempts,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 86_400, count: 10_000 },
      removeOnFail: { age: 604_800, count: 25_000 },
    },
  });
}

/**
 * The BullMQ job id is the email id, so enqueueing the same row twice (API retry,
 * reconciler sweep, two reconcilers racing) is a no-op in BullMQ.
 */
export function emailJob(emailId: string, runAt: Date, now = Date.now()): {
  name: string;
  data: EmailJobData;
  opts: JobsOptions;
} {
  return {
    name: EMAIL_JOB_NAME,
    data: { emailId },
    opts: { jobId: emailId, delay: Math.max(0, runAt.getTime() - now) },
  };
}
