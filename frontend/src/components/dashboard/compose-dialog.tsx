'use client';

import { ApiError, apiFetch } from '@/lib/api';
import { formatDateTime, toLocalInputValue } from '@/lib/format';
import { MAX_FILE_BYTES, parseRecipients } from '@/lib/recipients';
import { formatDuration, previewSchedule } from '@/lib/schedule-preview';
import type { SenderAccount } from '@/lib/types';
import { FileUp, Send, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';

interface ComposeDialogProps {
  senders: SenderAccount[];
  maxRecipients: number;
  isDemo: boolean;
  onClose: () => void;
  onScheduled: (message: string) => void;
}

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'error'; message: string; retrySafe: boolean };

function newKey(): string {
  return crypto.randomUUID();
}

export function ComposeDialog({ senders, maxRecipients, isDemo, onClose, onScheduled }: ComposeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [senderId, setSenderId] = useState(senders[0]?.id ?? '');
  const sender = senders.find((candidate) => candidate.id === senderId);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [recipientText, setRecipientText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [startTime, setStartTime] = useState(() => toLocalInputValue(new Date(Date.now() + 2 * 60_000)));
  const [delaySeconds, setDelaySeconds] = useState(() => Math.round((senders[0]?.minDelayMs ?? 2_000) / 1_000));
  const [hourlyLimit, setHourlyLimit] = useState(senders[0]?.hourlyLimit ?? 200);
  const [state, setState] = useState<SubmitState>({ kind: 'idle' });
  // One idempotency key per compose session. Retries after a timeout or a 5xx reuse
  // it, so a request that actually succeeded is never scheduled twice. It is only
  // replaced after a response that proves nothing was created (validation errors).
  const idempotencyKey = useRef<string>(newKey());

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const report = useMemo(() => parseRecipients(recipientText, maxRecipients), [recipientText, maxRecipients]);
  const startAt = useMemo(() => new Date(startTime), [startTime]);
  const preview = useMemo(
    () => previewSchedule({ startAt, recipientCount: report.valid.length, delayBetweenEmailsMs: delaySeconds * 1_000, hourlyLimit }),
    [startAt, report.valid.length, delaySeconds, hourlyLimit],
  );

  async function readFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setFileError(`${file.name} is larger than 1 MB.`);
      return;
    }
    setFileError(null);
    setFileName(file.name);
    setRecipientText(await file.text());
  }

  const problems: string[] = [];
  if (!senderId) problems.push('Choose a sender.');
  if (report.valid.length === 0) problems.push('Add at least one valid recipient.');
  if (report.truncated) problems.push(`Only the first ${maxRecipients} recipients can be scheduled in one batch.`);
  if (Number.isNaN(startAt.getTime())) problems.push('Pick a start time.');

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (problems.length > 0 || state.kind === 'submitting') return;
    setState({ kind: 'submitting' });
    try {
      const result = await apiFetch<{ batch: { recipientCount: number }; replayed: boolean }>('schedule', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey.current },
        body: JSON.stringify({
          senderAccountId: senderId,
          recipients: report.valid,
          subject,
          body,
          startTime: startAt.toISOString(),
          delayBetweenEmailsMs: delaySeconds * 1_000,
          hourlyLimit,
        }),
      });
      onScheduled(
        result.replayed
          ? 'That batch was already scheduled by your earlier attempt; nothing was duplicated.'
          : `Scheduled ${result.batch.recipientCount} email${result.batch.recipientCount === 1 ? '' : 's'}.`,
      );
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'IDEMPOTENCY_KEY_REUSED') {
        setState({
          kind: 'error',
          retrySafe: false,
          message: 'An earlier attempt of this form already created a batch, and the form has changed since. Close this dialog to see it, or submit again to create a separate batch.',
        });
        idempotencyKey.current = newKey();
        return;
      }
      if (caught instanceof ApiError && caught.definitelyRejected) {
        idempotencyKey.current = newKey();
        setState({ kind: 'error', retrySafe: false, message: caught.message });
        return;
      }
      setState({
        kind: 'error',
        retrySafe: true,
        message: `${caught instanceof Error ? caught.message : 'The request failed.'} Retrying is safe: it reuses the same idempotency key, so the batch cannot be created twice.`,
      });
    }
  }

  return (
    <dialog ref={dialogRef} className="compose-dialog" aria-labelledby={`${ids}-title`} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)} noValidate={false}>
        <header className="dialog-header">
          <div>
            <p className="eyebrow">New batch</p>
            <h2 id={`${ids}-title`}>Schedule emails</h2>
          </div>
          <button type="button" className="icon-button" onClick={() => dialogRef.current?.close()} aria-label="Close">
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="dialog-body">
          <div className="compose-fields">
            <label className="field">
              <span>Sender</span>
              <select value={senderId} onChange={(event) => {
                const next = senders.find((candidate) => candidate.id === event.target.value);
                setSenderId(event.target.value);
                if (next) {
                  setHourlyLimit(next.hourlyLimit);
                  setDelaySeconds(Math.round(next.minDelayMs / 1_000));
                }
              }} required>
                {senders.map((option) => (
                  <option key={option.id} value={option.id}>{option.displayName ? `${option.displayName} <${option.email}>` : option.email}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Subject</span>
              <input value={subject} onChange={(event) => setSubject(event.target.value)} maxLength={998} required />
            </label>
            <label className="field">
              <span>Message</span>
              <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={6} maxLength={50_000} required />
            </label>

            <fieldset className="field">
              <legend>Recipients</legend>
              <div className="recipient-input">
                <textarea
                  aria-describedby={`${ids}-recipients-hint`}
                  value={recipientText}
                  onChange={(event) => {
                    setRecipientText(event.target.value);
                    setFileName(null);
                  }}
                  rows={4}
                  placeholder={'ana@example.com, ben@example.com\nor upload a CSV with an "email" column'}
                />
                <label className="button button-secondary file-button">
                  <FileUp size={15} aria-hidden="true" /> Upload CSV or TXT
                  <input type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only" onChange={(event) => void readFile(event)} />
                </label>
              </div>
              <p id={`${ids}-recipients-hint`} className="hint">
                {fileName ? `Loaded ${fileName}. ` : ''}Up to {maxRecipients.toLocaleString()} unique addresses, 1 MB per file.
                {isDemo ? ' Demo mail is captured by the sandbox and never delivered.' : ''}
              </p>
              {fileError && <p className="inline-error" role="alert">{fileError}</p>}
            </fieldset>
          </div>

          <aside className="compose-side">
            <fieldset className="field-group">
              <legend>Timing</legend>
              <label className="field">
                <span>Start</span>
                <input type="datetime-local" value={startTime} onChange={(event) => setStartTime(event.target.value)} required />
              </label>
              <label className="field">
                <span>Gap between emails (seconds)</span>
                <input type="number" min={0} max={3_600} value={delaySeconds} onChange={(event) => setDelaySeconds(Math.max(0, Math.min(3_600, Number(event.target.value) || 0)))} required />
              </label>
              <label className="field">
                <span>Maximum per rolling hour</span>
                <input type="number" min={1} max={10_000} value={hourlyLimit} onChange={(event) => setHourlyLimit(Math.max(1, Math.min(10_000, Number(event.target.value) || 1)))} required />
              </label>
            </fieldset>

            <section className="preview" aria-live="polite" aria-labelledby={`${ids}-preview`}>
              <h3 id={`${ids}-preview`}>Preview</h3>
              <dl>
                <div><dt>Valid recipients</dt><dd>{report.valid.length}</dd></div>
                <div><dt>Duplicates removed</dt><dd>{report.duplicates}</dd></div>
                <div><dt>Invalid</dt><dd className={report.invalid.length ? 'text-bad' : undefined}>{report.invalid.length}</dd></div>
                {preview && (
                  <>
                    <div><dt>First send</dt><dd>{formatDateTime(preview.firstSendAt)}</dd></div>
                    <div><dt>Earliest finish</dt><dd>{formatDateTime(preview.earliestFinishAt)}</dd></div>
                  </>
                )}
              </dl>
              {preview?.capDelaysBatch && (
                <p className="hint">
                  The hourly cap stretches this batch by {formatDuration(preview.earliestFinishAt.getTime() - preview.lastPlannedAt.getTime())}.
                  Other batches from {sender?.email ?? 'this sender'} share the cap.
                </p>
              )}
              {report.invalid.length > 0 && (
                <details className="invalid-list">
                  <summary>Show invalid entries (they will be skipped)</summary>
                  <ul>{report.invalid.slice(0, 20).map((value, index) => <li key={`${value}-${index}`}><code>{value}</code></li>)}</ul>
                </details>
              )}
              {report.valid.length > 0 && (
                <p className="hint">First: {report.valid.slice(0, 3).join(', ')}{report.valid.length > 3 ? ` and ${report.valid.length - 3} more` : ''}</p>
              )}
            </section>
          </aside>
        </div>

        {state.kind === 'error' && <p className="form-error" role="alert">{state.message}</p>}
        <footer className="dialog-footer">
          {problems.length > 0 && <p className="hint">{problems[0]}</p>}
          <button type="button" className="button button-secondary" onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="button button-primary" disabled={problems.length > 0 || state.kind === 'submitting'}>
            <Send size={15} aria-hidden="true" />
            {state.kind === 'submitting' ? 'Scheduling…' : state.kind === 'error' && state.retrySafe ? 'Retry' : `Schedule ${report.valid.length || ''}`.trim()}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
