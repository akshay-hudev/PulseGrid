'use client';

import { ApiError, apiFetch } from '@/lib/api';
import type { BatchItem, EmailRecord, Page, SenderAccount, StatusCounts } from '@/lib/types';
import { LogOut, Plus, RefreshCw } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { signOut } from 'next-auth/react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { BatchList } from './batch-list';
import { ComposeDialog } from './compose-dialog';
import { EmailTable } from './email-table';

interface PulseDashboardProps {
  user: { name: string; email: string; image: string | null; isDemo: boolean };
  demoMaxRecipients: number;
}

type View = 'upcoming' | 'history';
const VIEWS: Array<{ id: View; label: string; path: string }> = [
  { id: 'upcoming', label: 'Upcoming', path: 'emails/scheduled' },
  { id: 'history', label: 'History', path: 'emails/history' },
];
const POLL_MS = 5_000;
const PAGE_SIZE = 25;

const METRICS: Array<{ label: string; keys: Array<keyof StatusCounts> }> = [
  { label: 'Waiting', keys: ['SCHEDULED', 'QUEUED'] },
  { label: 'Sending', keys: ['SENDING'] },
  { label: 'Retrying', keys: ['RETRYING'] },
  { label: 'Sent', keys: ['SENT'] },
  { label: 'Failed', keys: ['FAILED'] },
  { label: 'Cancelled', keys: ['CANCELLED'] },
];

