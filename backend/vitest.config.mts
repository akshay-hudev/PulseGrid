import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          // Real Postgres 16 and Redis 7: Testcontainers locally and in CI, or
          // TEST_DATABASE_URL / TEST_REDIS_URL when those are provided.
          globalSetup: ['test/integration/global-setup.ts'],
          // Files share one database and one Redis, so they run one at a time.
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
