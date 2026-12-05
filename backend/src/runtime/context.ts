import { PrismaPg } from '@prisma/adapter-pg';
import { type Queue } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';
import type { Config } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';
import { createLogger, type Logger } from '../lib/logger';
import { SendSlotAllocator } from '../rate-limit/send-slot-allocator';
import { createEmailQueue, type EmailJobData } from '../queue/email-queue';

/** Everything a process role needs, built once and passed down explicitly. */
export interface AppContext {
  config: Config;
  logger: Logger;
  prisma: PrismaClient;
  /** Shared connection for commands (allocator, rate limits, locks, readiness). */
  redis: Redis;
  queue: Queue<EmailJobData>;
  allocator: SendSlotAllocator;
}

export function createRedis(url: string, name: string, logger: Logger, extra: RedisOptions = {}): Redis {
  const redis = new Redis(url, {
    // BullMQ requires maxRetriesPerRequest: null on its connections. Commands are
    // queued while reconnecting instead of failing immediately.
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: `pulsegrid:${name}`,
    ...extra,
  });
  redis.on('error', (error) => logger.warn({ redis: name, err: { message: error.message } }, 'redis connection error'));
  return redis;
}

export function createPrisma(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

export function createContext(config: Config, logger: Logger = createLogger(config.LOG_LEVEL)): AppContext {
  const prisma = createPrisma(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL, 'commands', logger);
  const queue = createEmailQueue(config.EMAIL_QUEUE_NAME, redis, config.JOB_ATTEMPTS);
  const allocator = new SendSlotAllocator(redis, config.RATE_WINDOW_MS);
  return { config, logger, prisma, redis, queue, allocator };
}

export async function closeContext(context: AppContext): Promise<void> {
  await context.queue.close();
  await context.redis.quit().catch(() => context.redis.disconnect());
  await context.prisma.$disconnect();
}
