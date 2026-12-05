'use client';

import { ApiError, apiFetch } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { CANCELLABLE_STATUSES, type EmailRecord } from '@/lib/types';
import { ExternalLink, Inbox, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { StatusBadge } from './status-badge';

interface EmailTableProps {
  view: 'upcoming' | 'history';
  emails: EmailRecord[];
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onChanged: () => void;
}

function WhenCell({ email, view }: { email: EmailRecord; view: EmailTableProps['view'] }) {
  if (view === 'history') {
    return <time dateTime={email.completedAt ?? undefined}>{formatDateTime(email.completedAt)}</time>;
  }
  const deferred = email.nextAttemptAt && new Date(email.nextAttemptAt) > new Date(email.scheduledAt);
  return (
    <div className="when-cell">
      <time dateTime={email.scheduledAt}>{formatDateTime(email.scheduledAt)}</time>
      {deferred && email.nextAttemptAt && (
        <small>
          {email.status === 'RETRYING' ? 'Retry' : 'Rate limit: next slot'} {formatRelative(email.nextAttemptAt)}
        </small>
      )}
    </div>
  );
}

export function EmailTable({ view, emails, loading, hasMore, loadingMore, onLoadMore, onChanged }: EmailTableProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function cancel(email: EmailRecord): Promise<void> {
    if (!window.confirm(`Cancel the email to ${email.toEmail}? It stays in your history as cancelled.`)) return;
    setBusyId(email.id);
    setActionError(null);
    try {
      await apiFetch(`emails/${email.id}/cancel`, { method: 'POST' });
      onChanged();
    } catch (caught) {
      setActionError(caught instanceof ApiError ? caught.message : 'Could not cancel the email');
    } finally {
      setBusyId(null);
    }
  }

  if (loading) {
    return (
      <div className="table-skeleton" role="status" aria-label="Loading emails">
        {Array.from({ length: 5 }, (_, index) => <span key={index} />)}
      </div>
    );
  }

  if (emails.length === 0) {
    return (
      <div className="empty-state">
        <Inbox size={28} aria-hidden="true" />
        <h3>{view === 'upcoming' ? 'Nothing waiting to send' : 'No finished emails yet'}</h3>
        <p>
          {view === 'upcoming'
            ? 'Schedule a batch and each recipient will appear here until it is sent.'
            : 'Sent, failed and cancelled emails appear here, newest first.'}
        </p>
      </div>
    );
  }

  return (
    <div className="table-wrap">
      {actionError && <p className="inline-error" role="alert">{actionError}</p>}
      <table className="email-table">
        <caption className="sr-only">{view === 'upcoming' ? 'Emails waiting to be sent' : 'Finished emails'}</caption>
        <thead>
          <tr>
            <th scope="col">Recipient</th>
            <th scope="col">Subject</th>
            <th scope="col">{view === 'upcoming' ? 'Planned' : 'Finished'}</th>
            <th scope="col">Status</th>
            <th scope="col" className="numeric">Attempts</th>
            <th scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {emails.map((email) => (
            <tr key={email.id}>
              <td>
                <strong className="cell-primary">{email.toEmail}</strong>
                <small className="cell-secondary">from {email.fromEmail}</small>
              </td>
              <td><span className="subject-cell">{email.subject}</span></td>
              <td><WhenCell email={email} view={view} /></td>
              <td>
                <StatusBadge status={email.status} />
                {email.lastError && email.status !== 'SENT' && (
                  <details className="error-details">
                    <summary><TriangleAlert size={12} aria-hidden="true" /> Last error</summary>
                    <p>{email.lastError}</p>
                  </details>
                )}
              </td>
              <td className="numeric">{email.attemptCount}</td>
              <td>
                <div className="row-actions">
                  {email.previewUrl && (
                    <a className="button button-ghost button-small" href={email.previewUrl} target="_blank" rel="noreferrer">
                      Preview <ExternalLink size={13} aria-hidden="true" />
                      <span className="sr-only">(Ethereal, opens in a new tab)</span>
                    </a>
                  )}
                  {CANCELLABLE_STATUSES.includes(email.status) && (
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      onClick={() => void cancel(email)}
                      disabled={busyId === email.id}
                      aria-label={`Cancel email to ${email.toEmail}`}
                    >
                      {busyId === email.id ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
                      Cancel
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {hasMore && (
        <div className="load-more">
          <button type="button" className="button button-secondary" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  );
}
