import { Router } from 'express';
import type { AppContext } from '../../runtime/context';

export interface Lifecycle {
  draining: boolean;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function check(fn: () => Promise<unknown>): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = performance.now();
  try {
    await withTimeout(fn(), 2_000);
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, latencyMs: Math.round(performance.now() - started), error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * /health: liveness. The process is up and the event loop answers; no dependencies.
 * /ready:  readiness. Postgres and Redis answer within 2 s and we are not draining.
 */
export function healthRouter(context: AppContext, lifecycle: Lifecycle): Router {
  const router = Router();
  const startedAt = Date.now();

  router.get('/health', (_request, response) => {
    response.json({
      status: 'ok',
      roles: context.config.PROCESS_ROLES,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1_000),
    });
  });

  router.get('/ready', async (_request, response) => {
    const [database, redis] = await Promise.all([
      check(() => context.prisma.$queryRaw`SELECT 1`),
      check(() => context.redis.ping()),
    ]);
    const ready = database.ok && redis.ok && !lifecycle.draining;
    response.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : lifecycle.draining ? 'draining' : 'unavailable',
      checks: { database, redis },
    });
  });

  return router;
}
