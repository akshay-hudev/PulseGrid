/**
 * Load test: real API, real workers (separate Node processes), real Postgres and
 * Redis, and an in-process SMTP sink that records when each message arrives.
 *
 *   npm run build
 *   LOADTEST_DATABASE_URL=... LOADTEST_REDIS_URL=... npm run loadtest
 *
 * The database is TRUNCATED and Redis FLUSHED, so point it at throwaway instances.
 * Results are printed as JSON and written to loadtest/results/<timestamp>.json.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import autocannon from 'autocannon';
import { Redis } from 'ioredis';
import { SMTPServer } from 'smtp-server';
import { createPrisma } from '../src/runtime/context';

const DATABASE_URL = process.env.LOADTEST_DATABASE_URL;
const REDIS_URL = process.env.LOADTEST_REDIS_URL;
if (!DATABASE_URL || !REDIS_URL) {
  process.stderr.write('Set LOADTEST_DATABASE_URL and LOADTEST_REDIS_URL (throwaway instances: they are wiped).\n');
  process.exit(1);
}

const SECRET = randomBytes(24).toString('hex');
const API_PORT = 4_100;
const SMTP_PORT = 2_525;
const SINK_LATENCY_MS = Number(process.env.LOADTEST_SINK_LATENCY_MS ?? 50);
const MAIN = path.resolve(__dirname, '../dist/runtime/main.js');
const prisma = createPrisma(DATABASE_URL);
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });

// ---------------------------------------------------------------------------
// SMTP sink: accepts everything after a fixed delay and records arrival times.
interface Received {
  messageId: string;
  at: number;
}
const received: Received[] = [];
const sink = new SMTPServer({
  authOptional: true,
  disabledCommands: ['STARTTLS', 'AUTH'],
  logger: false,
  onData(stream, _session, callback) {
    let head = '';
    stream.on('data', (chunk: Buffer) => {
      if (head.length < 8_192) head += chunk.toString('utf8');
    });
    stream.on('end', () => {
      const messageId = /^message-id:\s*(<[^>]+>)/im.exec(head)?.[1] ?? 'unknown';
      setTimeout(() => {
        received.push({ messageId, at: Date.now() });
        callback();
      }, SINK_LATENCY_MS);
    });
  },
});

// ---------------------------------------------------------------------------
// Processes
interface Started {
  child: ChildProcess;
  output: { text: string };
}

function start(roles: string, extraEnv: Record<string, string>): Started {
  const output = { text: '' };
  const child = fork(MAIN, [], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      PROCESS_ROLES: roles,
      PORT: String(API_PORT),
      DATABASE_URL,
      REDIS_URL,
      API_INTERNAL_SECRET: SECRET,
      CORS_ORIGINS: 'https://loadtest.invalid',
      API_RATE_LIMIT_PER_MINUTE: '100000',
      DELIVERY_TRANSPORT: 'smtp',
      DELIVERY_MODE: 'sandbox',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(SMTP_PORT),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout?.on('data', (chunk: Buffer) => (output.text += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output.text += chunk.toString()));
  return { child, output };
}

async function stop(started: Started): Promise<void> {
  if (started.child.exitCode !== null) return;
  const exited = new Promise((resolve) => started.child.once('exit', resolve));
  started.child.send('shutdown');
  await Promise.race([exited, sleep(25_000)]);
  if (started.child.exitCode === null) started.child.kill();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForApi(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${API_PORT}/ready`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  throw new Error('API did not become ready');
}

async function reset(): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE "Email", "Batch", "SenderAccount", "User" CASCADE');
  await redis.flushdb();
  received.length = 0;
}

async function createSenders(count: number): Promise<Array<{ userId: string; senderId: string }>> {
  const senders: Array<{ userId: string; senderId: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const email = `load-${index}-${randomUUID().slice(0, 8)}@example.com`;
    const user = await prisma.user.create({
      data: { email, senderAccounts: { create: { email, hourlyLimit: 10_000, minDelayMs: 0 } } },
      include: { senderAccounts: true },
    });
    senders.push({ userId: user.id, senderId: user.senderAccounts[0]?.id ?? '' });
  }
  return senders;
}

async function schedule(
  sender: { userId: string; senderId: string },
  options: { recipients: number; startAt: Date; delayMs: number; limit: number },
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${API_PORT}/api/schedule`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-internal-secret': SECRET,
      'x-user-id': sender.userId,
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
      senderAccountId: sender.senderId,
      recipients: Array.from({ length: options.recipients }, (_, index) => `r${index}-${randomUUID().slice(0, 6)}@example.com`),
      subject: 'Load test',
      body: 'Hello from the load test',
      startTime: options.startAt.toISOString(),
      delayBetweenEmailsMs: options.delayMs,
      hourlyLimit: options.limit,
    }),
  });
  if (response.status !== 201) throw new Error(`schedule failed: ${response.status} ${await response.text()}`);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

/** Grants per sender, checked against the batch's window cap and minimum gap. */
async function overGrants(windowMs: number): Promise<{ windowViolations: number; gapViolations: number }> {
  const rows = await prisma.email.findMany({
    where: { lastAttemptAt: { not: null } },
    select: { senderAccountId: true, lastAttemptAt: true, batch: { select: { hourlyLimit: true, delayBetweenEmailsMs: true } } },
  });
  const bySender = new Map<string, { limit: number; gap: number; times: number[] }>();
  for (const row of rows) {
    const entry = bySender.get(row.senderAccountId) ?? { limit: row.batch.hourlyLimit, gap: row.batch.delayBetweenEmailsMs, times: [] };
    entry.times.push(row.lastAttemptAt?.getTime() ?? 0);
    bySender.set(row.senderAccountId, entry);
  }
  let windowViolations = 0;
  let gapViolations = 0;
  for (const { limit, gap, times } of bySender.values()) {
    times.sort((a, b) => a - b);
    let start = 0;
    for (let end = 0; end < times.length; end += 1) {
      while ((times[start] as number) <= (times[end] as number) - windowMs) start += 1;
      if (end - start + 1 > limit) windowViolations += 1;
      if (end > 0 && (times[end] as number) - (times[end - 1] as number) < gap) gapViolations += 1;
    }
  }
  return { windowViolations, gapViolations };
}

