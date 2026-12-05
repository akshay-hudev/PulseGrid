import { execFileSync } from 'node:child_process';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

let postgres: StartedPostgreSqlContainer | undefined;
let redis: StartedRedisContainer | undefined;

export async function setup(project: TestProject): Promise<void> {
  let databaseUrl = process.env.TEST_DATABASE_URL;
  let redisUrl = process.env.TEST_REDIS_URL;

  if (!databaseUrl) {
    postgres = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('pulsegrid_test')
      .withUsername('pulsegrid')
      .withPassword('pulsegrid_test')
      .start();
    databaseUrl = postgres.getConnectionUri();
  }
  if (!redisUrl) {
    redis = await new RedisContainer('redis:7-alpine').start();
    redisUrl = redis.getConnectionUrl();
  }

  // Apply the real migrations, exactly as a deploy would.
  execFileSync('npx', ['prisma', 'migrate', 'deploy', '--config', 'prisma7.config.ts'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('redisUrl', redisUrl);
}

export async function teardown(): Promise<void> {
  await Promise.all([postgres?.stop(), redis?.stop()]);
}
