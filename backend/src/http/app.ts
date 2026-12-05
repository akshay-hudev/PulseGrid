import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { AppContext } from '../runtime/context';
import {
  apiRateLimit,
  errorHandler,
  notFound,
  requestId,
  requireInternalService,
  requireUser,
} from './middleware';
import { authRouter } from './routes/auth';
import { emailRouter } from './routes/emails';
import { healthRouter, type Lifecycle } from './routes/health';

export function createApp(context: AppContext, lifecycle: Lifecycle = { draining: false }): Express {
  const { config, logger } = context;
  const app = express();
  const allowedOrigins = new Set(config.CORS_ORIGINS);

  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS);

  app.use(requestId());
  app.use(
    pinoHttp({
      logger,
      genReqId: (request) => (request as typeof request & { id: string }).id,
      autoLogging: { ignore: (request) => request.url === '/health' || request.url === '/ready' },
      customLogLevel: (_request, response, error) =>
        error || response.statusCode >= 500 ? 'error' : response.statusCode >= 400 ? 'warn' : 'info',
      serializers: {
        req: (request: { method: string; url: string }) => ({ method: request.method, url: request.url }),
        res: (response: { statusCode: number }) => ({ statusCode: response.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      // Browsers never call this API directly (the Next.js server proxies), but if
      // one does, only the configured frontends are allowed.
      origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['content-type', 'idempotency-key', 'x-request-id', 'x-api-internal-secret', 'x-user-id'],
      exposedHeaders: ['x-request-id', 'idempotency-replayed', 'ratelimit', 'ratelimit-policy'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: config.BODY_LIMIT }));

  app.use(healthRouter(context, lifecycle));

  app.use('/api', requireInternalService(config.API_INTERNAL_SECRET));
  app.use('/api', apiRateLimit(context));
  app.use('/api/auth', authRouter(context));
  app.use('/api', requireUser(context), emailRouter(context));

  app.use(notFound());
  app.use(errorHandler(logger));
  return app;
}
