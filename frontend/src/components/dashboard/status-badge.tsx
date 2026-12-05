import type { EmailStatus } from '@/lib/types';
import { Ban, CheckCircle2, CircleDashed, Clock3, LoaderCircle, RotateCcw, XCircle, type LucideIcon } from 'lucide-react';

const STATUS: Record<EmailStatus, { label: string; icon: LucideIcon; tone: string; description: string }> = {
  SCHEDULED: { label: 'Scheduled', icon: CircleDashed, tone: 'neutral', description: 'Saved, waiting to be queued' },
  QUEUED: { label: 'Queued', icon: Clock3, tone: 'info', description: 'Waiting for its send time or a free rate-limit slot' },
  SENDING: { label: 'Sending', icon: LoaderCircle, tone: 'active', description: 'A worker holds the lease and is talking to SMTP' },
  RETRYING: { label: 'Retrying', icon: RotateCcw, tone: 'warn', description: 'The last attempt failed; another is scheduled' },
  SENT: { label: 'Sent', icon: CheckCircle2, tone: 'ok', description: 'Accepted by the SMTP server' },
  FAILED: { label: 'Failed', icon: XCircle, tone: 'bad', description: 'Rejected, or out of attempts' },
  CANCELLED: { label: 'Cancelled', icon: Ban, tone: 'neutral', description: 'Cancelled before it was sent' },
};

export function statusLabel(status: EmailStatus): string {
  return STATUS[status].label;
}

export function StatusBadge({ status }: { status: EmailStatus }) {
  const { label, icon: Icon, tone, description } = STATUS[status];
  return (
    <span className={`status-badge tone-${tone}`} title={description}>
      <Icon size={13} aria-hidden="true" className={status === 'SENDING' ? 'spin' : undefined} />
      {label}
    </span>
  );
}
