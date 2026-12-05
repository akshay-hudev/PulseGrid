import { createHash } from 'node:crypto';
import { z } from 'zod';

export const MAX_RECIPIENTS = 5_000;
export const MAX_DELAY_MS = 3_600_000;
export const MAX_HOURLY_LIMIT = 10_000;

/** Accepted Idempotency-Key header values: opaque, URL-safe, 8..128 characters. */
export const idempotencyKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_\-:.]{8,128}$/, 'must be 8-128 characters of [A-Za-z0-9_-:.]');

export const scheduleRequestSchema = z
  .object({
    senderAccountId: z.uuid(),
    recipients: z.array(z.string().trim().max(320)).min(1).max(MAX_RECIPIENTS),
    subject: z.string().trim().min(1).max(998),
    body: z.string().min(1).max(50_000),
    htmlBody: z.string().min(1).max(200_000).optional(),
    startTime: z.iso.datetime({ offset: true }),
    delayBetweenEmailsMs: z.number().int().min(0).max(MAX_DELAY_MS),
    hourlyLimit: z.number().int().min(1).max(MAX_HOURLY_LIMIT),
  })
  .strict();

export type ScheduleRequest = z.infer<typeof scheduleRequestSchema>;

const emailSchema = z.email();

export interface NormalizedSchedule {
  senderAccountId: string;
  recipients: string[];
  subject: string;
  textBody: string;
  htmlBody: string | null;
  startAt: Date;
  delayBetweenEmailsMs: number;
  hourlyLimit: number;
}

export interface RecipientIssue {
  index: number;
  value: string;
}

/**
 * Lower-cases and de-duplicates recipients while keeping first-seen order (order
 * decides send times). Invalid addresses are reported back instead of silently dropped.
 */
export function normalizeRecipients(raw: string[]): { recipients: string[]; invalid: RecipientIssue[] } {
  const seen = new Set<string>();
  const recipients: string[] = [];
  const invalid: RecipientIssue[] = [];
  raw.forEach((value, index) => {
    const candidate = value.trim().toLowerCase();
    if (!emailSchema.safeParse(candidate).success) {
      invalid.push({ index, value: value.slice(0, 320) });
      return;
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      recipients.push(candidate);
    }
  });
  return { recipients, invalid };
}

export function normalizeSchedule(request: ScheduleRequest, recipients: string[]): NormalizedSchedule {
  return {
    senderAccountId: request.senderAccountId,
    recipients,
    subject: request.subject,
    textBody: request.body,
    htmlBody: request.htmlBody ?? null,
    startAt: new Date(request.startTime),
    delayBetweenEmailsMs: request.delayBetweenEmailsMs,
    hourlyLimit: request.hourlyLimit,
  };
}

/**
 * Fingerprint of everything that affects what gets sent. Two requests with the same
 * idempotency key must produce the same hash, otherwise the key was reused for a
 * different batch and the API answers 409.
 */
export function requestHash(schedule: NormalizedSchedule): string {
  const canonical = JSON.stringify([
    schedule.senderAccountId,
    schedule.recipients,
    schedule.subject,
    schedule.textBody,
    schedule.htmlBody,
    schedule.startAt.toISOString(),
    schedule.delayBetweenEmailsMs,
    schedule.hourlyLimit,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** Planned send time of the recipient at `index`. The rate limiter may push it later. */
export function plannedSendTime(startAt: Date, delayBetweenEmailsMs: number, index: number): Date {
  return new Date(startAt.getTime() + index * delayBetweenEmailsMs);
}
