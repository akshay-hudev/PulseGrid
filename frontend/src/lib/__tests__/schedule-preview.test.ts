import { describe, expect, it } from 'vitest';
import { formatDuration, HOUR_MS, previewSchedule } from '../schedule-preview';

const start = new Date('2026-12-04T10:00:00.000Z');

describe('previewSchedule', () => {
  it('uses start time and delay when the hourly cap does not bind', () => {
    const preview = previewSchedule({ startAt: start, recipientCount: 10, delayBetweenEmailsMs: 2_000, hourlyLimit: 100 });
    expect(preview?.lastPlannedAt.getTime()).toBe(start.getTime() + 18_000);
    expect(preview?.earliestFinishAt.getTime()).toBe(start.getTime() + 18_000);
    expect(preview?.capDelaysBatch).toBe(false);
  });

  it('pushes sends past the rolling hour when the cap binds', () => {
    // 5 per hour, 1 s apart: sends 0-4 at 0-4 s, send 5 waits for send 0 to be an hour old.
    const preview = previewSchedule({ startAt: start, recipientCount: 6, delayBetweenEmailsMs: 1_000, hourlyLimit: 5 });
    expect(preview?.earliestFinishAt.getTime()).toBe(start.getTime() + HOUR_MS);
    expect(preview?.capDelaysBatch).toBe(true);
  });

  it('returns null for an empty list', () => {
    expect(previewSchedule({ startAt: start, recipientCount: 0, delayBetweenEmailsMs: 0, hourlyLimit: 1 })).toBeNull();
  });
});

describe('formatDuration', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatDuration(30_000)).toBe('30 s');
    expect(formatDuration(5 * 60_000)).toBe('5 min');
    expect(formatDuration(150 * 60_000)).toBe('2 h 30 min');
  });
});
