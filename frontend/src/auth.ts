import NextAuth, { CredentialsSignin } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';

interface BackendUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  isDemo: boolean;
}

class DemoUnavailable extends CredentialsSignin {
  public override code = 'demo_unavailable';
}

class DemoRateLimited extends CredentialsSignin {
  public override code = 'demo_rate_limited';
}

export const demoLoginEnabled = process.env.DEMO_LOGIN_ENABLED === 'true';

async function backend(path: string, init: { body: unknown; headers?: Record<string, string> }): Promise<Response> {
  const backendUrl = process.env.BACKEND_API_URL;
  const internalSecret = process.env.API_INTERNAL_SECRET;
  if (!backendUrl || !internalSecret) throw new Error('The scheduler API is not configured');
  return fetch(new URL(path, backendUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-internal-secret': internalSecret, ...init.headers },
    body: JSON.stringify(init.body),
    cache: 'no-store',
    signal: AbortSignal.timeout(45_000),
  });
}

async function syncGoogleUser(user: { email: string; name?: string | null; image?: string | null }): Promise<BackendUser> {
  const response = await backend('/api/auth/sync', { body: { email: user.email, name: user.name ?? null, image: user.image ?? null } });
  if (!response.ok) throw new Error(`Unable to synchronise the signed-in user (${response.status})`);
  return ((await response.json()) as { user: BackendUser }).user;
}

/**
 * The visitor's IP, used only for the per-IP demo sign-in limit. Vercel's edge sets
 * x-real-ip and x-forwarded-for itself and drops whatever the client sent, so on
 * Vercel they cannot be spoofed. Behind any other proxy only the right-most
 * x-forwarded-for entry (appended by that proxy) can be trusted; the left-most one is
 * whatever the client claimed.
 */
function clientIp(request: Request): string {
  if (process.env.VERCEL === '1') {
    const realIp = request.headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  const hops = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);
  return hops.at(-1) ?? 'unknown';
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  trustHost: true,
  secret: process.env.AUTH_SECRET,
  session: { strategy: 'jwt', maxAge: 7 * 24 * 3_600 },
  pages: { signIn: '/login', error: '/login' },
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      authorization: { params: { prompt: 'select_account' } },
    }),
    // Shared, rate-limited demo workspace for reviewers. Its mail can only go to the
    // sandbox (enforced by the worker and by the delivery gateway).
    Credentials({
      id: 'demo',
      name: 'Demo workspace',
      credentials: {},
      async authorize(_credentials, request) {
        if (!demoLoginEnabled) throw new DemoUnavailable();
        const response = await backend('/api/auth/demo', { body: {}, headers: { 'x-client-ip': clientIp(request) } });
        if (response.status === 429) throw new DemoRateLimited();
        if (!response.ok) throw new DemoUnavailable();
        const { user } = (await response.json()) as { user: BackendUser };
        return { id: user.id, email: user.email, name: user.name, image: null, isDemo: true };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, account }) {
      if (account?.provider === 'google' && user?.email) {
        const synced = await syncGoogleUser({ email: user.email, name: user.name, image: user.image });
        token.pulsegridUserId = synced.id;
        token.isDemo = false;
      } else if (account?.provider === 'demo' && user?.id) {
        token.pulsegridUserId = user.id;
        token.isDemo = true;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user && typeof token.pulsegridUserId === 'string') {
        session.user.id = token.pulsegridUserId;
        session.user.isDemo = token.isDemo === true;
      }
      return session;
    },
    authorized({ auth: session, request }) {
      if (request.nextUrl.pathname.startsWith('/dashboard')) return Boolean(session?.user);
      return true;
    },
  },
});
