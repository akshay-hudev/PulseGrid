import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

/**
 * Per-sender send-slot allocator.
 *
 * Two sorted sets per sender, both keyed with the same {hash tag} so the script
 * stays valid on Redis Cluster:
 *
 *   grants  score = Redis TIME (ms) of every grant still inside the rolling window.
 *           This is the only structure the limits are enforced against, so a grant
 *           is issued only if, at that instant, fewer than `limit` grants exist in
 *           (now - window, now] and the previous grant is at least `minGapMs` old.
 *
 *   slots   grants + reservations ("r:<jobId>"). When a caller is denied it is
 *           given the next free slot at the tail of this schedule, so N denied
 *           jobs wake up at N distinct times instead of all at once. Reservations
 *           only shape retry timing; they can never cause an over-grant.
 *
 * The whole decision runs in one EVAL using Redis server time, so concurrent
 * workers on different machines (with different clocks) cannot interleave.
 * Arguments are validated before the first write: Redis does not roll back a
 * script that errors halfway through.
 */
const ACQUIRE_LUA = `
local grantsKey = KEYS[1]
local slotsKey = KEYS[2]
local limit = tonumber(ARGV[1])
local minGap = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
local jobId = ARGV[4]
local grantId = ARGV[5]

if not limit or limit < 1 or limit % 1 ~= 0 then
  return redis.error_reply('ERR limit must be a positive integer')
end
if not minGap or minGap < 0 or minGap % 1 ~= 0 then
  return redis.error_reply('ERR minGapMs must be a non-negative integer')
end
if not window or window < 1 or window % 1 ~= 0 then
  return redis.error_reply('ERR windowMs must be a positive integer')
end
if minGap > window then
  return redis.error_reply('ERR minGapMs must not exceed windowMs')
end
if not jobId or jobId == '' or not grantId or grantId == '' then
  return redis.error_reply('ERR jobId and grantId are required')
end

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

-- Entries at or before now - window cannot fall inside any window that ends at
-- or after now, so they are dropped. The window is half-open: (now - window, now].
redis.call('ZREMRANGEBYSCORE', grantsKey, '-inf', now - window)
redis.call('ZREMRANGEBYSCORE', slotsKey, '-inf', now - window)

local function scoreAt(key, index)
  local entry = redis.call('ZRANGE', key, index, index, 'WITHSCORES')
  if entry[2] then return tonumber(entry[2]) end
  return nil
end

local function touch()
  local lastSlot = scoreAt(slotsKey, -1)
  local expireAt = now + window
  if lastSlot and lastSlot + window > expireAt then expireAt = lastSlot + window end
  redis.call('PEXPIREAT', grantsKey, expireAt + 60000)
  redis.call('PEXPIREAT', slotsKey, expireAt + 60000)
end

local grantCount = redis.call('ZCARD', grantsKey)

local function grant()
  local member = 'g:' .. grantId
  redis.call('ZADD', grantsKey, now, member)
  redis.call('ZADD', slotsKey, now, member)
  touch()
  return { 1, now, 'GRANTED', grantCount + 1, now }
end

local reservationMember = 'r:' .. jobId
local reservedAt = tonumber(redis.call('ZSCORE', slotsKey, reservationMember))

-- Woke up before its reserved slot (clock skew between client and Redis): keep it.
if reservedAt and reservedAt > now then
  return { 0, reservedAt, 'RESERVED', grantCount, now }
end

-- Earliest instant a grant is allowed, looking only at real grants.
local feasibleAt = now
local reason = 'GRANTED'
if grantCount >= limit then
  local freesAt = scoreAt(grantsKey, grantCount - limit) + window
  if freesAt > feasibleAt then
    feasibleAt = freesAt
    reason = 'WINDOW_LIMIT'
  end
end
local lastGrant = scoreAt(grantsKey, -1)
if lastGrant and lastGrant + minGap > feasibleAt then
  feasibleAt = lastGrant + minGap
  reason = 'MIN_GAP'
end

if reservedAt then
  -- The caller's reserved slot has arrived. It keeps priority over newcomers:
  -- if another grant landed in the meantime it waits only for the next feasible
  -- instant, not for the tail of the queue.
  redis.call('ZREM', slotsKey, reservationMember)
  if feasibleAt <= now then
    return grant()
  end
  redis.call('ZADD', slotsKey, feasibleAt, reservationMember)
  touch()
  return { 0, feasibleAt, reason, grantCount, now }
end

-- A newcomer takes the next slot at the tail of the schedule (grants plus
-- outstanding reservations), so it cannot jump ahead of jobs already waiting.
local tail = feasibleAt
local slotCount = redis.call('ZCARD', slotsKey)
local lastSlot = scoreAt(slotsKey, -1)
if lastSlot and lastSlot + minGap > tail then
  tail = lastSlot + minGap
  reason = 'QUEUED'
end
if slotCount >= limit then
  local windowSlot = scoreAt(slotsKey, slotCount - limit) + window
  if windowSlot > tail then
    tail = windowSlot
    reason = 'QUEUED'
  end
end

if tail <= now then
  return grant()
end

redis.call('ZADD', slotsKey, tail, reservationMember)
touch()
return { 0, tail, reason, grantCount, now }
`;

