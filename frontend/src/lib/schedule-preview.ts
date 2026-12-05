export const HOUR_MS = 3_600_000;

export interface SchedulePreview {
  firstSendAt: Date;
  /** When the last email is planned, from start time and delay alone. */
  lastPlannedAt: Date;
  /**
   * Earliest the batch can finish once the hourly cap is applied. The cap is a
   * rolling window, so after every `hourlyLimit` sends the next one waits until
   * the first send of that group is an hour old. Other batches from the same
   * sender share the cap and can only push this later.
   */
  earliestFinishAt: Date;
  capDelaysBatch: boolean;
}

export function previewSchedule(input: {
  startAt: Date;
  recipientCount: number;
  delayBetweenEmailsMs: number;
  hourlyLimit: number;
}): SchedulePreview | null {
  const { startAt, recipientCount, delayBetweenEmailsMs, hourlyLimit } = input;
  if (recipientCount < 1 || hourlyLimit < 1 || Number.isNaN(startAt.getTime())) return null;

  const lastIndex = recipientCount - 1;
  const lastPlannedAt = new Date(startAt.getTime() + lastIndex * delayBetweenEmailsMs);

  // Send k (0-based) cannot happen before send k - hourlyLimit plus one hour.
  // With an even delay, send k is planned at start + k * delay, so walking the
  // recurrence once gives the earliest finish.
  let previous = startAt.getTime();
  const times: number[] = [previous];
  for (let index = 1; index < recipientCount; index += 1) {
    let at = Math.max(startAt.getTime() + index * delayBetweenEmailsMs, previous + delayBetweenEmailsMs);
    const windowAnchor = times[index - hourlyLimit];
    if (windowAnchor !== undefined) at = Math.max(at, windowAnchor + HOUR_MS);
    times.push(at);
    previous = at;
  }
  const earliestFinishAt = new Date(previous);
  return {
    firstSendAt: startAt,
    lastPlannedAt,
    earliestFinishAt,
    capDelaysBatch: earliestFinishAt.getTime() > lastPlannedAt.getTime(),
  };
}

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1_000))} s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
