import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { auth } from '@/auth';

/**
 * Server-side bridge from the browser to the scheduler API. The browser never sees
 * API_INTERNAL_SECRET; this route checks the Auth.js session, allow-lists the
 * routes a user may call, and forwards with the signed-in user's id.
 */

// The upstream timeout is 45 s (free-tier cold starts), so allow the function 60 s.
export const maxDuration = 60;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROUTES: Record<'GET' | 'POST', RegExp[]> = {
  GET: [/^senders$/, /^emails\/scheduled$/, /^emails\/history$/, /^stats$/, /^batches$/],
  POST: [/^schedule$/, new RegExp(`^emails/${UUID}/cancel$`, 'i'), new RegExp(`^batches/${UUID}/cancel$`, 'i')],
};
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'x-request-id', 'idempotency-replayed', 'ratelimit', 'ratelimit-policy', 'retry-after'];

interface RouteContext {
  params: Promise<{ path: string[] }>;
}

function error(status: number, code: string, message: string, requestId: string): Response {
  return Response.json({ error: { code, message, requestId } }, { status, headers: { 'x-request-id': requestId } });
}

async function forward(request: NextRequest, context: RouteContext): Promise<Response> {
  const requestId = randomUUID();
  const session = await auth();
  if (!session?.user?.id) return error(401, 'UNAUTHENTICATED', 'Sign in to continue', requestId);

  const method = request.method as 'GET' | 'POST';
  const route = (await context.params).path.join('/');
  if (!ROUTES[method]?.some((pattern) => pattern.test(route))) {
    return error(404, 'NOT_FOUND', 'Not found', requestId);
  }

  const backendUrl = process.env.BACKEND_API_URL;
  const internalSecret = process.env.API_INTERNAL_SECRET;
  if (!backendUrl || !internalSecret) {
    return error(503, 'SERVICE_UNAVAILABLE', 'The scheduler API is not configured', requestId);
  }

  const target = new URL(`/api/${route}`, backendUrl);
  target.search = request.nextUrl.search;
  const idempotencyKey = request.headers.get('idempotency-key');

  try {
    const upstream = await fetch(target, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-api-internal-secret': internalSecret,
        'x-user-id': session.user.id,
        'x-request-id': requestId,
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: method === 'POST' ? await request.text() : undefined,
      cache: 'no-store',
      // Free-tier backends cold-start slowly; give them time, but not forever.
      signal: AbortSignal.timeout(45_000),
    });
    const headers = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return error(503, 'SERVICE_UNAVAILABLE', 'The scheduler API did not respond. Your request may still complete; retrying is safe.', requestId);
  }
}

export const GET = forward;
export const POST = forward;
