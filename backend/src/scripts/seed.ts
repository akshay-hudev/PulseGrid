import 'dotenv/config';
import { loadConfig } from '../config/env';
import { ensureDemoUser } from '../http/routes/auth';
import { createLogger } from '../lib/logger';
import { closeContext, createContext } from '../runtime/context';

/** Seeds the shared demo user and sender. Safe to run repeatedly. */
async function seed(): Promise<void> {
  const config = loadConfig();
  const context = createContext(config, createLogger(config.LOG_LEVEL));
  try {
    const user = await ensureDemoUser(context);
    context.logger.info({ userId: user.id, email: user.email }, 'demo user ready');
  } finally {
    await closeContext(context);
  }
}

seed().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
