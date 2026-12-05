import { auth, demoLoginEnabled } from '@/auth';
import { ArchitectureDiagram } from '@/components/site/architecture-diagram';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

const REPO = 'https://github.com/akshay-hudev/PulseGrid';

const DECISIONS = [
  {
    title: 'Rolling-window rate limit, in one Lua script',
    body: 'A fixed per-hour counter lets a sender burst to twice its limit across an hour boundary. PulseGrid keeps grant timestamps per sender and checks the last 60 minutes atomically, using Redis server time.',
    link: `${REPO}/blob/main/docs/adr/0001-rolling-window-rate-limit.md`,
  },
  {
    title: 'Retries never duplicate a batch',
    body: 'The compose form keeps one idempotency key until the batch is accepted. The same key and payload return the original batch; the same key with different content is rejected with 409.',
    link: `${REPO}/blob/main/backend/src/services/batches.ts`,
  },
  {
    title: 'At-least-once delivery, with a way to dedupe',
    body: 'A worker claims an email with a lease before sending. If it dies mid-send, the email is sent again after the lease expires, with the same Message-ID so the receiving side can drop the copy.',
    link: `${REPO}/blob/main/docs/adr/0002-at-least-once-delivery.md`,
  },
  {
    title: 'One process or many',
    body: 'The API, worker and reconciler are roles of one codebase. Docker Compose runs them separately with as many workers as you like; the free hosted demo runs all three in one process.',
    link: `${REPO}/blob/main/docs/adr/0003-single-process-free-tier.md`,
  },
];

const LIMITS = [
  'The hosted demo delivers to Ethereal, a test inbox. No email reaches a real mailbox.',
  'Delivery is at-least-once: a crash after the SMTP server accepts a message can send it twice.',
  'One Redis and one Postgres instance. If Redis loses its data, the reconciler restores the queue, but the rate limiter forgets recent sends for up to an hour.',
  'The free hosting tier sleeps when idle, so the first request after a pause can take up to a minute, and emails due while it sleeps go out when it wakes.',
];

export default async function Home() {
  const session = await auth();
  const signedIn = Boolean(session?.user);

  return (
    <div className="site">
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="site-header">
        <Link href="/" className="brand">PulseGrid</Link>
        <nav aria-label="Site">
          <a href="#how-it-works">How it works</a>
          <a href="#decisions">Design decisions</a>
          <a href={REPO}>Source</a>
          <Link href={signedIn ? '/dashboard' : '/login'} className="button button-secondary button-small">
            {signedIn ? 'Dashboard' : 'Sign in'}
          </Link>
        </nav>
      </header>

      <main id="main">
        <section className="hero">
          <p className="eyebrow">Email scheduling · queues · rate limiting</p>
          <h1>Send a list on schedule without breaking the sender&apos;s limits.</h1>
          <p className="lede">
            Upload recipients, choose a start time, a gap between emails and a cap per rolling hour. Each email becomes a
            durable job. Workers send them over SMTP without exceeding the cap, even with several workers running, and
            recover on their own when a worker or Redis fails.
          </p>
          <div className="hero-actions">
            <Link href={signedIn ? '/dashboard' : '/login'} className="button button-primary">
              {signedIn ? 'Open your dashboard' : demoLoginEnabled ? 'Try the demo workspace' : 'Sign in'} <ArrowRight size={16} aria-hidden="true" />
            </Link>
            <a href={REPO} className="button button-secondary">Read the code</a>
          </div>
          <p className="hint">The demo sends to a sandbox inbox (Ethereal). You can open each sent message from the dashboard.</p>
        </section>

        <section id="how-it-works" className="section" aria-labelledby="how-title">
          <h2 id="how-title">How a batch moves through the system</h2>
          <ArchitectureDiagram />
        </section>

        <section id="decisions" className="section" aria-labelledby="decisions-title">
          <h2 id="decisions-title">Design decisions</h2>
          <div className="card-grid">
            {DECISIONS.map((decision) => (
              <article key={decision.title} className="card">
                <h3>{decision.title}</h3>
                <p>{decision.body}</p>
                <a href={decision.link}>Read more</a>
              </article>
            ))}
          </div>
        </section>

        <section className="section" aria-labelledby="measured-title">
          <h2 id="measured-title">Measured, not estimated</h2>
          <p className="lede">
            A load test runs the real API and worker processes against Postgres, Redis and a recording SMTP sink. On a
            laptop, one worker process delivered 109-118 emails per second and four delivered 213-261. Across every
            scenario of three runs, including four workers competing for a binding cap, the recorded grants broke the
            rolling-window cap or the minimum gap zero times.
          </p>
          <a href={`${REPO}/blob/main/docs/PERFORMANCE.md`}>Method, machine and all results</a>
        </section>

        <section className="section" aria-labelledby="limits-title">
          <h2 id="limits-title">Known limits</h2>
          <ul className="limits">
            {LIMITS.map((limit) => <li key={limit}>{limit}</li>)}
          </ul>
        </section>
      </main>

      <footer className="site-footer">
        <p>PulseGrid started as a take-home exercise and has been extended since. Built by H M Akshay.</p>
        <a href={REPO}>github.com/akshay-hudev/PulseGrid</a>
      </footer>
    </div>
  );
}