export type DenialReason = 'WINDOW_LIMIT' | 'MIN_GAP' | 'QUEUED' | 'RESERVED';

export type Allocation =
  | { granted: true; at: Date; grantsInWindow: number }
  | {
      granted: false;
      retryAt: Date;
      /**
       * How long to wait, measured on the Redis clock. Callers should schedule
       * their retry as `Date.now() + retryInMs` rather than at `retryAt`, so a
       * worker whose clock runs ahead of Redis does not wake early and spin.
       */
      retryInMs: number;
      reason: DenialReason;
      grantsInWindow: number;
    };

export interface AcquireRequest {
  senderId: string;
  /** Stable id of the unit of work (the email id). Owns at most one reservation. */
  jobId: string;
  /** Maximum grants in any rolling window. */
  limit: number;
  /** Minimum time between two consecutive grants for the sender. */
  minGapMs: number;
}

const DENIAL_REASONS: ReadonlySet<string> = new Set(['WINDOW_LIMIT', 'MIN_GAP', 'QUEUED', 'RESERVED']);

function toSafeInteger(value: unknown, label: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Allocator returned an invalid ${label}: ${String(value)}`);
  }
  return parsed;
}

type AcquireCommand = (
  grantsKey: string,
  slotsKey: string,
  limit: number,
  minGapMs: number,
  windowMs: number,
  jobId: string,
  grantId: string,
) => Promise<unknown>;

export class SendSlotAllocator {
  private readonly acquireCommand: AcquireCommand;

  public constructor(
    private readonly redis: Redis,
    public readonly windowMs = 3_600_000,
    private readonly keyPrefix = 'pulsegrid:rl',
  ) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new Error('windowMs must be a positive integer');
    }
    // defineCommand loads the script once and calls it with EVALSHA afterwards.
    if (!('pulsegridAcquireSlot' in redis)) {
      redis.defineCommand('pulsegridAcquireSlot', { numberOfKeys: 2, lua: ACQUIRE_LUA });
    }
    this.acquireCommand = (
      redis as unknown as { pulsegridAcquireSlot: AcquireCommand }
    ).pulsegridAcquireSlot.bind(redis);
  }

  public keys(senderId: string): { grants: string; slots: string } {
    const tag = `{${senderId}}`;
    return { grants: `${this.keyPrefix}:${tag}:grants`, slots: `${this.keyPrefix}:${tag}:slots` };
  }

  public async acquire(request: AcquireRequest): Promise<Allocation> {
    if (!request.senderId) throw new Error('senderId is required');
    if (!request.jobId) throw new Error('jobId is required');
    if (!Number.isSafeInteger(request.limit) || request.limit < 1) {
      throw new Error('limit must be a positive integer');
    }
    if (!Number.isSafeInteger(request.minGapMs) || request.minGapMs < 0 || request.minGapMs > this.windowMs) {
      throw new Error('minGapMs must be an integer between 0 and windowMs');
    }

    const { grants, slots } = this.keys(request.senderId);
    const raw = await this.acquireCommand(
      grants,
      slots,
      request.limit,
      request.minGapMs,
      this.windowMs,
      request.jobId,
      randomUUID(),
    );
    if (!Array.isArray(raw) || raw.length !== 5) {
      throw new Error('Allocator returned a malformed response');
    }

    const granted = toSafeInteger(raw[0], 'grant flag') === 1;
    const at = toSafeInteger(raw[1], 'timestamp');
    const reason = String(raw[2]);
    const grantsInWindow = toSafeInteger(raw[3], 'grant count');
    const serverNow = toSafeInteger(raw[4], 'server time');

    if (granted) return { granted: true, at: new Date(at), grantsInWindow };
    if (!DENIAL_REASONS.has(reason)) throw new Error(`Allocator returned an unknown reason: ${reason}`);
    return {
      granted: false,
      retryAt: new Date(at),
      retryInMs: Math.max(0, at - serverNow),
      reason: reason as DenialReason,
      grantsInWindow,
    };
  }

  /** Drops a job's reservation (for example when the email is cancelled). */
  public async release(senderId: string, jobId: string): Promise<void> {
    await this.redis.zrem(this.keys(senderId).slots, `r:${jobId}`);
  }
}