export function PulseDashboard({ user, demoMaxRecipients }: PulseDashboardProps) {
  const [view, setView] = useState<View>('upcoming');
  const [emails, setEmails] = useState<Page<EmailRecord>>({ items: [], nextCursor: null });
  const [stats, setStats] = useState<StatusCounts | null>(null);
  const [batches, setBatches] = useState<BatchItem[]>([]);
  const [senders, setSenders] = useState<SenderAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  // Polling only refreshes the first page; once the user loads more we keep their place.
  const pagesLoaded = useRef(1);
  const tabRefs = useRef<Record<View, HTMLButtonElement | null>>({ upcoming: null, history: null });
  // Responses can arrive out of order (a slow poll, then a tab switch). Only the
  // most recently started request may update state.
  const latestRequest = useRef(0);

  const refresh = useCallback(async (options: { quiet?: boolean } = {}) => {
    if (!options.quiet) setLoading(true);
    setRefreshing(true);
    const requestNumber = ++latestRequest.current;
    const path = VIEWS.find((candidate) => candidate.id === view)?.path ?? 'emails/scheduled';
    try {
      const [page, statResponse, batchResponse, senderResponse] = await Promise.all([
        apiFetch<Page<EmailRecord>>(`${path}?limit=${PAGE_SIZE * pagesLoaded.current}`),
        apiFetch<{ counts: StatusCounts }>('stats'),
        apiFetch<{ items: BatchItem[] }>('batches?limit=5'),
        apiFetch<{ items: SenderAccount[] }>('senders'),
      ]);
      if (requestNumber !== latestRequest.current) return;
      setEmails(page);
      setStats(statResponse.counts);
      setBatches(batchResponse.items);
      setSenders(senderResponse.items);
      setError(null);
      setLastUpdated(new Date());
    } catch (caught) {
      if (requestNumber === latestRequest.current) {
        setError(caught instanceof ApiError ? caught.message : 'Could not reach the scheduler.');
      }
    } finally {
      if (requestNumber === latestRequest.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [view]);

  useEffect(() => {
    pagesLoaded.current = 1;
    const initial = window.setTimeout(() => void refresh(), 0);
    // Poll while the tab is visible; hidden tabs stop polling and catch up on return.
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh({ quiet: true });
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh({ quiet: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  async function loadMore(): Promise<void> {
    if (!emails.nextCursor) return;
    setLoadingMore(true);
    const path = VIEWS.find((candidate) => candidate.id === view)?.path ?? 'emails/scheduled';
    try {
      const next = await apiFetch<Page<EmailRecord>>(`${path}?limit=${PAGE_SIZE}&cursor=${emails.nextCursor}`);
      pagesLoaded.current += 1;
      setEmails((current) => ({ items: [...current.items, ...next.items], nextCursor: next.nextCursor }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load more emails.');
    } finally {
      setLoadingMore(false);
    }
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next: View = view === 'upcoming' ? 'history' : 'upcoming';
    setView(next);
    tabRefs.current[next]?.focus();
  }

  const initials = user.name.split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('').toUpperCase();

  return (
    <div className="app-shell">
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="topbar">
        <Link href="/" className="brand">PulseGrid</Link>
        {user.isDemo && <span className="demo-flag">Demo workspace · sandbox delivery only</span>}
        <div className="account">
          <span className="avatar" aria-hidden="true">
            {user.image ? <Image src={user.image} alt="" width={32} height={32} /> : initials}
          </span>
          <span className="account-text">
            <strong>{user.name}</strong>
            <small>{user.email}</small>
          </span>
          <button type="button" className="icon-button" onClick={() => void signOut({ redirectTo: '/' })} aria-label="Sign out">
            <LogOut size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main id="main" className="dashboard">
        <div className="dashboard-head">
          <div>
            <h1>Email queue</h1>
            <p className="muted">
              Each recipient is its own job. Rows update live while this tab is open.
              {user.isDemo && ' The demo workspace is shared and cleared daily.'}
            </p>
          </div>
          <button type="button" className="button button-primary" onClick={() => setComposeOpen(true)} disabled={senders.length === 0}>
            <Plus size={16} aria-hidden="true" /> New batch
          </button>
        </div>

        {notice && (
          <div className="banner banner-ok" role="status">
            <span>{notice}</span>
            <button type="button" className="link-button" onClick={() => setNotice(null)}>Dismiss</button>
          </div>
        )}
        {error && (
          <div className="banner banner-bad" role="alert">
            <span>{error}</span>
            <button type="button" className="link-button" onClick={() => void refresh()}>Try again</button>
          </div>
        )}

        <section aria-label="Totals" className="metrics">
          {METRICS.map((metric) => (
            <div key={metric.label} className="metric">
              <span>{metric.label}</span>
              <strong>{stats ? metric.keys.reduce((sum, key) => sum + (stats[key] ?? 0), 0).toLocaleString() : '–'}</strong>
            </div>
          ))}
        </section>

        <BatchList batches={batches} onChanged={() => void refresh({ quiet: true })} />

        <section className="panel" aria-label="Emails">
          <header className="panel-header">
            <div role="tablist" aria-label="Email lists" className="tabs">
              {VIEWS.map((tab) => (
                <button
                  key={tab.id}
                  ref={(element) => { tabRefs.current[tab.id] = element; }}
                  type="button"
                  role="tab"
                  id={`tab-${tab.id}`}
                  aria-selected={view === tab.id}
                  aria-controls="email-panel"
                  tabIndex={view === tab.id ? 0 : -1}
                  onClick={() => setView(tab.id)}
                  onKeyDown={onTabKey}
                  className={view === tab.id ? 'tab active' : 'tab'}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="refresh-status">
              <span aria-live="polite">{lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()}` : 'Loading…'}</span>
              <button type="button" className="icon-button" onClick={() => void refresh({ quiet: true })} disabled={refreshing} aria-label="Refresh now">
                <RefreshCw size={15} aria-hidden="true" className={refreshing ? 'spin' : undefined} />
              </button>
            </div>
          </header>
          <div id="email-panel" role="tabpanel" aria-labelledby={`tab-${view}`}>
            <EmailTable
              view={view}
              emails={emails.items}
              loading={loading}
              hasMore={Boolean(emails.nextCursor)}
              loadingMore={loadingMore}
              onLoadMore={() => void loadMore()}
              onChanged={() => void refresh({ quiet: true })}
            />
          </div>
        </section>
      </main>

      {composeOpen && (
        <ComposeDialog
          senders={senders}
          isDemo={user.isDemo}
          maxRecipients={user.isDemo ? demoMaxRecipients : 5_000}
          onClose={() => setComposeOpen(false)}
          onScheduled={(message) => {
            setComposeOpen(false);
            setNotice(message);
            if (view === 'upcoming') void refresh({ quiet: true });
            else setView('upcoming');
          }}
        />
      )}
    </div>
  );
}