interface DeliveryRun {
  name: string;
  workers: number;
  concurrencyPerWorker: number;
  senders: number;
  emailsPerSender: number;
  delayMs: number;
  limitPerWindow: number;
  windowMs: number;
}

async function deliveryRun(run: DeliveryRun) {
  await reset();
  const queue = `loadtest-${randomUUID()}`;
  const env = { EMAIL_QUEUE_NAME: queue, RATE_WINDOW_MS: String(run.windowMs), WORKER_CONCURRENCY: String(run.concurrencyPerWorker) };
  const api = start('api', env);
  await waitForApi();
  const senders = await createSenders(run.senders);
  const startAt = new Date(Date.now() + 8_000);
  await Promise.all(senders.map((sender) => schedule(sender, { recipients: run.emailsPerSender, startAt, delayMs: run.delayMs, limit: run.limitPerWindow })));

  const workers = Array.from({ length: run.workers }, () => start('worker', env));
  const total = run.senders * run.emailsPerSender;
  const deadline = Date.now() + 10 * 60_000;
  while (received.length < total && Date.now() < deadline) await sleep(250);
  await sleep(1_000);
  await Promise.all(workers.map(stop));
  await stop(api);

  const emails = await prisma.email.findMany({ select: { id: true, scheduledAt: true, status: true } });
  const firstArrival = new Map<string, number>();
  for (const message of received) {
    if (!firstArrival.has(message.messageId)) firstArrival.set(message.messageId, message.at);
  }
  const drift = emails.flatMap((email) => {
    const at = firstArrival.get(`<${email.id}@pulsegrid.mail>`);
    return at === undefined ? [] : [at - email.scheduledAt.getTime()];
  });
  const arrivals = received.map((message) => message.at).sort((a, b) => a - b);
  const durationSeconds = ((arrivals.at(-1) ?? 0) - (arrivals[0] ?? 0)) / 1_000;
  const stats = workers.flatMap(({ output }) =>
    output.text
      .split(/\r?\n/)
      .filter((line) => line.includes('email worker stopped'))
      .map((line) => (JSON.parse(line) as { stats: { granted: number; denied: Record<string, number> } }).stats),
  );
  const denialsByReason: Record<string, number> = {};
  for (const stat of stats) {
    for (const [reason, count] of Object.entries(stat.denied)) denialsByReason[reason] = (denialsByReason[reason] ?? 0) + count;
  }
  const denials = Object.values(denialsByReason).reduce((a, b) => a + b, 0);

  return {
    ...run,
    totalEmails: total,
    sent: emails.filter((email) => email.status === 'SENT').length,
    received: received.length,
    duplicateDeliveries: received.length - firstArrival.size,
    throughputPerSecond: Number((arrivals.length / Math.max(durationSeconds, 0.001)).toFixed(1)),
    durationSeconds: Number(durationSeconds.toFixed(2)),
    driftMs: { p50: percentile(drift, 50), p95: percentile(drift, 95), p99: percentile(drift, 99), max: percentile(drift, 100) },
    allocatorDenialsPerEmail: stats.length === run.workers ? Number((denials / total).toFixed(2)) : null,
    allocatorDenialsByReason: denialsByReason,
    overGrants: await overGrants(run.windowMs),
  };
}

