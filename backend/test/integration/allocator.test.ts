import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { SendSlotAllocator, type Allocation } from '../../src/rate-limit/send-slot-allocator';
import { sleep } from './helpers';

const redis = new Redis(inject('redisUrl'), { maxRetriesPerRequest: null });

afterAll(async () => {
  await redis.quit();
});

beforeEach(async () => {
  await redis.flushdb();
});

/** Redis server time in ms: the allocator's clock, which may differ from this host's. */
async function redisNow(): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
}

/**
 * Sleeps until Redis time reaches `at`. Docker Desktop's VM clock can drift from
 * the host clock, so sleeping by Date.now() alone would wake callers early.
 */
async function sleepUntil(at: number): Promise<void> {
  for (;;) {
    const now = await redisNow();
    if (now >= at) return;
    await sleep(Math.min(at - now, 1_000));
  }
}

/** Highest number of grants inside any half-open window (t - window, t]. */
function maxInAnyWindow(grants: number[], windowMs: number): number {
  const sorted = [...grants].sort((a, b) => a - b);
  let best = 0;
  let start = 0;
  for (let end = 0; end < sorted.length; end += 1) {
    while ((sorted[start] as number) <= (sorted[end] as number) - windowMs) start += 1;
    best = Math.max(best, end - start + 1);
  }
  return best;
}

function minGap(grants: number[]): number {
  const sorted = [...grants].sort((a, b) => a - b);
  let gap = Number.POSITIVE_INFINITY;
  for (let index = 1; index < sorted.length; index += 1) {
    gap = Math.min(gap, (sorted[index] as number) - (sorted[index - 1] as number));
  }
  return gap;
}

/**
 * Drives `jobs` jobs through the allocator the way BullMQ would: `concurrency`
 * callers, each denied job sleeps until its retryAt and asks again.
 */
async function drain(
  allocator: SendSlotAllocator,
  options: { senderId: string; jobs: number; concurrency: number; limit: number; minGapMs: number },
): Promise<{ grants: number[]; denials: number }> {
  const pending = Array.from({ length: options.jobs }, () => randomUUID());
  const grants: number[] = [];
  let denials = 0;

  async function runJob(jobId: string): Promise<void> {
    for (;;) {
      const result: Allocation = await allocator.acquire({
        senderId: options.senderId,
        jobId,
        limit: options.limit,
        minGapMs: options.minGapMs,
      });
      if (result.granted) {
        grants.push(result.at.getTime());
        return;
      }
      denials += 1;
      await sleepUntil(result.retryAt.getTime());
    }
  }

  await Promise.all(
    Array.from({ length: options.concurrency }, async () => {
      for (let jobId = pending.shift(); jobId; jobId = pending.shift()) await runJob(jobId);
    }),
  );
  return { grants, denials };
}

