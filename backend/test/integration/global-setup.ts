import { execFileSync } from 'node:child_process';
import path from 'node:path';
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

  // Apply the real migrations, exactly as a deploy would. The CLI runs on this Node
  // binary directly, so it works without npx on PATH (plain cmd.exe on Windows).
  execFileSync(process.execPath, [path.resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--config', 'prisma7.config.ts'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('redisUrl', redisUrl);
}

export async function teardown(): Promise<void> {
  await Promise.all([postgres?.stop(), redis?.stop()]);
}
