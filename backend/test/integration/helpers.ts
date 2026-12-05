import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import { loadConfig, type Config } from '../../src/config/env';
import type { DeliveryResult, DeliveryTransport, OutgoingEmail } from '../../src/delivery/transport';
import type { PrismaClient } from '../../src/generated/prisma/client';
import { createLogger } from '../../src/lib/logger';
import { createContext, type AppContext } from '../../src/runtime/context';

export const SECRET = 'test-internal-secret-0123456789abcdef';

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    API_INTERNAL_SECRET: SECRET,
    PROCESS_ROLES: 'api,worker,reconciler',
    DELIVERY_TRANSPORT: 'smtp',
    SMTP_HOST: 'localhost',
    DELIVERY_TIMEOUT_MS: '2000',
    SENDING_LEASE_MS: '5000',
    // A unique queue per context keeps BullMQ state from leaking between tests.
    EMAIL_QUEUE_NAME: `test-${randomUUID()}`,
    ...overrides,
  });
}

export function testContext(overrides: Record<string, string> = {}): AppContext {
  const config = testConfig(overrides);
  return createContext(config, createLogger(config.LOG_LEVEL));
}

export async function resetState(context: AppContext): Promise<void> {
  await context.prisma.$executeRawUnsafe('TRUNCATE "Email", "Batch", "SenderAccount", "User" CASCADE');
  await context.redis.flushdb();
}

export async function createUser(
  prisma: PrismaClient,
  options: { isDemo?: boolean; hourlyLimit?: number; minDelayMs?: number; email?: string } = {},
): Promise<{ userId: string; senderId: string; senderEmail: string }> {
  const email = options.email ?? `user-${randomUUID()}@example.com`;
  const user = await prisma.user.create({
    data: {
      email,
      name: 'Test User',
      isDemo: options.isDemo ?? false,
      senderAccounts: {
        create: { email, displayName: 'Test Sender', hourlyLimit: options.hourlyLimit ?? 200, minDelayMs: options.minDelayMs ?? 2_000 },
      },
    },
    include: { senderAccounts: true },
  });
  const sender = user.senderAccounts[0];
  if (!sender) throw new Error('sender not created');
  return { userId: user.id, senderId: sender.id, senderEmail: sender.email };
}

/** Records every message; can be told to fail or hang to exercise error paths. */
export class FakeTransport implements DeliveryTransport {
  public readonly name = 'fake';
  public readonly sent: Array<OutgoingEmail & { at: number }> = [];
  private readonly failures: Error[] = [];
  private hang = false;

  public constructor(public readonly sandbox = true) {}

  public failNext(...errors: Error[]): this {
    this.failures.push(...errors);
    return this;
  }

  /** Records the message as accepted, then never returns: a crash after the provider said yes. */
  public hangAfterAccept(): this {
    this.hang = true;
    return this;
  }

  public async send(email: OutgoingEmail): Promise<DeliveryResult> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.sent.push({ ...email, at: Date.now() });
    if (this.hang) await new Promise<never>(() => undefined);
    return { providerMessageId: email.messageId, previewUrl: null };
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false>,
  { timeoutMs = 20_000, intervalMs = 100, label = 'condition' } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
