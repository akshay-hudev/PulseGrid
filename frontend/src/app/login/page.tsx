import { auth, demoLoginEnabled, signIn } from '@/auth';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';

export const metadata: Metadata = { title: 'Sign in · PulseGrid' };

const ERRORS: Record<string, string> = {
  demo_rate_limited: 'Too many demo sign-ins from your network. Please try again in an hour.',
  demo_unavailable: 'The demo workspace is unavailable right now.',
  CredentialsSignin: 'The demo workspace is unavailable right now.',
  OAuthSignin: 'Google sign-in could not start. Please try again.',
  Configuration: 'Sign-in is not configured on this deployment.',
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string; code?: string }> }) {
  const session = await auth();
  if (session?.user) redirect('/dashboard');
  const { error, code } = await searchParams;
  const message = (code && ERRORS[code]) || (error && (ERRORS[error] ?? 'Sign-in failed. Please try again.'));

  return (
    <main className="auth-page">
      <Link href="/" className="brand">PulseGrid</Link>
      <section className="auth-card" aria-labelledby="signin-title">
        <h1 id="signin-title">Sign in</h1>
        <p className="muted">Your batches and history are private to your account.</p>
        {message && <p className="form-error" role="alert">{message}</p>}
        <form
          action={async () => {
            'use server';
            await signIn('google', { redirectTo: '/dashboard' });
          }}
        >
          <button type="submit" className="button button-primary button-block">Continue with Google</button>
        </form>
        {demoLoginEnabled && (
          <>
            <div className="divider"><span>or</span></div>
            <form
              action={async () => {
                'use server';
                await signIn('demo', { redirectTo: '/dashboard' });
              }}
            >
              <button type="submit" className="button button-secondary button-block">Open the demo workspace</button>
            </form>
            <p className="hint">
              No account needed. The demo workspace is shared, limited to small batches, cleared daily,
              and its mail is captured by the Ethereal sandbox instead of being delivered.
            </p>
          </>
        )}
      </section>
    </main>
  );
}
