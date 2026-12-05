const STEPS = [
  {
    title: 'Next.js',
    detail: 'Google or demo sign-in (Auth.js). A server-side proxy adds the service secret and the user id; the browser never talks to the API directly.',
  },
  {
    title: 'Express API',
    detail: 'Validates the batch, then writes one Batch row and one Email row per recipient in a single transaction. The Idempotency-Key is unique per user.',
  },
  {
    title: 'PostgreSQL',
    detail: 'Source of truth for every email and its status. Constraints enforce the status rules.',
  },
  {
    title: 'Redis + BullMQ',
    detail: 'One delayed job per email, keyed by the email id, so enqueueing twice is harmless.',
  },
  {
    title: 'Workers (1..N)',
    detail: 'Ask the Lua allocator for a send slot, claim the row with a lease, send over SMTP, record the outcome.',
  },
  {
    title: 'SMTP sandbox',
    detail: 'Ethereal in the hosted demo, Mailpit locally. Both capture mail instead of delivering it.',
  },
];

/** A static, screen-reader friendly picture of the send path. No animation on purpose. */
export function ArchitectureDiagram() {
  return (
    <figure className="architecture" aria-labelledby="architecture-caption">
      <ol className="architecture-flow">
        {STEPS.map((step, index) => (
          <li key={step.title} className="architecture-node">
            <span className="node-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <h3>{step.title}</h3>
            <p>{step.detail}</p>
          </li>
        ))}
      </ol>
      <div className="architecture-side">
        <div className="architecture-node side-node">
          <h3>Rate allocator (Lua in Redis)</h3>
          <p>
            Per sender: a sorted set of grant times. One script checks the rolling-hour cap and the minimum gap
            using Redis time, so workers on different machines cannot over-grant. Denied jobs get distinct future
            slots instead of one shared retry time.
          </p>
        </div>
        <div className="architecture-node side-node">
          <h3>Reconciler</h3>
          <p>
            Every minute it compares open Postgres rows with BullMQ and re-enqueues anything missing, including
            rows whose worker died mid-send. Losing Redis data delays mail; it does not lose it.
          </p>
        </div>
      </div>
      <figcaption id="architecture-caption">
        The path of one email. Steps 1 to 4 happen when you submit a batch; steps 5 and 6 happen at each email&apos;s send time.
      </figcaption>
    </figure>
  );
}
