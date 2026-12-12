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
  message: string;
}

let transportOverride: (() => MailTransportLike) | null = null;
let cachedTransport: Transporter | null = null;
let cachedTransportKey = '';

export function setMailTransportOverride(factory: (() => MailTransportLike) | null): void {
  transportOverride = factory;
}

export function getSenderScope(): string {
  const identity = (env.SMTP_FROM_EMAIL || env.SMTP_USER || 'default').trim().toLowerCase();
  return identity || 'default';
}

export function isSmtpConfigured(): boolean {
  if (transportOverride) return true;
  return Boolean(env.SMTP_HOST && (env.SMTP_FROM_EMAIL || env.SMTP_USER));
}

export function assertSmtpConfigured(): void {
  if (!isSmtpConfigured()) {
    throw new AppError(503, 'SMTP_NOT_CONFIGURED', 'SMTP sending is not configured on the server');
  }
}

export function formatFromHeader(): string {
  const email = (env.SMTP_FROM_EMAIL || env.SMTP_USER).trim();
  const name = env.SMTP_FROM_NAME.trim();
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
      message,
    };
  }

  if (responseCode === 429 || /rate limit|too many requests|too many messages|throttl/i.test(message)) {
    return {
      failureType: 'TEMPORARY',
      retryable: true,
      isRateLimited: true,
      isTlsError: false,
      message,
    };
  }

  // Connection loss or timeout after DATA submission is ambiguous (SMTP server may have accepted it).
  if (
    e.afterSubmission === true
    || ((command === 'DATA' || command === 'DATA_DONE') && (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'ESOCKET'))
  ) {
    return {
      failureType: 'UNKNOWN',
      retryable: false,
      isRateLimited: false,
      isTlsError: false,
      message,
    };
  }

  if (responseCode >= 500 && responseCode < 600) {
    return {
      failureType: 'PERMANENT',
      retryable: false,
      isRateLimited: false,
      isTlsError: false,
      message,
    };
  }

  if (
    (responseCode >= 400 && responseCode < 500)
    || code === 'ETIMEDOUT'
    || code === 'ECONNRESET'
    || code === 'ECONNREFUSED'
    || code === 'EHOSTUNREACH'
    || code === 'ENOTFOUND'
    || code === 'ESOCKET'
    || code === 'EAI_AGAIN'
  ) {
    return {
      failureType: 'TEMPORARY',
      retryable: true,
      isRateLimited: false,
      isTlsError: false,
      message,
    };
  }

  return {
    failureType: 'TEMPORARY',
    retryable: true,
    isRateLimited: false,
    isTlsError: false,
    message,
  };
}