async function apiIngestRun() {
  await reset();
  const api = start('api', { EMAIL_QUEUE_NAME: `loadtest-${randomUUID()}` });
  await waitForApi();
  const [sender] = await createSenders(1);
  if (!sender) throw new Error('no sender');
  const body = JSON.stringify({
    senderAccountId: sender.senderId,
    recipients: Array.from({ length: 10 }, (_, index) => `ingest${index}@example.com`),
    subject: 'Ingest',
    body: 'Hello',
    startTime: new Date(Date.now() + 86_400_000).toISOString(),
    delayBetweenEmailsMs: 1_000,
    hourlyLimit: 100,
  });
  const result = await autocannon({
    url: `http://127.0.0.1:${API_PORT}/api/schedule`,
    method: 'POST',
    connections: 20,
    amount: 2_000,
    headers: { 'content-type': 'application/json', 'x-api-internal-secret': SECRET, 'x-user-id': sender.userId },
    body,
    // A fresh key per request: these are 2,000 distinct batches, not replays.
    requests: [{ setupRequest: (request) => ({ ...request, headers: { ...request.headers, 'idempotency-key': randomUUID() } }) }],
  });
  await stop(api);
  return {
    name: 'API ingest: POST /api/schedule, 10 recipients per batch, 20 connections, 2,000 requests',
    requestsPerSecond: result.requests.average,
    latencyMs: { p50: result.latency.p50, p97_5: result.latency.p97_5, p99: result.latency.p99 },
    non2xx: result.non2xx,
    errors: result.errors,
    batchesStored: await prisma.batch.count(),
    emailsStored: await prisma.email.count(),
  };
}

async function main(): Promise<void> {
  await new Promise<void>((resolve) => sink.listen(SMTP_PORT, '127.0.0.1', resolve));
  const machine = {
    cpu: os.cpus()[0]?.model,
    logicalCores: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1024 ** 3),
    platform: `${os.type()} ${os.release()}`,
    node: process.version,
    sinkLatencyMs: SINK_LATENCY_MS,
  };

  const throughput = { senders: 20, emailsPerSender: 100, delayMs: 0, limitPerWindow: 10_000, windowMs: 3_600_000, concurrencyPerWorker: 10 };
  const capped = { senders: 5, emailsPerSender: 120, delayMs: 100, limitPerWindow: 30, windowMs: 10_000, concurrencyPerWorker: 10 };
  const results = {
    machine,
    runs: [
      await deliveryRun({ name: 'throughput, 1 worker', workers: 1, ...throughput }),
      await deliveryRun({ name: 'throughput, 4 workers', workers: 4, ...throughput }),
      await deliveryRun({ name: 'rate cap binding (30 per 10 s window, 100 ms gap), 4 workers', workers: 4, ...capped }),
    ],
    ingest: await apiIngestRun(),
  };

  const output = JSON.stringify(results, null, 2);
  process.stdout.write(`${output}\n`);
  mkdirSync(path.resolve(__dirname, 'results'), { recursive: true });
  writeFileSync(path.resolve(__dirname, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), output);

  sink.close();
  await prisma.$disconnect();
  await redis.quit();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
