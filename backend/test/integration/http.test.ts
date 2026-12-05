import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app';
import { DEMO_USER_EMAIL } from '../../src/http/routes/auth';
import { EmailStatus } from '../../src/generated/prisma/client';
import { closeContext } from '../../src/runtime/context';
import { scheduleBatch } from '../../src/services/batches';
import { createUser, resetState, SECRET, testContext } from './helpers';

const context = testContext({ API_RATE_LIMIT_PER_MINUTE: '1000', DEMO_LOGIN_ENABLED: 'true', DEMO_LOGINS_PER_HOUR_PER_IP: '2', BODY_LIMIT: '10kb' });
const lifecycle = { draining: false };
const app = createApp(context, lifecycle);

afterAll(async () => {
  await closeContext(context);
});

beforeEach(async () => {
  await resetState(context);
  lifecycle.draining = false;
});

const authed = (userId: string) => ({
  get: (path: string) => request(app).get(path).set('x-api-internal-secret', SECRET).set('x-user-id', userId),
});

describe('health and readiness', () => {
  it('reports liveness without touching dependencies', async () => {
    const response = await request(app).get('/health').expect(200);
    expect(response.body.status).toBe('ok');
  });

  it('reports readiness from Postgres and Redis, and 503 while draining', async () => {
    const ready = await request(app).get('/ready').expect(200);
    expect(ready.body.checks.database.ok).toBe(true);
    expect(ready.body.checks.redis.ok).toBe(true);

    lifecycle.draining = true;
    expect((await request(app).get('/ready').expect(503)).body.status).toBe('draining');
  });
});

describe('request handling', () => {
  it('rejects calls without the internal service secret using the standard error shape', async () => {
    const response = await request(app).get('/api/senders').expect(401);
    expect(response.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(response.body.error.requestId).toBe(response.headers['x-request-id']);
  });

  it('propagates a caller-supplied request id and mints one otherwise', async () => {
    const response = await request(app).get('/health').set('x-request-id', 'trace-123').expect(200);
    expect(response.headers['x-request-id']).toBe('trace-123');
    const minted = await request(app).get('/health').set('x-request-id', 'bad id with spaces').expect(200);
    expect(minted.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects unknown users, oversized bodies and malformed JSON', async () => {
    await authed(randomUUID()).get('/api/senders').expect(401);
    const { userId } = await createUser(context.prisma);
    const big = await request(app)
      .post('/api/schedule')
      .set('x-api-internal-secret', SECRET)
      .set('x-user-id', userId)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ body: 'x'.repeat(20_000) }))
      .expect(413);
    expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    const malformed = await request(app)
      .post('/api/schedule')
      .set('x-api-internal-secret', SECRET)
      .set('x-user-id', userId)
      .set('content-type', 'application/json')
      .send('{"oops"')
      .expect(400);
    expect(malformed.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('sets security headers', async () => {
    const response = await request(app).get('/health');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('limits per user, not per proxy IP', async () => {
    const limited = testContext({ API_RATE_LIMIT_PER_MINUTE: '3' });
    const limitedApp = createApp(limited);
    try {
      const alice = await createUser(limited.prisma);
      const bob = await createUser(limited.prisma);
      const call = (userId: string) =>
        request(limitedApp).get('/api/senders').set('x-api-internal-secret', SECRET).set('x-user-id', userId);
      for (let index = 0; index < 3; index += 1) await call(alice.userId).expect(200);
      expect((await call(alice.userId).expect(429)).body.error.code).toBe('RATE_LIMITED');
      await call(bob.userId).expect(200);
    } finally {
      await closeContext(limited);
    }
  });
});

describe('demo login', () => {
  it('creates the seeded demo user idempotently and rate-limits per visitor IP', async () => {
    const login = (ip: string) =>
      request(app).post('/api/auth/demo').set('x-api-internal-secret', SECRET).set('x-client-ip', ip);
    const first = await login('203.0.113.5').expect(200);
    const second = await login('203.0.113.5').expect(200);
    expect(first.body.user).toMatchObject({ email: DEMO_USER_EMAIL, isDemo: true });
    expect(second.body.user.id).toBe(first.body.user.id);
    expect(await context.prisma.senderAccount.count({ where: { userId: first.body.user.id } })).toBe(1);

    await login('203.0.113.5').expect(429);
    await login('198.51.100.7').expect(200);
  });

  it('is unavailable unless enabled', async () => {
    const disabled = testContext({ DEMO_LOGIN_ENABLED: 'false' });
    try {
      await request(createApp(disabled)).post('/api/auth/demo').set('x-api-internal-secret', SECRET).expect(404);
    } finally {
      await closeContext(disabled);
    }
  });

  it('will not sync a Google account onto the reserved demo domain', async () => {
    await request(app)
      .post('/api/auth/sync')
      .set('x-api-internal-secret', SECRET)
      .send({ email: DEMO_USER_EMAIL, name: 'Mallory' })
      .expect(403);
  });
});

describe('listing', () => {
  it('pages history in completion order with a stable cursor, including failed and cancelled rows', async () => {
    const { userId, senderId } = await createUser(context.prisma);
    const { batch } = await scheduleBatch(context, {
      userId,
      isDemo: false,
      idempotencyKey: randomUUID(),
      schedule: {
        senderAccountId: senderId,
        recipients: ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'],
        subject: 'Hi',
        textBody: 'Body',
        htmlBody: null,
        startAt: new Date(Date.now() + 3_600_000),
        delayBetweenEmailsMs: 0,
        hourlyLimit: 100,
      },
    });
    const emails = await context.prisma.email.findMany({ where: { batchId: batch.id }, orderBy: { toEmail: 'asc' } });
    const statuses = [EmailStatus.SENT, EmailStatus.FAILED, EmailStatus.CANCELLED, EmailStatus.SENT];
    for (const [index, status] of statuses.entries()) {
      const email = emails[index];
      if (!email) throw new Error('missing email');
      await context.prisma.email.update({
        where: { id: email.id },
        data: {
          status,
          completedAt: new Date(Date.now() - index * 1_000),
          ...(status === EmailStatus.SENT ? { sentAt: new Date() } : {}),
        },
      });
    }

    const firstPage = await authed(userId).get('/api/emails/history?limit=3').expect(200);
    expect(firstPage.body.items.map((item: { toEmail: string }) => item.toEmail)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    const secondPage = await authed(userId).get(`/api/emails/history?limit=3&cursor=${firstPage.body.nextCursor}`).expect(200);
    expect(secondPage.body.items.map((item: { toEmail: string }) => item.toEmail)).toEqual(['d@example.com']);
    expect(secondPage.body.nextCursor).toBeNull();

    const scheduled = await authed(userId).get('/api/emails/scheduled').expect(200);
    expect(scheduled.body.items).toHaveLength(1);
    expect(scheduled.body.items[0]).toMatchObject({ toEmail: 'e@example.com', subject: 'Hi' });

    const stats = await authed(userId).get('/api/stats').expect(200);
    expect(stats.body.counts).toMatchObject({ SENT: 2, FAILED: 1, CANCELLED: 1, QUEUED: 1 });

    const batches = await authed(userId).get('/api/batches').expect(200);
    expect(batches.body.items[0].counts).toMatchObject({ SENT: 2, QUEUED: 1 });
  });
});
