import { AsyncLocalStorage } from 'node:async_hooks';
import pino, { type Logger } from 'pino';

interface LogContext {
  requestId?: string;
  jobId?: string;
}

const context = new AsyncLocalStorage<LogContext>();

/** Runs `fn` with fields that every log line emitted inside it will carry. */
export function withLogContext<T>(fields: LogContext, fn: () => T): T {
  return context.run({ ...context.getStore(), ...fields }, fn);
}

export function currentRequestId(): string | undefined {
  return context.getStore()?.requestId;
}

export function createLogger(level: string, base: Record<string, unknown> = {}): Logger {
  return pino({
    level,
    base: { service: 'pulsegrid', ...base },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    mixin: () => ({ ...context.getStore() }),
    redact: {
      paths: [
        'req.headers["x-api-internal-secret"]',
        'req.headers.authorization',
        'req.headers.cookie',
        '*.password',
        '*.pass',
      ],
      censor: '[redacted]',
    },
  });
}

export function errorFields(error: unknown): { err: { message: string; name?: string; stack?: string } } {
  if (error instanceof Error) {
    return { err: { message: error.message, name: error.name, stack: error.stack } };
  }
  return { err: { message: String(error) } };
}

export type { Logger };
