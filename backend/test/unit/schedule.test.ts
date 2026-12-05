import { describe, expect, it } from 'vitest';
import {
  idempotencyKeySchema,
  normalizeRecipients,
  normalizeSchedule,
  plannedSendTime,
  requestHash,
  scheduleRequestSchema,
  type ScheduleRequest,
} from '../../src/domain/schedule';

const base: ScheduleRequest = {
  senderAccountId: '0b0a7c1e-3c2e-4a4b-9d6e-1f2a3b4c5d6e',
  recipients: ['a@example.com'],
  subject: 'Hello',
  body: 'Body',
  startTime: '2026-12-04T10:00:00.000Z',
  delayBetweenEmailsMs: 2_000,
  hourlyLimit: 100,
};

describe('normalizeRecipients', () => {
  it('lower-cases, trims and de-duplicates while keeping first-seen order', () => {
    const { recipients, invalid } = normalizeRecipients([' B@Example.com', 'a@example.com', 'b@example.com ']);
    expect(recipients).toEqual(['b@example.com', 'a@example.com']);
    expect(invalid).toEqual([]);
  });

  it('reports invalid addresses with their index instead of dropping them silently', () => {
    const { recipients, invalid } = normalizeRecipients(['ok@example.com', 'not-an-email', '@x.com']);
    expect(recipients).toEqual(['ok@example.com']);
    expect(invalid.map((issue) => issue.index)).toEqual([1, 2]);
  });
});

describe('requestHash', () => {
  const hashOf = (overrides: Partial<ScheduleRequest>) => {
    const request = { ...base, ...overrides };
    return requestHash(normalizeSchedule(request, normalizeRecipients(request.recipients).recipients));
  };

  it('is stable for the same logical request', () => {
    expect(hashOf({})).toBe(hashOf({ recipients: ['A@example.com'] }));
    expect(hashOf({})).toBe(hashOf({ startTime: '2026-12-04T15:30:00.000+05:30' }));
  });

  it('changes when anything that affects delivery changes', () => {
    const original = hashOf({});
    for (const change of [
      { subject: 'Other' },
      { body: 'Other body' },
      { htmlBody: '<p>hi</p>' },
      { recipients: ['a@example.com', 'b@example.com'] },
      { delayBetweenEmailsMs: 3_000 },
      { hourlyLimit: 99 },
      { startTime: '2026-12-04T10:00:01.000Z' },
    ] satisfies Array<Partial<ScheduleRequest>>) {
      expect(hashOf(change)).not.toBe(original);
    }
  });

  it('is sensitive to recipient order, because order decides send times', () => {
    expect(hashOf({ recipients: ['a@example.com', 'b@example.com'] })).not.toBe(
      hashOf({ recipients: ['b@example.com', 'a@example.com'] }),
    );
  });
});

describe('schedule validation', () => {
  it('rejects unknown fields and out-of-range limits', () => {
    expect(scheduleRequestSchema.safeParse({ ...base, extra: true }).success).toBe(false);
    expect(scheduleRequestSchema.safeParse({ ...base, hourlyLimit: 0 }).success).toBe(false);
    expect(scheduleRequestSchema.safeParse({ ...base, delayBetweenEmailsMs: 3_600_001 }).success).toBe(false);
    expect(scheduleRequestSchema.safeParse({ ...base, startTime: 'tomorrow' }).success).toBe(false);
  });

  it('accepts only opaque URL-safe idempotency keys', () => {
    expect(idempotencyKeySchema.safeParse('7f1c2d9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f').success).toBe(true);
    expect(idempotencyKeySchema.safeParse('short').success).toBe(false);
    expect(idempotencyKeySchema.safeParse('has spaces in it').success).toBe(false);
  });

  it('spaces planned send times by the batch delay', () => {
    const start = new Date('2026-12-04T10:00:00.000Z');
    expect(plannedSendTime(start, 2_000, 3).toISOString()).toBe('2026-12-04T10:00:06.000Z');
  });
});
