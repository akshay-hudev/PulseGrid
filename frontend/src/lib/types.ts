export type EmailStatus = 'SCHEDULED' | 'QUEUED' | 'SENDING' | 'RETRYING' | 'SENT' | 'FAILED' | 'CANCELLED';

export const OPEN_STATUSES: readonly EmailStatus[] = ['SCHEDULED', 'QUEUED', 'SENDING', 'RETRYING'];
export const CANCELLABLE_STATUSES: readonly EmailStatus[] = ['SCHEDULED', 'QUEUED', 'RETRYING'];

export interface EmailRecord {
  id: string;
  batchId: string;
  toEmail: string;
  fromEmail: string;
  subject: string;
  status: EmailStatus;
  scheduledAt: string;
  nextAttemptAt: string | null;
  sentAt: string | null;
  completedAt: string | null;
  attemptCount: number;
  lastError: string | null;
  previewUrl: string | null;
}

export interface SenderAccount {
  id: string;
  email: string;
  displayName: string | null;
  hourlyLimit: number;
  minDelayMs: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface BatchItem {
  id: string;
  subject: string;
  recipientCount: number;
  startAt: string;
  hourlyLimit: number;
  delayBetweenEmailsMs: number;
  createdAt: string;
  counts: Partial<Record<EmailStatus, number>>;
}

export type StatusCounts = Record<EmailStatus, number>;
