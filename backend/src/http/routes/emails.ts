import { Router } from 'express';
import { z } from 'zod';
import { idempotencyKeySchema, normalizeRecipients, normalizeSchedule, scheduleRequestSchema } from '../../domain/schedule';
import { EmailStatus, type Prisma } from '../../generated/prisma/client';
import { AppError } from '../../lib/errors';
import type { AppContext } from '../../runtime/context';
import { cancelBatch, cancelEmail, scheduleBatch } from '../../services/batches';
import { authenticatedUser } from '../middleware';

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

const idParam = z.object({ id: z.uuid() });

const OPEN: EmailStatus[] = [EmailStatus.SCHEDULED, EmailStatus.QUEUED, EmailStatus.SENDING, EmailStatus.RETRYING];
const DONE: EmailStatus[] = [EmailStatus.SENT, EmailStatus.FAILED, EmailStatus.CANCELLED];

const listSelect = {
  id: true,
  batchId: true,
  toEmail: true,
  status: true,
  scheduledAt: true,
  nextAttemptAt: true,
  sentAt: true,
  completedAt: true,
  attemptCount: true,
  lastError: true,
  previewUrl: true,
  batch: { select: { subject: true } },
  senderAccount: { select: { email: true } },
} satisfies Prisma.EmailSelect;

type ListRow = Prisma.EmailGetPayload<{ select: typeof listSelect }>;

function toListItem(row: ListRow) {
  const { batch, senderAccount, ...rest } = row;
  return { ...rest, subject: batch.subject, fromEmail: senderAccount.email };
}

function page<T extends { id: string }>(rows: T[], limit: number): { items: T[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null };
}

export function emailRouter(context: AppContext): Router {
  const router = Router();
  const { prisma } = context;

  router.get('/senders', async (_request, response) => {
    const user = authenticatedUser(response);
    const items = await prisma.senderAccount.findMany({
      where: { userId: user.id, isActive: true },
      select: { id: true, email: true, displayName: true, hourlyLimit: true, minDelayMs: true },
      orderBy: { createdAt: 'asc' },
    });
    response.json({ items });
  });

  router.post('/schedule', async (request, response) => {
    const user = authenticatedUser(response);
    const keyResult = idempotencyKeySchema.safeParse(request.header('idempotency-key'));
    if (!keyResult.success) {
      throw new AppError(400, 'VALIDATION_FAILED', 'An Idempotency-Key header (8-128 URL-safe characters) is required');
    }
    const body = scheduleRequestSchema.parse(request.body);
    const { recipients, invalid } = normalizeRecipients(body.recipients);
    if (invalid.length > 0) {
      throw new AppError(400, 'VALIDATION_FAILED', `${invalid.length} recipient address(es) are invalid`, {
        invalidRecipients: invalid.slice(0, 20),
      });
    }

    const outcome = await scheduleBatch(context, {
      userId: user.id,
      isDemo: user.isDemo,
      idempotencyKey: keyResult.data,
      schedule: normalizeSchedule(body, recipients),
    });
    response.setHeader('idempotency-replayed', String(outcome.replayed));
    response.status(outcome.replayed ? 200 : 201).json(outcome);
  });

  router.get('/emails/scheduled', async (request, response) => {
    const user = authenticatedUser(response);
    const { limit, cursor } = pageSchema.parse(request.query);
    const rows = await prisma.email.findMany({
      where: { userId: user.id, status: { in: OPEN } },
      select: listSelect,
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const result = page(rows, limit);
    response.json({ items: result.items.map(toListItem), nextCursor: result.nextCursor });
  });

  router.get('/emails/history', async (request, response) => {
    const user = authenticatedUser(response);
    const { limit, cursor } = pageSchema.parse(request.query);
    const rows = await prisma.email.findMany({
      where: { userId: user.id, status: { in: DONE } },
      select: listSelect,
      // completedAt is NOT NULL for every terminal row (database CHECK), so this order is total.
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const result = page(rows, limit);
    response.json({ items: result.items.map(toListItem), nextCursor: result.nextCursor });
  });

  router.get('/stats', async (_request, response) => {
    const user = authenticatedUser(response);
    const groups = await prisma.email.groupBy({ by: ['status'], where: { userId: user.id }, _count: { _all: true } });
    const counts = Object.fromEntries(Object.values(EmailStatus).map((status) => [status, 0])) as Record<EmailStatus, number>;
    for (const group of groups) counts[group.status] = group._count._all;
    response.json({ counts });
  });

  router.get('/batches', async (request, response) => {
    const user = authenticatedUser(response);
    const { limit } = pageSchema.parse(request.query);
    const batches = await prisma.batch.findMany({
      where: { userId: user.id },
      select: { id: true, subject: true, recipientCount: true, startAt: true, hourlyLimit: true, delayBetweenEmailsMs: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 20),
    });
    const groups = batches.length
      ? await prisma.email.groupBy({
          by: ['batchId', 'status'],
          where: { batchId: { in: batches.map((batch) => batch.id) } },
          _count: { _all: true },
        })
      : [];
    response.json({
      items: batches.map((batch) => ({
        ...batch,
        counts: Object.fromEntries(
          groups.filter((group) => group.batchId === batch.id).map((group) => [group.status, group._count._all]),
        ),
      })),
    });
  });

  router.post('/emails/:id/cancel', async (request, response) => {
    const user = authenticatedUser(response);
    const { id } = idParam.parse(request.params);
    response.json(await cancelEmail(context, user.id, id));
  });

  router.post('/batches/:id/cancel', async (request, response) => {
    const user = authenticatedUser(response);
    const { id } = idParam.parse(request.params);
    response.json(await cancelBatch(context, user.id, id));
  });

  return router;
}
