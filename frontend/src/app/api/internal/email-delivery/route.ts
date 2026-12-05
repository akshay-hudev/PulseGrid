import { timingSafeEqual } from 'node:crypto';
import nodemailer, { getTestMessageUrl } from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type SMTPPool from 'nodemailer/lib/smtp-pool';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { z } from 'zod';

/**
 * SMTP gateway for the worker. Some hosts block outbound SMTP ports, so the worker
 * can POST here instead (DELIVERY_TRANSPORT=http-gateway) and this route talks SMTP.
 *
 * It only ever sends through Ethereal, a capture-only SMTP service: messages are
 * stored for preview and never delivered to the recipient. Any other host is
 * refused unless SMTP_GATEWAY_ALLOW_LIVE=true, and requests marked sandboxOnly
 * (demo accounts) are always refused on a non-Ethereal host.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

const ETHEREAL_HOST = 'smtp.ethereal.email';

const deliverySchema = z
  .object({
    emailId: z.uuid(),
    messageId: z.string().regex(/^<[^<>\s]+@[^<>\s]+>$/).max(200),
    fromEmail: z.email().max(320),
    fromName: z.string().min(1).max(200),
    toEmail: z.email().max(320),
    subject: z.string().min(1).max(998),
    textBody: z.string().min(1).max(50_000),
    htmlBody: z.string().min(1).max(200_000).optional(),
    sandboxOnly: z.boolean(),
  })
  .strict();

let transporter: Transporter<SMTPPool.SentMessageInfo, SMTPPool.Options> | undefined;

function error(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function secretsMatch(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function smtpSettings(): { host: string; options: SMTPPool.Options; envelopeFrom: string } | null {
  const host = process.env.ETHEREAL_SMTP_HOST ?? ETHEREAL_HOST;
  const port = Number(process.env.ETHEREAL_SMTP_PORT ?? '587');
  const user = process.env.ETHEREAL_SMTP_USER;
  const pass = process.env.ETHEREAL_SMTP_PASS;
  if (!user || !pass || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return {
    host,
    envelopeFrom: user,
    options: {
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      pool: true,
      maxConnections: 2,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    },
  };
}

export async function POST(request: Request): Promise<Response> {
  if (!secretsMatch(request.headers.get('x-api-internal-secret'), process.env.API_INTERNAL_SECRET)) {
    return error(401, 'UNAUTHENTICATED', 'Unauthorized');
  }

  const parsed = deliverySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return error(400, 'VALIDATION_FAILED', 'Invalid delivery payload');
  const delivery = parsed.data;

  const settings = smtpSettings();
  if (!settings) return error(503, 'SERVICE_UNAVAILABLE', 'SMTP gateway is not configured');

  const isSandboxHost = settings.host === ETHEREAL_HOST;
  if (!isSandboxHost && (delivery.sandboxOnly || process.env.SMTP_GATEWAY_ALLOW_LIVE !== 'true')) {
    return error(403, 'FORBIDDEN', 'This gateway only delivers to the Ethereal sandbox');
  }

  try {
    transporter ??= nodemailer.createTransport(settings.options);
    const info = await transporter.sendMail({
      messageId: delivery.messageId,
      envelope: { from: settings.envelopeFrom, to: delivery.toEmail },
      from: { name: delivery.fromName, address: delivery.fromEmail },
      to: delivery.toEmail,
      subject: delivery.subject,
      text: delivery.textBody,
      ...(delivery.htmlBody ? { html: delivery.htmlBody } : {}),
      headers: { 'X-PulseGrid-Email-Id': delivery.emailId },
    });
    if (info.accepted.length === 0 || info.rejected.length > 0) {
      return error(422, 'REJECTED', `SMTP rejected recipient ${delivery.toEmail}`);
    }
    return Response.json({
      messageId: info.messageId,
      previewUrl: getTestMessageUrl(info as unknown as SMTPTransport.SentMessageInfo) || null,
    });
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    const responseCode = (caught as { responseCode?: unknown }).responseCode;
    console.error('gateway delivery failed', { emailId: delivery.emailId, error: message });
    // 5xx SMTP replies are permanent: answer 422 so the worker does not retry them.
    if (typeof responseCode === 'number' && responseCode >= 500) {
      return error(422, 'REJECTED', `SMTP ${responseCode}: ${message.slice(0, 300)}`);
    }
    return error(502, 'UPSTREAM_ERROR', `SMTP delivery failed: ${message.slice(0, 300)}`);
  }
}
