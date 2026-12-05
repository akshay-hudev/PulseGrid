import 'dotenv/config';
import type { Server } from 'node:http';
import { ConfigError, loadConfig } from '../config/env';
import { createTransport } from '../delivery/transport';
import { createApp } from '../http/app';
import type { Lifecycle } from '../http/routes/health';
import { createLogger, errorFields } from '../lib/logger';
import { Reconciler } from '../reconciler/reconciler';
import { startEmailWorker } from '../worker/email-worker';
import { closeContext, createContext } from './context';

/**
 * One entrypoint for every role. PROCESS_ROLES picks what this process runs:
 *   api                     HTTP API only (docker-compose "api" service)
 *   worker                  BullMQ consumer only (docker-compose "worker" service)
 *   api,worker,reconciler   everything in one process (free-tier hosting)
 */
function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger(config.LOG_LEVEL, { roles: config.PROCESS_ROLES.join(',') });
  const context = createContext(config, logger);
  const roles = new Set(config.PROCESS_ROLES);
  const lifecycle: Lifecycle = { draining: false };
  const stoppers: Array<{ name: string; stop: () => Promise<void> }> = [];

  let server: Server | undefined;
  if (roles.has('api')) {
    const app = createApp(context, lifecycle);
    server = app.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));
    server.keepAliveTimeout = 65_000; // longer than common load-balancer idle timeouts
    const httpServer = server;
    stoppers.push({
      name: 'http',
      stop: () =>
        new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          httpServer.closeIdleConnections();
        }),
    });
  }

  if (roles.has('worker')) {
    const transport = createTransport(config);
    const worker = startEmailWorker(context, transport);
    stoppers.push({ name: 'worker', stop: async () => { await worker.close(); await transport.close(); } });
  }

  if (roles.has('reconciler')) {
    const reconciler = new Reconciler(context);
    reconciler.start();
    stoppers.push({ name: 'reconciler', stop: () => reconciler.stop() });
  }

  let shuttingDown = false;
  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    lifecycle.draining = true;
    logger.info({ reason, deadlineMs: config.SHUTDOWN_TIMEOUT_MS }, 'shutting down');

    // Past the deadline we exit anyway. Any email still mid-send keeps its SENDING
    // lease; once the lease expires the next worker resends it (at-least-once).
    const deadline = setTimeout(() => {
      logger.error('shutdown deadline exceeded; forcing exit');
      server?.closeAllConnections();
      process.exit(1);
    }, config.SHUTDOWN_TIMEOUT_MS);
    deadline.unref();

    const results = await Promise.allSettled(stoppers.map(async ({ name, stop }) => {
      await stop();
      logger.info({ component: name }, 'stopped');
    }));
    for (const result of results) {
      if (result.status === 'rejected') logger.error(errorFields(result.reason), 'component failed to stop cleanly');
    }
    await closeContext(context).catch((error: unknown) => logger.error(errorFields(error), 'closing connections failed'));
    clearTimeout(deadline);
    logger.info('shutdown complete');
    process.exit(exitCode);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  // Windows has no SIGTERM; a parent process (the load test, a process manager)
  // can ask for a graceful stop over the IPC channel instead.
  process.on('message', (message) => {
    if (message === 'shutdown') void shutdown('ipc');
  });
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (error) => {
    logger.fatal(errorFields(error), 'unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal(errorFields(error), 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}

main();
