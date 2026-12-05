import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/http/app';
import { EmailStatus } from '../../src/generated/prisma/client';
import { closeContext } from '../../src/runtime/context';
import { createUser, resetState, SECRET, testContext } from './helpers';

const context = testContext({ DEMO_MAX_RECIPIENTS: '3', DEMO_MAX_OPEN_EMAILS: '5' });
const app = createApp(context);

afterAll(async () => {
  await closeContext(context);
});

beforeEach(async () => {
  await resetState(context);
  vi.restoreAllMocks();
});

function schedulePayload(senderAccountId: string, overrides: Record<string, unknown> = {}) {
  return {
    senderAccountId,
    recipients: ['one@example.com', 'two@example.com', 'three@example.com'],
    subject: 'Quarterly update',
    body: 'Hello there',
    startTime: new Date(Date.now() + 60_000).toISOString(),
    delayBetweenEmailsMs: 2_000,
    hourlyLimit: 100,
    ...overrides,
  };
}

function post(userId: string, key: string | undefined, body: unknown) {
  const call = request(app).post('/api/schedule').set('x-api-internal-secret', SECRET).set('x-user-id', userId);
  return (key ? call.set('idempotency-key', key) : call).send(body as object);
}

describe('POST /api/schedule', () => {
  it('creates a batch, one row per unique recipient, and one delayed BullMQ job per row', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const payload = schedulePayload(senderId, { recipients: ['One@example.com', 'one@example.com', 'two@example.com'] });

    const response = await post(userId, randomUUID(), payload).expect(201);
    expect(response.headers['idempotency-replayed']).toBe('false');
    expect(response.body.batch.recipientCount).toBe(2);

    const emails = await context.prisma.email.findMany({ where: { batchId: response.body.batch.id }, orderBy: { scheduledAt: 'asc' } });
    expect(emails.map((email) => email.toEmail)).toEqual(['one@example.com', 'two@example.com']);
    expect(emails.every((email) => email.status === EmailStatus.QUEUED)).toBe(true);
    expect((emails[1]?.scheduledAt.getTime() ?? 0) - (emails[0]?.scheduledAt.getTime() ?? 0)).toBe(2_000);

    for (const email of emails) {
      const job = await context.queue.getJob(email.id);
      expect(job?.data.emailId).toBe(email.id);
      expect(await job?.getState()).toBe('delayed');
    }
  });

  it('replays the original batch for a retried request with the same key and payload', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const key = randomUUID();
    const payload = schedulePayload(senderId);

    const first = await post(userId, key, payload).expect(201);
    const retry = await post(userId, key, payload).expect(200);

    expect(retry.headers['idempotency-replayed']).toBe('true');
    expect(retry.body.batch.id).toBe(first.body.batch.id);
    expect(await context.prisma.batch.count()).toBe(1);
    expect(await context.prisma.email.count()).toBe(3);
  });

  it('answers 409 when the key is reused for a different payload', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const key = randomUUID();
    await post(userId, key, schedulePayload(senderId)).expect(201);

    const response = await post(userId, key, schedulePayload(senderId, { subject: 'Something else' })).expect(409);
    expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await context.prisma.email.count()).toBe(3);
  });

  it('creates exactly one batch when the same request arrives 10 times concurrently', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const key = randomUUID();
    const payload = schedulePayload(senderId);

    const responses = await Promise.all(Array.from({ length: 10 }, () => post(userId, key, payload)));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(responses.map((response) => response.body.batch.id)).size).toBe(1);
    expect(await context.prisma.email.count()).toBe(3);
  });

  it('scopes idempotency keys to the user, so two users can use the same key', async () => {
    const alice = await createUser(context.prisma);
    const bob = await createUser(context.prisma);
    const key = randomUUID();

    await post(alice.userId, key, schedulePayload(alice.senderId)).expect(201);
    await post(bob.userId, key, schedulePayload(bob.senderId)).expect(201);
    expect(await context.prisma.batch.count()).toBe(2);
    expect(await context.prisma.email.count()).toBe(6);
  });

  it('snapshots limits on the batch instead of overwriting the sender defaults', async () => {
    const { userId, senderId } = await createUser(context.prisma, { hourlyLimit: 200, minDelayMs: 2_000 });
    const response = await post(userId, randomUUID(), schedulePayload(senderId, { hourlyLimit: 7, delayBetweenEmailsMs: 9_000 })).expect(201);

    const sender = await context.prisma.senderAccount.findUniqueOrThrow({ where: { id: senderId } });
    expect([sender.hourlyLimit, sender.minDelayMs]).toEqual([200, 2_000]);
    const batch = await context.prisma.batch.findUniqueOrThrow({ where: { id: response.body.batch.id } });
    expect([batch.hourlyLimit, batch.delayBetweenEmailsMs]).toEqual([7, 9_000]);
  });

  it('accepts the batch when Redis enqueueing fails, leaving rows for the reconciler', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    vi.spyOn(context.queue, 'addBulk').mockRejectedValueOnce(new Error('connection lost'));

    const response = await post(userId, randomUUID(), schedulePayload(senderId)).expect(201);
    const statuses = await context.prisma.email.findMany({ where: { batchId: response.body.batch.id }, select: { status: true } });
    expect(statuses.every(({ status }) => status === EmailStatus.SCHEDULED)).toBe(true);
  });

  it('rejects requests without an idempotency key, with invalid recipients, or for someone else\'s sender', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const other = await createUser(context.prisma);

    expect((await post(userId, undefined, schedulePayload(senderId)).expect(400)).body.error.code).toBe('VALIDATION_FAILED');
    const invalid = await post(userId, randomUUID(), schedulePayload(senderId, { recipients: ['ok@example.com', 'nope'] })).expect(400);
    expect(invalid.body.error.details.invalidRecipients).toEqual([{ index: 1, value: 'nope' }]);
    await post(userId, randomUUID(), schedulePayload(other.senderId)).expect(404);
  });

  it('caps batch size for the demo account', async () => {
    const { userId, senderId } = await createUser(context.prisma, { isDemo: true });
    const response = await post(userId, randomUUID(), schedulePayload(senderId, { recipients: ['a@x.io', 'b@x.io', 'c@x.io', 'd@x.io'] })).expect(422);
    expect(response.body.error.code).toBe('DEMO_LIMIT');
  });

  it('holds demo batches to the demo sender\'s rate and caps pending demo mail', async () => {
    const { userId, senderId } = await createUser(context.prisma, { isDemo: true, hourlyLimit: 60, minDelayMs: 2_000 });
    const faster = await post(userId, randomUUID(), schedulePayload(senderId, { hourlyLimit: 61 })).expect(422);
    expect(faster.body.error.code).toBe('DEMO_LIMIT');
    await post(userId, randomUUID(), schedulePayload(senderId, { hourlyLimit: 60, delayBetweenEmailsMs: 1_999 })).expect(422);

    // DEMO_MAX_OPEN_EMAILS is 5 here: one batch of 3 fits, a second would make 6.
    await post(userId, randomUUID(), schedulePayload(senderId, { hourlyLimit: 60 })).expect(201);
    const full = await post(userId, randomUUID(), schedulePayload(senderId, { hourlyLimit: 60, subject: 'Second' })).expect(429);
    expect(full.body.error.code).toBe('DEMO_QUEUE_FULL');
    expect(await context.prisma.batch.count({ where: { userId } })).toBe(1);
  });
});

