import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { ZodError, z } from 'zod';
import { AppError } from '../lib/errors';
import { currentRequestId, errorFields, withLogContext, type Logger } from '../lib/logger';
import type { AppContext } from '../runtime/context';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Accepts the caller's x-request-id (the Next.js proxy forwards one) or mints a new id. */
export function requestId(): RequestHandler {
  return (request, response, next) => {
    const incoming = request.header('x-request-id');
    const id = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
    response.setHeader('x-request-id', id);
    (request as Request & { id: string }).id = id;
    withLogContext({ requestId: id }, next);
  };
}

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only the Next.js server (and the worker-facing gateway) know API_INTERNAL_SECRET. */
export function requireInternalService(secret: string): RequestHandler {
  return (request, _response, next) => {
    if (!secretsMatch(request.header('x-api-internal-secret') ?? '', secret)) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Missing or invalid service credentials'));
      return;
    }
    next();
  };
}

export interface AuthenticatedUser {
  id: string;
  isDemo: boolean;
}

export function authenticatedUser(response: Response): AuthenticatedUser {
  const user = response.locals.user as AuthenticatedUser | undefined;
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'No authenticated user');
  return user;
}

const userIdSchema = z.uuid();

/** The proxy asserts the signed-in user's id; we still check the user exists. */
export function requireUser(context: AppContext): RequestHandler {
  return async (request, response, next) => {
    const parsed = userIdSchema.safeParse(request.header('x-user-id'));
    if (!parsed.success) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Missing or invalid user id'));
      return;
    }
    const user = await context.prisma.user.findUnique({ where: { id: parsed.data }, select: { id: true, isDemo: true } });
    if (!user) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Unknown user'));
      return;
    }
    response.locals.user = user satisfies AuthenticatedUser;
    next();
  };
}

function redisStore(context: AppContext, prefix: string): RedisStore {
  return new RedisStore({
    prefix,
    sendCommand: (command: string, ...args: string[]) => context.redis.call(command, ...args) as Promise<RedisReply>,
  });
}

function rateLimitedHandler(message: string): RequestHandler {
  return (_request, _response, next) => next(new AppError(429, 'RATE_LIMITED', message));
}

/**
 * Per-user limit. Every request arrives from the Next.js server, so the client IP
 * would lump all users together; the authenticated user id is the right key.
 */
export function apiRateLimit(context: AppContext): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: context.config.API_RATE_LIMIT_PER_MINUTE,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: redisStore(context, 'pulsegrid:api-rl:'),
    keyGenerator: (request) => {
      const userId = request.header('x-user-id');
      return userId && userIdSchema.safeParse(userId).success ? `user:${userId}` : `ip:${ipKeyGenerator(request.ip ?? '')}`;
    },
    handler: rateLimitedHandler('Too many requests; slow down and retry shortly'),
  });
}

/** Demo sign-ins are limited per visitor IP, which the proxy forwards in x-client-ip. */
export function demoLoginRateLimit(context: AppContext): RequestHandler {
  return rateLimit({
    windowMs: 3_600_000,
    limit: context.config.DEMO_LOGINS_PER_HOUR_PER_IP,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: redisStore(context, 'pulsegrid:demo-rl:'),
    keyGenerator: (request) => ipKeyGenerator(request.header('x-client-ip') ?? request.ip ?? 'unknown'),
    handler: rateLimitedHandler('Too many demo sign-ins from this address; try again later'),
  });
}

export function notFound(): RequestHandler {
  return (_request, _response, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found'));
}

interface BodyParserError {
  type?: string;
  status?: number;
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const requestIdValue = currentRequestId();
    let appError: AppError;
    if (error instanceof AppError) {
      appError = error;
    } else if (error instanceof ZodError) {
      appError = new AppError(
        400,
        'VALIDATION_FAILED',
        'The request is invalid',
        error.issues.slice(0, 20).map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      );
    } else if ((error as BodyParserError)?.type === 'entity.too.large') {
      appError = new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    } else if ((error as BodyParserError)?.type === 'entity.parse.failed') {
      appError = new AppError(400, 'VALIDATION_FAILED', 'Request body is not valid JSON');
    } else {
      logger.error(errorFields(error), 'unhandled request error');
      appError = new AppError(500, 'INTERNAL', 'Internal server error');
    }
    if (appError.status >= 500 && error instanceof AppError) logger.error(errorFields(error), 'request failed');
    response.status(appError.status).json({
      error: {
        code: appError.code,
        message: appError.message,
        requestId: requestIdValue,
        ...(appError.details === undefined ? {} : { details: appError.details }),
      },
    });
  };
}
