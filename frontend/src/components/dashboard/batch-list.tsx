'use client';

import { ApiError, apiFetch } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import type { BatchItem, EmailStatus } from '@/lib/types';
import { useState } from 'react';

const SEGMENTS: Array<{ status: EmailStatus; className: string; label: string }> = [
  { status: 'SENT', className: 'seg-ok', label: 'sent' },
  { status: 'FAILED', className: 'seg-bad', label: 'failed' },
  { status: 'CANCELLED', className: 'seg-neutral', label: 'cancelled' },
  { status: 'SENDING', className: 'seg-active', label: 'sending' },
  { status: 'RETRYING', className: 'seg-warn', label: 'retrying' },
];

export function BatchList({ batches, onChanged }: { batches: BatchItem[]; onChanged: () => void }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function cancelRemaining(batch: BatchItem): Promise<void> {
    if (!window.confirm(`Cancel every email in “${batch.subject}” that has not been sent yet?`)) return;
    setBusyId(batch.id);
    setMessage(null);
    try {
      const result = await apiFetch<{ cancelled: number }>(`batches/${batch.id}/cancel`, { method: 'POST' });
      setMessage(`Cancelled ${result.cancelled} email${result.cancelled === 1 ? '' : 's'} from “${batch.subject}”.`);
      onChanged();
    } catch (caught) {
      setMessage(caught instanceof ApiError ? caught.message : 'Could not cancel the batch');
    } finally {
      setBusyId(null);
    }
  }

  if (batches.length === 0) return null;

  return (
    <section className="panel" aria-labelledby="batches-title">
      <header className="panel-header">
        <h2 id="batches-title">Recent batches</h2>
      </header>
      {message && <p className="panel-note" role="status">{message}</p>}
      <ul className="batch-list">
        {batches.map((batch) => {
          const counts = batch.counts;
          const pending = (counts.SCHEDULED ?? 0) + (counts.QUEUED ?? 0) + (counts.RETRYING ?? 0);
          const done = (counts.SENT ?? 0) + (counts.FAILED ?? 0) + (counts.CANCELLED ?? 0);
          return (
            <li key={batch.id} className="batch-item">
              <div className="batch-head">
                <div>
                  <strong>{batch.subject}</strong>
                  <small>
                    {batch.recipientCount} recipient{batch.recipientCount === 1 ? '' : 's'} · from {formatDateTime(batch.startAt)} ·{' '}
                    {batch.hourlyLimit}/hour, {Math.round(batch.delayBetweenEmailsMs / 1_000)} s apart
                  </small>
                </div>
                {pending > 0 && (
                  <button
                    type="button"
                    className="button button-ghost button-small"
                    onClick={() => void cancelRemaining(batch)}
                    disabled={busyId === batch.id}
                  >
                    Cancel {pending} pending
                  </button>
                )}
              </div>
              <div
                className="progress"
                role="img"
                aria-label={`${done} of ${batch.recipientCount} finished: ${SEGMENTS.map((s) => `${counts[s.status] ?? 0} ${s.label}`).join(', ')}, ${pending} waiting`}
              >
                {SEGMENTS.map(({ status, className }) =>
                  counts[status] ? (
                    <span key={status} className={className} style={{ width: `${((counts[status] ?? 0) / batch.recipientCount) * 100}%` }} />
                  ) : null,
                )}
              </div>
              <p className="batch-counts">
                <span>{counts.SENT ?? 0} sent</span>
                {counts.FAILED ? <span>{counts.FAILED} failed</span> : null}
                {counts.CANCELLED ? <span>{counts.CANCELLED} cancelled</span> : null}
                <span>{pending + (counts.SENDING ?? 0)} waiting</span>
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
