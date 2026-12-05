import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from '../config/env';

export interface OutgoingEmail {
  emailId: string;
  /**
   * RFC 5322 Message-ID. Derived from the email id, so a resend after a crash
   * carries the same Message-ID and downstream systems can drop the duplicate.
   */
  messageId: string;
  from: { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** When true the transport must refuse unless it delivers to a sandbox. */
  sandboxOnly: boolean;
}

export interface DeliveryResult {
  providerMessageId: string;
  previewUrl: string | null;
}

/** The provider rejected the message for a reason a retry will not fix. */
export class PermanentDeliveryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PermanentDeliveryError';
  }
}

export interface DeliveryTransport {
  readonly name: string;
  /** True when no message can reach a real inbox (Ethereal or a local sink). */
  readonly sandbox: boolean;
  send(email: OutgoingEmail): Promise<DeliveryResult>;
  close(): Promise<void>;
}

export const ETHEREAL_HOST = 'smtp.ethereal.email';

export function messageIdFor(emailId: string): string {
  return `<${emailId}@pulsegrid.mail>`;
}

function smtpResponseCode(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'responseCode' in error) {
    const code = (error as { responseCode?: unknown }).responseCode;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

export class SmtpTransport implements DeliveryTransport {
  public readonly name = 'smtp';
  public readonly sandbox: boolean;
  private readonly transporter: Transporter;

  public constructor(options: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    timeoutMs: number;
    maxConnections: number;
    sandbox: boolean;
  }) {
    this.sandbox = options.sandbox;
    this.transporter = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      ...(options.user ? { auth: { user: options.user, pass: options.pass ?? '' } } : {}),
      pool: true,
      maxConnections: options.maxConnections,
      connectionTimeout: options.timeoutMs,
      greetingTimeout: options.timeoutMs,
      socketTimeout: options.timeoutMs,
      // Local sinks run without TLS; Ethereal negotiates STARTTLS on 587.
      ignoreTLS: !options.secure && options.host !== ETHEREAL_HOST,
    });
  }

  public async send(email: OutgoingEmail): Promise<DeliveryResult> {
    if (email.sandboxOnly && !this.sandbox) {
      throw new PermanentDeliveryError('Refusing to deliver: this email may only go to the sandbox transport');
    }
    try {
      const info = await this.transporter.sendMail({
        messageId: email.messageId,
        from: email.from,
        to: email.to,
        subject: email.subject,
        text: email.text,
        ...(email.html ? { html: email.html } : {}),
        headers: { 'X-PulseGrid-Email-Id': email.emailId },
      });
      const rejected = (info.rejected as unknown[]).length;
      if (rejected > 0 || (info.accepted as unknown[]).length === 0) {
        throw new PermanentDeliveryError(`SMTP server rejected recipient ${email.to}`);
      }
      const preview = nodemailer.getTestMessageUrl(info);
      return {
        providerMessageId: String(info.messageId ?? email.messageId),
        previewUrl: typeof preview === 'string' ? preview : null,
      };
    } catch (error) {
      const code = smtpResponseCode(error);
      // 5xx SMTP replies are permanent failures; 4xx and network errors are retried.
      if (error instanceof PermanentDeliveryError) throw error;
      if (code !== undefined && code >= 500) {
        throw new PermanentDeliveryError(`SMTP ${code}: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
  }

  public close(): Promise<void> {
    this.transporter.close();
    return Promise.resolve();
  }
}

/**
 * Posts the message to the Next.js delivery route, which owns the SMTP credentials.
 * Used where the worker's host blocks outbound SMTP ports.
 */
export class HttpGatewayTransport implements DeliveryTransport {
  public readonly name = 'http-gateway';
  /** The gateway only talks to Ethereal unless explicitly reconfigured, and it enforces sandboxOnly itself. */
  public readonly sandbox = true;

  public constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly timeoutMs: number,
  ) {}

  public async send(email: OutgoingEmail): Promise<DeliveryResult> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-internal-secret': this.secret },
      body: JSON.stringify({
        emailId: email.emailId,
        messageId: email.messageId,
        fromName: email.from.name,
        fromEmail: email.from.address,
        toEmail: email.to,
        subject: email.subject,
        textBody: email.text,
        ...(email.html ? { htmlBody: email.html } : {}),
        sandboxOnly: email.sandboxOnly,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await response.json().catch(() => null)) as {
      messageId?: unknown;
      previewUrl?: unknown;
      error?: unknown;
    } | null;

    if (!response.ok) {
      const detail =
        body && typeof body.error === 'object' && body.error !== null && 'message' in body.error
          ? String(body.error.message)
          : `HTTP ${response.status}`;
      // Client errors (bad payload, sandbox refusal) will fail the same way again.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new PermanentDeliveryError(`Gateway rejected delivery: ${detail}`);
      }
      throw new Error(`Gateway delivery failed: ${detail}`);
    }
    if (typeof body?.messageId !== 'string' || (body.previewUrl !== null && typeof body.previewUrl !== 'string')) {
      throw new Error('Gateway returned an invalid response');
    }
    return { providerMessageId: body.messageId, previewUrl: body.previewUrl };
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}

export function createTransport(config: Config): DeliveryTransport {
  if (config.DELIVERY_TRANSPORT === 'http-gateway') {
    if (!config.SMTP_GATEWAY_URL) throw new Error('SMTP_GATEWAY_URL is required');
    return new HttpGatewayTransport(config.SMTP_GATEWAY_URL, config.API_INTERNAL_SECRET, config.DELIVERY_TIMEOUT_MS);
  }
  if (!config.SMTP_HOST) throw new Error('SMTP_HOST is required');
  // In production, DELIVERY_MODE=sandbox is only accepted with the Ethereal host (see config/env.ts),
  // so "sandbox" here always means a mailbox nobody outside the project can read.
  const sandbox = config.DELIVERY_MODE === 'sandbox' || config.SMTP_HOST === ETHEREAL_HOST;
  return new SmtpTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    user: config.SMTP_USER,
    pass: config.SMTP_PASS,
    timeoutMs: config.DELIVERY_TIMEOUT_MS,
    maxConnections: Math.min(config.WORKER_CONCURRENCY, 20),
    sandbox,
  });
}
