import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env';
import type { EmailFailureType } from '../../db/schema';
import { AppError } from '../../utils/app-error';

export interface OutgoingMailMessage {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments: Array<{
    filename: string;
    content: Buffer;
    contentType: string;
    cid?: string;
    contentDisposition?: 'attachment' | 'inline';
  }>;
}

export interface MailTransportSendResult {
  messageId?: string;
  accepted?: unknown[];
  rejected?: unknown[];
}

export interface MailTransportLike {
  sendMail(message: OutgoingMailMessage): Promise<MailTransportSendResult>;
}

export interface ClassifiedSmtpError {
  failureType: EmailFailureType;
  retryable: boolean;
  isRateLimited: boolean;
  isTlsError: boolean;
  smtpResponseCode: number | null;
  message: string;
}

let transportOverride: (() => MailTransportLike) | null = null;
let cachedTransport: Transporter | null = null;
let cachedTransportKey = '';

export function setMailTransportOverride(factory: (() => MailTransportLike) | null): void {
  transportOverride = factory;
}

function parseSmtpFromConfig(): { email: string; name: string } {
  const explicitEmail = env.SMTP_FROM_EMAIL.trim();
  const explicitName = env.SMTP_FROM_NAME.trim();
  if (explicitEmail) {
    return { email: explicitEmail, name: explicitName };
  }
  const rawFrom = env.SMTP_FROM.trim();
  if (rawFrom) {
    const match = /^"?([^"<]*?)"?\s*<([^>]+)>$/.exec(rawFrom);
    if (match) {
      return { email: match[2].trim(), name: match[1].trim() || explicitName };
    }
    return { email: rawFrom, name: explicitName };
  }
  return { email: env.SMTP_USER.trim(), name: explicitName };
}

export function getSenderScope(): string {
  const identity = (parseSmtpFromConfig().email || env.SMTP_USER || 'default').trim().toLowerCase();
  return identity || 'default';
}

export function isSmtpConfigured(): boolean {
  if (transportOverride) return true;
  const from = parseSmtpFromConfig();
  return Boolean(env.SMTP_HOST && (from.email || env.SMTP_USER));
}

export function assertSmtpConfigured(): void {
  if (!isSmtpConfigured()) {
    throw new AppError(503, 'SMTP_NOT_CONFIGURED', 'SMTP sending is not configured on the server');
  }
}

export function formatFromHeader(): string {
  const { email, name } = parseSmtpFromConfig();
  if (!name) return email;
  const safeName = name.replace(/["\r\n]/g, '');
  return `"${safeName}" <${email}>`;
}

export function getMailTransport(): MailTransportLike {
  if (transportOverride) return transportOverride();
  assertSmtpConfigured();

  const key = `${env.SMTP_HOST}:${env.SMTP_PORT}:${env.SMTP_SECURE}:${env.SMTP_TLS_REJECT_UNAUTHORIZED}:${env.SMTP_USER}:${env.MAIL_MAX_CONNECTIONS}`;
  if (!cachedTransport || cachedTransportKey !== key) {
    cachedTransport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      pool: true,
      maxConnections: env.MAIL_MAX_CONNECTIONS,
      maxMessages: Infinity,
      requireTLS: !env.SMTP_SECURE && env.SMTP_PORT === 587,
      tls: {
        rejectUnauthorized: env.SMTP_TLS_REJECT_UNAUTHORIZED,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } } : {}),
    });
    cachedTransportKey = key;
  }
  return cachedTransport as unknown as MailTransportLike;
}

export function classifySmtpError(err: unknown): ClassifiedSmtpError {
  const e = (err ?? {}) as {
    code?: string;
    responseCode?: number;
    command?: string;
    message?: string;
    afterSubmission?: boolean;
  };
  const code = (e.code ?? '').toUpperCase();
  const responseCode = typeof e.responseCode === 'number' ? e.responseCode : 0;
  const smtpResponseCode = responseCode > 0 ? responseCode : null;
  const command = (e.command ?? '').toUpperCase();
  const rawMessage = typeof e.message === 'string' && e.message.trim() ? e.message.trim() : 'SMTP submission failed';
  // Never surface credentials in error strings
  const message = rawMessage.slice(0, 500);

  if (
    code === 'SELF_SIGNED_CERT_IN_CHAIN'
    || code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
    || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    || code === 'CERT_HAS_EXPIRED'
    || code === 'ERR_TLS_CERT_ALTNAME_INVALID'
    || /self[- ]signed certificate|certificate chain|unable to verify the first certificate/i.test(message)
  ) {
    return {
      failureType: 'AUTHENTICATION',
      retryable: false,
      isRateLimited: false,
      isTlsError: true,
      smtpResponseCode,
      message,
    };
  }

  if (
    code === 'EAUTH'
    || responseCode === 534
    || responseCode === 535
    || /invalid login|authentication failed|username and password not accepted|badcredentials/i.test(message)
  ) {
    return {
      failureType: 'AUTHENTICATION',
      retryable: false,
      isRateLimited: false,
      isTlsError: false,
      smtpResponseCode,
      message,
    };
  }

  if (responseCode === 429 || /rate limit|too many requests|too many messages|throttl/i.test(message)) {
    return {
      failureType: 'TEMPORARY',
      retryable: true,
      isRateLimited: true,
      isTlsError: false,
      smtpResponseCode,
      message,
    };
  }

  // Connection loss or timeout after DATA submission (or ambiguous socket drop with no pre-DATA command) may mean SMTP already accepted the message.
  const isSocketDrop = code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'ESOCKET';
  const isPreDataCommand = command === 'CONN' || command === 'GREETING' || command === 'EHLO' || command === 'HELO'
    || command === 'STARTTLS' || command === 'AUTH' || command === 'MAIL' || command === 'RCPT';
  if (
    e.afterSubmission === true
    || ((command === 'DATA' || command === 'DATA_DONE') && isSocketDrop)
    || (!command && isSocketDrop && !/connect|greeting|ehlo|helo|starttls|auth/i.test(message))
  ) {
    return {
      failureType: 'UNKNOWN',
      retryable: false,
      isRateLimited: false,
      isTlsError: false,
      smtpResponseCode,
      message,
    };
  }

  if (responseCode >= 500 && responseCode < 600) {
    return {
      failureType: 'PERMANENT',
      retryable: false,
      isRateLimited: false,
      isTlsError: false,
      smtpResponseCode,
      message,
    };
  }

  if (
    (responseCode >= 400 && responseCode < 500)
    || (isSocketDrop && (isPreDataCommand || /connect|greeting/i.test(message)))
    || code === 'ECONNREFUSED'
    || code === 'EHOSTUNREACH'
    || code === 'ENOTFOUND'
    || code === 'EAI_AGAIN'
  ) {
    return {
      failureType: 'TEMPORARY',
      retryable: true,
      isRateLimited: false,
      isTlsError: false,
      smtpResponseCode,
      message,
    };
  }

  return {
    failureType: 'TEMPORARY',
    retryable: true,
    isRateLimited: false,
    isTlsError: false,
    smtpResponseCode,
    message,
  };
}