describe('SendSlotAllocator', () => {
  it('grants up to the limit, then denies until the oldest grant leaves the rolling window', async () => {
    const allocator = new SendSlotAllocator(redis, 1_000);
    const senderId = randomUUID();
    const request = (jobId: string) => allocator.acquire({ senderId, jobId, limit: 3, minGapMs: 0 });

    const first = await request('a');
    expect(first.granted).toBe(true);
    expect((await request('b')).granted).toBe(true);
    expect((await request('c')).granted).toBe(true);

    const denied = await request('d');
    expect(denied.granted).toBe(false);
    if (denied.granted || !first.granted) throw new Error('unreachable');
    expect(denied.reason).toBe('WINDOW_LIMIT');
    // Rolling window: the slot frees exactly one window after the oldest grant,
    // not at the next wall-clock boundary.
    expect(denied.retryAt.getTime()).toBe(first.at.getTime() + 1_000);

    await sleepUntil(denied.retryAt.getTime());
    expect((await request('d')).granted).toBe(true);
  });

  it('enforces the minimum gap between consecutive grants', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    const first = await allocator.acquire({ senderId, jobId: 'a', limit: 100, minGapMs: 200 });
    const second = await allocator.acquire({ senderId, jobId: 'b', limit: 100, minGapMs: 200 });
    expect(first.granted).toBe(true);
    expect(second.granted).toBe(false);
    if (!first.granted || second.granted) throw new Error('unreachable');
    expect(second.reason).toBe('MIN_GAP');
    expect(second.retryAt.getTime()).toBe(first.at.getTime() + 200);
    // The wait is measured on the Redis clock, independent of this host's clock.
    expect(second.retryInMs).toBeGreaterThan(0);
    expect(second.retryInMs).toBeLessThanOrEqual(200);
  });

  it('never grants more than the limit to 200 simultaneous callers', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 200 }, () => allocator.acquire({ senderId, jobId: randomUUID(), limit: 25, minGapMs: 0 })),
    );
    expect(results.filter((result) => result.granted)).toHaveLength(25);
    expect(await redis.zcard(allocator.keys(senderId).grants)).toBe(25);
  });

  it('staggers denied callers onto distinct future slots instead of one shared retry time', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => allocator.acquire({ senderId, jobId: randomUUID(), limit: 1_000, minGapMs: 100 })),
    );
    const retryTimes = results.flatMap((result) => (result.granted ? [] : [result.retryAt.getTime()]));
    expect(results.filter((result) => result.granted)).toHaveLength(1);
    expect(new Set(retryTimes).size).toBe(49);
    expect(minGap(retryTimes)).toBeGreaterThanOrEqual(100);
  });

  it('keeps a reservation stable when its owner asks again early', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    await allocator.acquire({ senderId, jobId: 'first', limit: 10, minGapMs: 500 });
    const reserved = await allocator.acquire({ senderId, jobId: 'second', limit: 10, minGapMs: 500 });
    const again = await allocator.acquire({ senderId, jobId: 'second', limit: 10, minGapMs: 500 });
    if (reserved.granted || again.granted) throw new Error('expected denials');
    expect(again.reason).toBe('RESERVED');
    expect(again.retryAt.getTime()).toBe(reserved.retryAt.getTime());
  });

  it(
    'property: concurrent workers over several windows never exceed the cap or violate the gap',
    async () => {
      const windowMs = 1_000;
      const allocator = new SendSlotAllocator(redis, windowMs);
      const scenarios = [
        { jobs: 60, concurrency: 20, limit: 10, minGapMs: 25 }, // window binds
        { jobs: 45, concurrency: 45, limit: 15, minGapMs: 0 }, // window binds, no gap
        { jobs: 30, concurrency: 8, limit: 30, minGapMs: 40 }, // gap binds
      ];
      for (const scenario of scenarios) {
        const senderId = randomUUID();
        const { grants, denials } = await drain(allocator, { senderId, ...scenario });
        expect(grants).toHaveLength(scenario.jobs);
        expect(maxInAnyWindow(grants, windowMs)).toBeLessThanOrEqual(scenario.limit);
        expect(minGap(grants)).toBeGreaterThanOrEqual(scenario.minGapMs);
        // Liveness, not exactness: each job is denied a small, bounded number of
        // times. Extra denials beyond the first come from timer jitter (a woken
        // job that is a few ms late collides with the next slot), not from a
        // shared retry time.
        expect(denials / scenario.jobs).toBeLessThan(4);
      }
    },
    60_000,
  );

  it('counts a grant whose caller crashed before sending (conservative: the slot is not refunded)', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    await allocator.acquire({ senderId, jobId: 'crashed', limit: 1, minGapMs: 0 });
    const next = await allocator.acquire({ senderId, jobId: 'next', limit: 1, minGapMs: 0 });
    expect(next.granted).toBe(false);
  });

  it('rejects invalid arguments before writing anything', async () => {
    const allocator = new SendSlotAllocator(redis, 1_000);
    const senderId = randomUUID();
    await expect(allocator.acquire({ senderId, jobId: 'x', limit: 0, minGapMs: 0 })).rejects.toThrow(/limit/);
    await expect(allocator.acquire({ senderId, jobId: 'x', limit: 1, minGapMs: 5_000 })).rejects.toThrow(/minGapMs/);
    // The Lua script validates too, for callers that bypass the TypeScript wrapper.
    const keys = allocator.keys(senderId);
    await expect(redis.call('EVALSHA', await scriptSha(), 2, keys.grants, keys.slots, '-1', '0', '1000', 'x', 'y')).rejects.toThrow(
      /limit must be a positive integer/,
    );
    expect(await redis.exists(keys.grants, keys.slots)).toBe(0);
  });

  it('does not let an abandoned reservation block the sender', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const senderId = randomUUID();
    await allocator.acquire({ senderId, jobId: 'granted', limit: 10, minGapMs: 100 });
    const abandoned = await allocator.acquire({ senderId, jobId: 'abandoned', limit: 10, minGapMs: 100 });
    if (abandoned.granted) throw new Error('expected a reservation');
    await sleepUntil(abandoned.retryAt.getTime() + 100);
    // The owner of the reservation never came back; a newcomer is not stuck behind it.
    expect((await allocator.acquire({ senderId, jobId: 'newcomer', limit: 10, minGapMs: 100 })).granted).toBe(true);
  });

  it('releases a reservation and keeps senders independent', async () => {
    const allocator = new SendSlotAllocator(redis, 60_000);
    const [senderA, senderB] = [randomUUID(), randomUUID()];
    await allocator.acquire({ senderId: senderA, jobId: 'a1', limit: 1, minGapMs: 0 });
    const queued = await allocator.acquire({ senderId: senderA, jobId: 'a2', limit: 1, minGapMs: 0 });
    expect(queued.granted).toBe(false);
    expect((await allocator.acquire({ senderId: senderB, jobId: 'b1', limit: 1, minGapMs: 0 })).granted).toBe(true);

    await allocator.release(senderA, 'a2');
    expect(await redis.zscore(allocator.keys(senderA).slots, 'r:a2')).toBeNull();
  });
});

async function scriptSha(): Promise<string> {
  // Loading through defineCommand happens lazily; force it by running one valid call.
  const allocator = new SendSlotAllocator(redis, 1_000);
  await allocator.acquire({ senderId: randomUUID(), jobId: 'warmup', limit: 1, minGapMs: 0 });
  await redis.flushdb();
  const { createHash } = await import('node:crypto');
  const lua = (redis as unknown as { scriptsSet: Record<string, { lua: string }> }).scriptsSet.pulsegridAcquireSlot?.lua ?? '';
  return createHash('sha1').update(lua).digest('hex');
}
