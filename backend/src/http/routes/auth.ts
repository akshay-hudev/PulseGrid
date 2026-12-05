import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { AppContext } from '../../runtime/context';
import { demoLoginRateLimit } from '../middleware';

export const DEMO_USER_EMAIL = 'demo@pulsegrid.example';
export const DEMO_SENDER_EMAIL = 'demo-sender@pulsegrid.example';

const syncUserSchema = z
  .object({
    email: z.email().max(320),
    name: z.string().trim().min(1).max(200).nullish(),
    image: z.url().max(2_000).nullish(),
  })
  .strict();

interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  isDemo: boolean;
}

/** Creates the shared demo user and its sender if they do not exist yet. Idempotent. */
export async function ensureDemoUser(context: AppContext): Promise<PublicUser> {
  const { prisma } = context;
  return prisma.$transaction(async (tx) => {
    const user = await tx.user.upsert({
      where: { email: DEMO_USER_EMAIL },
      create: { email: DEMO_USER_EMAIL, name: 'Demo Recruiter', isDemo: true },
      update: { isDemo: true },
    });
    await tx.senderAccount.upsert({
      where: { userId_email: { userId: user.id, email: DEMO_SENDER_EMAIL } },
      create: { userId: user.id, email: DEMO_SENDER_EMAIL, displayName: 'PulseGrid Demo', hourlyLimit: 60, minDelayMs: 2_000 },
      update: { isActive: true },
    });
    return { id: user.id, email: user.email, name: user.name, image: user.image, isDemo: true };
  });
}

export function authRouter(context: AppContext): Router {
  const router = Router();
  const { prisma, config } = context;

  /** Called by Auth.js after Google sign-in. Creates the user and a default sender. */
  router.post('/sync', async (request, response) => {
    const input = syncUserSchema.parse(request.body);
    const email = input.email.toLowerCase();
    if (email.endsWith('@pulsegrid.example')) {
      throw new AppError(403, 'FORBIDDEN', 'Reserved address');
    }
    const user = await prisma.$transaction(async (tx) => {
      const persisted = await tx.user.upsert({
        where: { email },
        create: { email, name: input.name ?? null, image: input.image ?? null },
        update: { name: input.name ?? null, image: input.image ?? null },
      });
      await tx.senderAccount.upsert({
        where: { userId_email: { userId: persisted.id, email } },
        create: { userId: persisted.id, email, displayName: input.name ?? null, hourlyLimit: 200, minDelayMs: 2_000 },
        update: { displayName: input.name ?? null, isActive: true },
      });
      return persisted;
    });
    response.json({ user: { id: user.id, email: user.email, name: user.name, image: user.image, isDemo: user.isDemo } });
  });

  /** Credentials-free demo sign-in for reviewers. Disabled unless DEMO_LOGIN_ENABLED=true. */
  router.post(
    '/demo',
    (_request, _response, next) => {
      next(config.DEMO_LOGIN_ENABLED ? undefined : new AppError(404, 'NOT_FOUND', 'Demo login is disabled'));
    },
    demoLoginRateLimit(context),
    async (_request, response) => {
      response.json({ user: await ensureDemoUser(context) });
    },
  );

  return router;
}