describe('cancellation', () => {
  it('cancels a queued email, removes its job, keeps the row, and is idempotent', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const created = await post(userId, randomUUID(), schedulePayload(senderId)).expect(201);
    const email = await context.prisma.email.findFirstOrThrow({ where: { batchId: created.body.batch.id } });

    const cancel = () => request(app).post(`/api/emails/${email.id}/cancel`).set('x-api-internal-secret', SECRET).set('x-user-id', userId);
    expect((await cancel().expect(200)).body.status).toBe('CANCELLED');
    expect((await cancel().expect(200)).body.status).toBe('CANCELLED');

    const row = await context.prisma.email.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe(EmailStatus.CANCELLED);
    expect(row.completedAt).not.toBeNull();
    expect(await context.queue.getJob(email.id)).toBeUndefined();
  });

  it('refuses to cancel an email that was already sent, and hides other users\' emails', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const other = await createUser(context.prisma);
    const created = await post(userId, randomUUID(), schedulePayload(senderId)).expect(201);
    const email = await context.prisma.email.findFirstOrThrow({ where: { batchId: created.body.batch.id } });
    await context.prisma.email.update({ where: { id: email.id }, data: { status: EmailStatus.SENT, sentAt: new Date(), completedAt: new Date() } });

    const cancel = (asUser: string) =>
      request(app).post(`/api/emails/${email.id}/cancel`).set('x-api-internal-secret', SECRET).set('x-user-id', asUser);
    expect((await cancel(userId).expect(409)).body.error.code).toBe('CONFLICT');
    await cancel(other.userId).expect(404);
  });

  it('cancels every pending email of a batch', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const created = await post(userId, randomUUID(), schedulePayload(senderId)).expect(201);
    const response = await request(app)
      .post(`/api/batches/${created.body.batch.id}/cancel`)
      .set('x-api-internal-secret', SECRET)
      .set('x-user-id', userId)
      .expect(200);
    expect(response.body.cancelled).toBe(3);
    expect(await context.queue.getJobCountByTypes('delayed', 'waiting')).toBe(0);
  });
});
