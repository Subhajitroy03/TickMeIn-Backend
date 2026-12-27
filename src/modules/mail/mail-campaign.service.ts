import { and, asc, count, desc, eq, ilike, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../config/database';
import { env } from '../../config/env';
import {
  attendeeFieldDefinitions, attendees, emailCampaignRecipients, emailCampaigns, emailQuotaReservations,
  emailSendAttempts, events, outboxEvents,
  type Attendee, type AttendeeFieldDefinition, type EmailCampaign, type EmailCampaignStatus, type EmailRecipientStatus,
} from '../../db/schema';
import { MAIL_EVENT_NAMES } from '../../inngest/events';
import { enqueueOutboxEvent, tryDispatchOutboxNow } from '../../inngest/outbox.service';
import { AppError, conflict, notFound, unprocessable } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { offsetOf, pageResult } from '../../utils/pagination';
import { isFieldValueValid } from '../attendees/attendee-validation.service';
import { recordEventAudit, type AdminActor } from '../attendees/event-audit.service';
import { codeAttachmentFilename, generateCodeDataUri, generateCodePngBuffer, INLINE_CODE_CID } from './mail-code.service';
import {
  finalizeDailyQuotaSlot, finalizeDailyQuotaSlotInTx, getDailyQuotaStatus, getRollingRateLimitStatus,
  markStaleRecipientReservationsUnknownInTx, reconcileExpiredQuotaReservations,
  releaseStaleRecipientReservationsInTx, reserveDailyQuotaSlot, reserveGlobalRateLimitSlot,
  resolveUnknownQuotaReservationInTx,
} from './mail-quota.service';
import {
  getEventTemplateVariables, htmlToPlainText, renderPersonalizedEmail, sanitizeEmailHtml, validateTemplatePlaceholders,
} from './mail-template.service';
import {
  assertSmtpConfigured, classifySmtpError, formatFromHeader, getMailTransport, getSenderScope, isSmtpConfigured,
} from './mail-transport.service';
import type { AudienceFilter } from './mail.schemas';

const EMAIL_VALIDATOR = z.string().email().max(255);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface RecipientIssueSample {
  attendeeId: string;
  orderId: string;
  name: string;
  email: string | null;
  reason: string;
}

export interface AudienceEligibilityResult {
  hasEmailField: boolean;
  emailFieldKeys: string[];
  totalSelected: number;
  validCount: number;
  missingEmailCount: number;
  invalidEmailCount: number;
  duplicateEmailCount: number;
  eligibleCount: number;
  excludedCount: number;
  eligible: Array<{ attendee: Attendee; email: string }>;
  missing: Array<{ attendee: Attendee; reason: string }>;
  invalid: Array<{ attendee: Attendee; email: string; reason: string }>;
  duplicate: Array<{ attendee: Attendee; email: string; reason: string }>;
}

function resolveRawEmail(attendee: Attendee, emailFieldKeys: string[]): string | null {
  if (typeof attendee.email === 'string' && attendee.email.trim()) {
    return attendee.email.trim();
  }
  for (const key of emailFieldKeys) {
    const val = attendee.customValues?.[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function isValidEmailAddress(normalized: string): boolean {
  if (!normalized || CONTROL_RE.test(normalized)) return false;
  return EMAIL_VALIDATOR.safeParse(normalized).success;
}

async function selectAudienceAttendees(
  eventId: string,
  audience: AudienceFilter,
  fields: AttendeeFieldDefinition[],
): Promise<Attendee[]> {
  const baseConds: SQL[] = [eq(attendees.eventId, eventId), isNull(attendees.archivedAt)];

  if (audience.mode === 'SELECTED') {
    const uniqueIds = [...new Set(audience.attendeeIds)];
    const rows = await db.select().from(attendees)
      .where(and(...baseConds, inArray(attendees.id, uniqueIds)))
      .orderBy(asc(attendees.createdAt), asc(attendees.orderId));
    if (rows.length !== uniqueIds.length) {
      throw unprocessable('One or more selected attendees were not found or are archived in this event', 'INVALID_AUDIENCE');
    }
    return rows;
  }

  if (audience.mode === 'FILTER') {
    if (audience.q) {
      const pattern = `%${audience.q.replace(/[%_\\]/g, '\\$&')}%`;
      const search = or(
        ilike(attendees.orderId, pattern),
        ilike(attendees.scanId, pattern),
        ilike(attendees.name, pattern),
        ilike(attendees.contactNo, pattern),
      );
      if (search) baseConds.push(search);
    }
    if (audience.fieldFilters && Object.keys(audience.fieldFilters).length > 0) {
      const entries = Object.entries(audience.fieldFilters);
      if (entries.length > 10) {
        throw unprocessable('fieldFilters must contain at most 10 fields', 'INVALID_ATTENDEE_FILTERS');
      }
      const byKey = new Map(fields.map((f) => [f.fieldKey, f]));
      for (const [key, filterValue] of entries) {
        const field = byKey.get(key);
        if (!field) throw unprocessable(`Unknown or archived attendee field "${key}"`, 'UNKNOWN_ATTENDEE_FIELD');
        const checkVal = field.dataType === 'MULTI_SELECT' ? [filterValue] : filterValue;
        if (filterValue === null || !isFieldValueValid(field.dataType, checkVal, field.options)) {
          throw unprocessable(`Invalid filter value for attendee field "${key}"`, 'INVALID_ATTENDEE_FILTER_VALUE');
        }
        const storedVal = field.dataType === 'MULTI_SELECT' ? [filterValue] : filterValue;
        baseConds.push(sql`${attendees.customValues} @> ${JSON.stringify({ [key]: storedVal })}::jsonb`);
      }
    }
  }

  return db.select().from(attendees).where(and(...baseConds))
    .orderBy(asc(attendees.createdAt), asc(attendees.orderId));
}

export async function evaluateAudienceEligibility(
  eventId: string,
  audience: AudienceFilter = { mode: 'ALL' },
): Promise<AudienceEligibilityResult> {
  const [event] = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!event) throw notFound('Event');

  const fields = await db.select().from(attendeeFieldDefinitions)
    .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));

  const emailFieldKeys = fields
    .filter((f) => f.dataType === 'EMAIL' || f.fieldKey === 'email')
    .map((f) => f.fieldKey);

  const selected = await selectAudienceAttendees(eventId, audience, fields);
  const [hasStoredEmail] = await db.select({ id: attendees.id }).from(attendees)
    .where(and(eq(attendees.eventId, eventId), isNull(attendees.archivedAt), sql`NULLIF(TRIM(${attendees.email}), '') IS NOT NULL`))
    .limit(1);

  const hasEmailField = emailFieldKeys.length > 0 || Boolean(hasStoredEmail);

  const eligible: Array<{ attendee: Attendee; email: string }> = [];
  const missing: Array<{ attendee: Attendee; reason: string }> = [];
  const invalid: Array<{ attendee: Attendee; email: string; reason: string }> = [];
  const duplicate: Array<{ attendee: Attendee; email: string; reason: string }> = [];
  const seenEmails = new Set<string>();

  for (const attendee of selected) {
    const rawEmail = resolveRawEmail(attendee, emailFieldKeys);
    if (!rawEmail) {
      missing.push({ attendee, reason: 'Missing email address' });
      continue;
    }
    const normalized = rawEmail.trim().toLowerCase();
    if (!isValidEmailAddress(normalized)) {
      invalid.push({ attendee, email: rawEmail, reason: 'Invalid email address syntax' });
      continue;
    }
    if (seenEmails.has(normalized)) {
      duplicate.push({ attendee, email: normalized, reason: 'Duplicate email address in selected audience' });
      continue;
    }
    seenEmails.add(normalized);
    eligible.push({ attendee, email: normalized });
  }

  return {
    hasEmailField,
    emailFieldKeys,
    totalSelected: selected.length,
    validCount: eligible.length,
    missingEmailCount: missing.length,
    invalidEmailCount: invalid.length,
    duplicateEmailCount: duplicate.length,
    eligibleCount: eligible.length,
    excludedCount: missing.length + invalid.length + duplicate.length,
    eligible,
    missing,
    invalid,
    duplicate,
  };
}

export function summarizeEligibility(res: AudienceEligibilityResult) {
  const sample = (items: Array<{ attendee: Attendee; email?: string; reason: string }>): RecipientIssueSample[] =>
    items.slice(0, 20).map(({ attendee, email, reason }) => ({
      attendeeId: attendee.id,
      orderId: attendee.orderId,
      name: attendee.name,
      email: email ?? null,
      reason,
    }));

  return {
    hasEmailField: res.hasEmailField,
    totalSelected: res.totalSelected,
    validCount: res.validCount,
    missingEmailCount: res.missingEmailCount,
    invalidEmailCount: res.invalidEmailCount,
    duplicateEmailCount: res.duplicateEmailCount,
    eligibleCount: res.eligibleCount,
    excludedCount: res.excludedCount,
    samples: {
      missing: sample(res.missing),
      invalid: sample(res.invalid),
      duplicate: sample(res.duplicate),
    },
  };
}

export async function getMailReadiness(eventId: string) {
  const eligibility = await evaluateAudienceEligibility(eventId, { mode: 'ALL' });
  const senderScope = getSenderScope();
  const [quota, rateLimit] = await Promise.all([
    getDailyQuotaStatus(senderScope, env.MAIL_DAILY_LIMIT, env.MAIL_TIMEZONE),
    getRollingRateLimitStatus(senderScope, env.MAIL_RATE_LIMIT_PER_MINUTE),
  ]);
  const smtpConfigured = isSmtpConfigured();

  let blockingCode: string | null = null;
  let blockingMessage: string | null = null;

  if (!eligibility.hasEmailField) {
    blockingCode = 'EMAIL_FIELD_REQUIRED';
    blockingMessage = 'Attendees table has no email field or email addresses configured for this event.';
  } else if (eligibility.totalSelected === 0) {
    blockingCode = 'NO_ATTENDEES';
    blockingMessage = 'This event has no active attendees to email.';
  } else if (eligibility.eligibleCount === 0) {
    blockingCode = 'NO_ELIGIBLE_RECIPIENTS';
    blockingMessage = 'No attendees have a valid email address.';
  }

  return {
    canSend: blockingCode === null,
    smtpConfigured,
    blockingCode,
    blockingMessage,
    summary: summarizeEligibility(eligibility),
    quota: {
      quotaDate: quota.quotaDate,
      timezone: quota.timezone,
      dailyLimit: quota.dailyLimit,
      acceptedToday: quota.acceptedToday,
      campaignAcceptedToday: quota.campaignAcceptedToday,
      testAcceptedToday: quota.testAcceptedToday,
      reservedToday: quota.reservedToday,
      unknownToday: quota.unknownToday,
      usedToday: quota.usedToday,
      remainingToday: quota.remainingToday,
      rateLimitPerMinute: env.MAIL_RATE_LIMIT_PER_MINUTE,
      rateLimitUsedInWindow: rateLimit.usedInWindow,
      rateLimitRemainingInWindow: rateLimit.remainingInWindow,
      nextResetAt: quota.nextResetAt,
    },
  };
}

export async function previewMailTemplate(
  eventId: string,
  input: {
    subject: string;
    htmlBody: string;
    textBody?: string;
    codeFormat?: 'BARCODE' | 'QR';
    attendeeId?: string;
  },
) {
  const { event, fields, allowedKeys } = await getEventTemplateVariables(eventId);
  validateTemplatePlaceholders(allowedKeys, input);

  const emailFieldKeys = fields
    .filter((f) => f.dataType === 'EMAIL' || f.fieldKey === 'email')
    .map((f) => f.fieldKey);

  let sampleAttendee: Attendee | undefined;
  if (input.attendeeId) {
    const [found] = await db.select().from(attendees)
      .where(and(eq(attendees.id, input.attendeeId), eq(attendees.eventId, eventId), isNull(attendees.archivedAt)))
      .limit(1);
    if (!found) throw notFound('Attendee');
    sampleAttendee = found;
  } else {
    const [first] = await db.select().from(attendees)
      .where(and(eq(attendees.eventId, eventId), isNull(attendees.archivedAt)))
      .orderBy(asc(attendees.createdAt))
      .limit(1);
    sampleAttendee = first;
  }

  const format = input.codeFormat ?? event.codeFormat;
  const scanId = sampleAttendee?.scanId ?? 'ABCD2345EF';
  const orderId = sampleAttendee?.orderId ?? 'EVT-000125';
  const previewImageSrc = await generateCodeDataUri(scanId, format);
  const attachmentFilename = codeAttachmentFilename(orderId);

  const rendered = renderPersonalizedEmail(
    input,
    {
      name: sampleAttendee?.name ?? 'Alex Doe',
      email: (sampleAttendee && resolveRawEmail(sampleAttendee, emailFieldKeys)) ?? 'alex@example.com',
      orderId,
      scanId,
      company: sampleAttendee?.company ?? 'Acme Corp',
      customValues: sampleAttendee?.customValues ?? {},
      eventName: event.eventName,
      eventDate: event.eventDate,
    },
    { previewImageSrc, attachmentFilename },
  );

  return {
    ...rendered,
    codeFormat: format,
    attachmentFilename,
    codePreviewDataUri: previewImageSrc,
    sampleAttendee: sampleAttendee
      ? { id: sampleAttendee.id, orderId: sampleAttendee.orderId, scanId: sampleAttendee.scanId, name: sampleAttendee.name }
      : null,
  };
}

export async function sendTestMail(
  eventId: string,
  input: {
    toEmail: string;
    subject: string;
    htmlBody: string;
    textBody?: string;
    codeFormat?: 'BARCODE' | 'QR';
    attendeeId?: string;
  },
  actor: AdminActor,
) {
  assertSmtpConfigured();
  const { event, fields, allowedKeys } = await getEventTemplateVariables(eventId);
  const { hasInlineCodePlaceholder } = validateTemplatePlaceholders(allowedKeys, input);

  const emailFieldKeys = fields
    .filter((f) => f.dataType === 'EMAIL' || f.fieldKey === 'email')
    .map((f) => f.fieldKey);

  let sampleAttendee: Attendee | undefined;
  if (input.attendeeId) {
    const [found] = await db.select().from(attendees)
      .where(and(eq(attendees.id, input.attendeeId), eq(attendees.eventId, eventId), isNull(attendees.archivedAt)))
      .limit(1);
    if (!found) throw notFound('Attendee');
    sampleAttendee = found;
  }

  const format = input.codeFormat ?? event.codeFormat;
  const scanId = sampleAttendee?.scanId ?? 'ABCD2345EF';
  const orderId = sampleAttendee?.orderId ?? 'EVT-TEST-01';
  const attachmentFilename = codeAttachmentFilename(orderId);
  const pngBuffer = await generateCodePngBuffer(scanId, format);

  const rendered = renderPersonalizedEmail(
    input,
    {
      name: sampleAttendee?.name ?? 'Alex Doe',
      email: input.toEmail.trim().toLowerCase(),
      orderId,
      scanId,
      company: sampleAttendee?.company ?? 'Acme Corp',
      customValues: sampleAttendee?.customValues ?? {},
      eventName: event.eventName,
      eventDate: event.eventDate,
    },
    { attachmentFilename },
  );

  const senderScope = getSenderScope();
  const reservation = await reserveDailyQuotaSlot({
    senderScope,
    dailyLimit: env.MAIL_DAILY_LIMIT,
    tz: env.MAIL_TIMEZONE,
    kind: 'TEST',
  });
  if (!reservation.reserved) {
    throw conflict('Daily email quota reached. Test email cannot be sent until quota resets.', 'DAILY_QUOTA_EXHAUSTED', {
      quotaDate: reservation.quotaDate,
      dailyLimit: env.MAIL_DAILY_LIMIT,
      acceptedToday: reservation.acceptedToday,
      nextResetAt: reservation.nextResetAt,
    });
  }

  const rate = await reserveGlobalRateLimitSlot(senderScope, env.MAIL_RATE_LIMIT_PER_MINUTE);
  if (!rate.allowed) {
    await finalizeDailyQuotaSlot(reservation.reservationId, 'RELEASE');
    throw new AppError(
      429,
      'RATE_LIMIT_EXCEEDED',
      'Global per-minute SMTP rate limit reached. Wait briefly before sending another test email.',
      { retryAfterMs: rate.retryAfterMs, rateLimitPerMinute: env.MAIL_RATE_LIMIT_PER_MINUTE },
    );
  }

  const attachments = [
    {
      filename: attachmentFilename,
      content: pngBuffer,
      contentType: 'image/png',
      contentDisposition: 'attachment' as const,
    },
    ...(hasInlineCodePlaceholder ? [{
      filename: 'inline-code.png',
      content: pngBuffer,
      contentType: 'image/png',
      cid: INLINE_CODE_CID,
      contentDisposition: 'inline' as const,
    }] : []),
  ];

  try {
    const result = await getMailTransport().sendMail({
      from: formatFromHeader(),
      to: input.toEmail.trim().toLowerCase(),
      ...(env.SMTP_REPLY_TO ? { replyTo: env.SMTP_REPLY_TO } : {}),
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments,
    });
    await finalizeDailyQuotaSlot(reservation.reservationId, 'SENT');
    const updatedQuota = await getDailyQuotaStatus(senderScope, env.MAIL_DAILY_LIMIT, env.MAIL_TIMEZONE);
    await db.transaction(async (tx) => {
      await recordEventAudit(tx, eventId, actor, 'mail.test_sent', 'mail_campaign', null, null, {
        codeFormat: format,
        messageId: result.messageId ?? null,
      });
    });
    return {
      sent: true,
      acceptedBySmtp: true,
      messageId: result.messageId ?? null,
      codeFormat: format,
      attachmentFilename,
      quota: {
        quotaDate: updatedQuota.quotaDate,
        timezone: updatedQuota.timezone,
        dailyLimit: updatedQuota.dailyLimit,
        acceptedToday: updatedQuota.acceptedToday,
        campaignAcceptedToday: updatedQuota.campaignAcceptedToday,
        testAcceptedToday: updatedQuota.testAcceptedToday,
        reservedToday: updatedQuota.reservedToday,
        unknownToday: updatedQuota.unknownToday,
        usedToday: updatedQuota.usedToday,
        remainingToday: updatedQuota.remainingToday,
        rateLimitPerMinute: env.MAIL_RATE_LIMIT_PER_MINUTE,
        nextResetAt: updatedQuota.nextResetAt,
      },
    };
  } catch (err) {
    const classified = classifySmtpError(err);
    await finalizeDailyQuotaSlot(
      reservation.reservationId,
      classified.failureType === 'UNKNOWN' ? 'UNKNOWN' : 'RELEASE',
    );
    if (classified.failureType === 'UNKNOWN') {
      throw new AppError(
        504,
        'SMTP_OUTCOME_UNKNOWN',
        `SMTP acceptance status is unknown due to connection interruption: ${classified.message}`,
      );
    }
    if (classified.isTlsError) {
      throw new AppError(
        502,
        'SMTP_TLS_ERROR',
        `SMTP TLS certificate verification failed: ${classified.message}. If testing locally behind an antivirus/proxy, set NODE_EXTRA_CA_CERTS or SMTP_TLS_REJECT_UNAUTHORIZED=false.`,
      );
    }
    if (classified.failureType === 'AUTHENTICATION') {
      throw new AppError(502, 'SMTP_AUTH_FAILED', `SMTP authentication failed: ${classified.message}`);
    }
    throw new AppError(502, 'SMTP_SUBMISSION_FAILED', `SMTP submission failed: ${classified.message}`);
  }
}

export async function createCampaign(
  eventId: string,
  input: {
    name: string;
    subject: string;
    htmlBody: string;
    textBody?: string;
    codeFormat?: 'BARCODE' | 'QR';
    audience: AudienceFilter;
    confirmExcludeInvalid: boolean;
    saveAsDraft: boolean;
  },
  actor: AdminActor,
) {
  const { event, allowedKeys } = await getEventTemplateVariables(eventId);
  validateTemplatePlaceholders(allowedKeys, input);

  const sanitizedHtml = sanitizeEmailHtml(input.htmlBody);
  if (!sanitizedHtml.trim()) {
    throw unprocessable('Email HTML body is empty after sanitization', 'INVALID_EMAIL_TEMPLATE');
  }
  const textBody = input.textBody?.trim() ? input.textBody : htmlToPlainText(sanitizedHtml);

  const eligibility = await evaluateAudienceEligibility(eventId, input.audience);
  const summary = summarizeEligibility(eligibility);

  if (!eligibility.hasEmailField) {
    throw unprocessable('Attendees table has no email field or email addresses configured for this event.', 'EMAIL_FIELD_REQUIRED', summary);
  }
  if (eligibility.totalSelected === 0 || eligibility.eligibleCount === 0) {
    throw unprocessable('No eligible recipients with valid email addresses were found.', 'NO_ELIGIBLE_RECIPIENTS', summary);
  }
  if (eligibility.excludedCount > 0 && !input.confirmExcludeInvalid) {
    throw unprocessable(
      'Some selected attendees have missing, invalid, or duplicate email addresses. Confirm exclusion before creating this campaign.',
      'RECIPIENT_CONFIRMATION_REQUIRED',
      summary,
    );
  }

  const codeFormat = input.codeFormat ?? event.codeFormat;
  const initialStatus: EmailCampaignStatus = input.saveAsDraft ? 'DRAFT' : 'READY';

  const campaign = await db.transaction(async (tx) => {
    const [created] = await tx.insert(emailCampaigns).values({
      eventId,
      name: input.name,
      subject: input.subject,
      htmlBody: sanitizedHtml,
      textBody,
      codeFormat,
      status: initialStatus,
      audienceFilter: input.audience as unknown as Record<string, unknown>,
      eligibilitySummary: summary as unknown as Record<string, unknown>,
      totalRecipients: eligibility.totalSelected,
      totalAccepted: 0,
      totalFailed: 0,
      totalSkipped: eligibility.excludedCount,
      totalUnknown: 0,
      totalPending: eligibility.eligibleCount,
      dailyLimit: env.MAIL_DAILY_LIMIT,
      rateLimitPerMinute: env.MAIL_RATE_LIMIT_PER_MINUTE,
      timezone: env.MAIL_TIMEZONE,
      createdByActorId: actor.id,
      createdBy: actor.identifier,
    }).returning();

    const recipientRows = buildRecipientInsertRows(created.id, eventId, eligibility);

    for (let i = 0; i < recipientRows.length; i += 500) {
      await tx.insert(emailCampaignRecipients).values(recipientRows.slice(i, i + 500));
    }

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.created', 'mail_campaign', created.id, null, {
      status: created.status,
      codeFormat: created.codeFormat,
      totalRecipients: created.totalRecipients,
      eligibleCount: eligibility.eligibleCount,
      skippedCount: eligibility.excludedCount,
    });

    return created;
  });

  return toCampaignDto(campaign);
}

export function toCampaignDto(c: EmailCampaign) {
  return {
    id: c.id,
    eventId: c.eventId,
    name: c.name,
    subject: c.subject,
    htmlBody: c.htmlBody,
    textBody: c.textBody,
    codeFormat: c.codeFormat,
    status: c.status,
    audienceFilter: c.audienceFilter,
    eligibilitySummary: c.eligibilitySummary,
    totalRecipients: c.totalRecipients,
    totalAccepted: c.totalAccepted,
    totalFailed: c.totalFailed,
    totalSkipped: c.totalSkipped,
    totalUnknown: c.totalUnknown,
    totalPending: c.totalPending,
    dailyLimit: c.dailyLimit,
    rateLimitPerMinute: c.rateLimitPerMinute,
    timezone: c.timezone,
    pauseReason: c.pauseReason,
    dispatchGeneration: c.dispatchGeneration,
    inngestRunId: c.inngestRunId,
    createdBy: c.createdBy,
    startedAt: c.startedAt,
    pausedAt: c.pausedAt,
    completedAt: c.completedAt,
    cancelledAt: c.cancelledAt,
    failedAt: c.failedAt,
    lastProcessedAt: c.lastProcessedAt,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function buildRecipientInsertRows(
  campaignId: string,
  eventId: string,
  eligibility: AudienceEligibilityResult,
) {
  return [
    ...eligibility.eligible.map(({ attendee, email }) => ({
      campaignId,
      eventId,
      attendeeId: attendee.id,
      recipientEmail: email,
      recipientName: attendee.name,
      orderIdSnapshot: attendee.orderId,
      scanIdSnapshot: attendee.scanId,
      customValuesSnapshot: attendee.customValues ?? {},
      status: 'PENDING' as EmailRecipientStatus,
    })),
    ...eligibility.missing.map(({ attendee, reason }) => ({
      campaignId,
      eventId,
      attendeeId: attendee.id,
      recipientEmail: null,
      recipientName: attendee.name,
      orderIdSnapshot: attendee.orderId,
      scanIdSnapshot: attendee.scanId,
      customValuesSnapshot: attendee.customValues ?? {},
      status: 'SKIPPED' as EmailRecipientStatus,
      lastError: reason,
    })),
    ...eligibility.invalid.map(({ attendee, email, reason }) => ({
      campaignId,
      eventId,
      attendeeId: attendee.id,
      recipientEmail: email.slice(0, 255),
      recipientName: attendee.name,
      orderIdSnapshot: attendee.orderId,
      scanIdSnapshot: attendee.scanId,
      customValuesSnapshot: attendee.customValues ?? {},
      status: 'SKIPPED' as EmailRecipientStatus,
      lastError: reason,
    })),
    ...eligibility.duplicate.map(({ attendee, email, reason }) => ({
      campaignId,
      eventId,
      attendeeId: attendee.id,
      recipientEmail: email.slice(0, 255),
      recipientName: attendee.name,
      orderIdSnapshot: attendee.orderId,
      scanIdSnapshot: attendee.scanId,
      customValuesSnapshot: attendee.customValues ?? {},
      status: 'SKIPPED' as EmailRecipientStatus,
      lastError: reason,
    })),
  ];
}

export async function updateCampaign(
  eventId: string,
  campaignId: string,
  input: {
    name?: string;
    subject?: string;
    htmlBody?: string;
    textBody?: string;
    codeFormat?: 'BARCODE' | 'QR';
    audience?: AudienceFilter;
    confirmExcludeInvalid: boolean;
    saveAsDraft?: boolean;
  },
  actor: AdminActor,
) {
  const [existing] = await db.select().from(emailCampaigns)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
    .limit(1);
  if (!existing) throw notFound('Email campaign');

  if (existing.status !== 'DRAFT' && existing.status !== 'READY') {
    throw conflict(`Campaign in status ${existing.status} cannot be edited`, 'INVALID_CAMPAIGN_STATUS');
  }

  const nextSubject = input.subject ?? existing.subject;
  const rawHtml = input.htmlBody ?? existing.htmlBody;
  const { allowedKeys } = await getEventTemplateVariables(eventId);
  validateTemplatePlaceholders(allowedKeys, {
    subject: nextSubject,
    htmlBody: rawHtml,
    textBody: input.textBody ?? existing.textBody,
  });

  const sanitizedHtml = sanitizeEmailHtml(rawHtml);
  if (!sanitizedHtml.trim()) {
    throw unprocessable('Email HTML body is empty after sanitization', 'INVALID_EMAIL_TEMPLATE');
  }
  const nextTextBody = input.textBody !== undefined
    ? (input.textBody.trim() ? input.textBody : htmlToPlainText(sanitizedHtml))
    : (input.htmlBody !== undefined ? htmlToPlainText(sanitizedHtml) : existing.textBody);

  let eligibility: AudienceEligibilityResult | null = null;
  let summary: ReturnType<typeof summarizeEligibility> | null = null;
  if (input.audience) {
    eligibility = await evaluateAudienceEligibility(eventId, input.audience);
    summary = summarizeEligibility(eligibility);
    if (!eligibility.hasEmailField) {
      throw unprocessable('Attendees table has no email field or email addresses configured for this event.', 'EMAIL_FIELD_REQUIRED', summary);
    }
    if (eligibility.totalSelected === 0 || eligibility.eligibleCount === 0) {
      throw unprocessable('No eligible recipients with valid email addresses were found.', 'NO_ELIGIBLE_RECIPIENTS', summary);
    }
    if (eligibility.excludedCount > 0 && !input.confirmExcludeInvalid) {
      throw unprocessable(
        'Some selected attendees have missing, invalid, or duplicate email addresses. Confirm exclusion before updating this campaign.',
        'RECIPIENT_CONFIRMATION_REQUIRED',
        summary,
      );
    }
  }

  const nextStatus: EmailCampaignStatus = input.saveAsDraft === undefined
    ? existing.status
    : (input.saveAsDraft ? 'DRAFT' : 'READY');

  const updated = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!locked) throw notFound('Email campaign');
    if (locked.status !== 'DRAFT' && locked.status !== 'READY') {
      throw conflict(`Campaign in status ${locked.status} cannot be edited`, 'INVALID_CAMPAIGN_STATUS');
    }

    if (eligibility) {
      await tx.delete(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId));
      const recipientRows = buildRecipientInsertRows(campaignId, eventId, eligibility);
      for (let i = 0; i < recipientRows.length; i += 500) {
        await tx.insert(emailCampaignRecipients).values(recipientRows.slice(i, i + 500));
      }
    }

    const [row] = await tx.update(emailCampaigns).set({
      name: input.name ?? locked.name,
      subject: nextSubject,
      htmlBody: sanitizedHtml,
      textBody: nextTextBody,
      codeFormat: input.codeFormat ?? locked.codeFormat,
      status: nextStatus,
      ...(input.audience ? { audienceFilter: input.audience as unknown as Record<string, unknown> } : {}),
      ...(summary ? { eligibilitySummary: summary as unknown as Record<string, unknown> } : {}),
      ...(eligibility ? {
        totalRecipients: eligibility.totalSelected,
        totalAccepted: 0,
        totalFailed: 0,
        totalSkipped: eligibility.excludedCount,
        totalUnknown: 0,
        totalPending: eligibility.eligibleCount,
      } : {}),
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.updated', 'mail_campaign', campaignId,
      { status: locked.status, name: locked.name }, { status: row.status, name: row.name, audienceUpdated: Boolean(eligibility) });

    return row;
  });

  return toCampaignDto(updated);
}

export async function listCampaigns(
  eventId: string,
  q: { page: number; pageSize: number; status?: EmailCampaignStatus },
) {
  const [event] = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!event) throw notFound('Event');

  const conds: SQL[] = [eq(emailCampaigns.eventId, eventId)];
  if (q.status) conds.push(eq(emailCampaigns.status, q.status));
  const where = and(...conds);

  const [rows, [{ total }]] = await Promise.all([
    db.select().from(emailCampaigns).where(where)
      .orderBy(desc(emailCampaigns.createdAt))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(emailCampaigns).where(where),
  ]);

  return pageResult(rows.map(toCampaignDto), total, q.page, q.pageSize);
}

async function computeCampaignProgressData(campaign: EmailCampaign) {
  const senderScope = getSenderScope();
  const [recipientCounts, outboxCounts, quota, rateLimit] = await Promise.all([
    db.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaign.id))
      .groupBy(emailCampaignRecipients.status),
    db.select({
      status: outboxEvents.status,
      n: count(),
    }).from(outboxEvents).where(and(
      eq(outboxEvents.aggregateType, 'email_campaign'),
      eq(outboxEvents.aggregateId, campaign.id),
    )).groupBy(outboxEvents.status),
    getDailyQuotaStatus(senderScope, campaign.dailyLimit, campaign.timezone),
    getRollingRateLimitStatus(senderScope, campaign.rateLimitPerMinute),
  ]);

  const byRecipient = Object.fromEntries(recipientCounts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;
  const byOutbox = Object.fromEntries(outboxCounts.map((c) => [c.status, c.n])) as Record<string, number>;

  const pendingCount = byRecipient.PENDING ?? 0;
  const processingCount = byRecipient.PROCESSING ?? 0;
  const acceptedCount = byRecipient.SENT ?? 0;
  const failedCount = byRecipient.FAILED ?? 0;
  const skippedCount = byRecipient.SKIPPED ?? 0;
  const unknownCount = byRecipient.UNKNOWN ?? 0;

  return {
    counts: {
      totalRecipients: campaign.totalRecipients,
      pending: pendingCount,
      processing: processingCount,
      pendingIncludingProcessing: pendingCount + processingCount,
      acceptedBySmtp: acceptedCount,
      failed: failedCount,
      skipped: skippedCount,
      unknown: unknownCount,
    },
    outbox: {
      pending: byOutbox.PENDING ?? 0,
      processing: byOutbox.PROCESSING ?? 0,
      published: byOutbox.PUBLISHED ?? 0,
      failed: byOutbox.FAILED ?? 0,
    },
    quota: {
      quotaDate: quota.quotaDate,
      timezone: quota.timezone,
      dailyLimit: campaign.dailyLimit,
      acceptedToday: quota.acceptedToday,
      campaignAcceptedToday: quota.campaignAcceptedToday,
      testAcceptedToday: quota.testAcceptedToday,
      reservedToday: quota.reservedToday,
      unknownToday: quota.unknownToday,
      usedToday: quota.usedToday,
      remainingToday: Math.max(0, campaign.dailyLimit - quota.usedToday),
      rateLimitPerMinute: campaign.rateLimitPerMinute,
      rateLimitUsedInWindow: rateLimit.usedInWindow,
      rateLimitRemainingInWindow: Math.max(0, campaign.rateLimitPerMinute - rateLimit.usedInWindow),
      nextResetAt: quota.nextResetAt,
    },
  };
}

export async function getCampaignDetails(eventId: string, campaignId: string) {
  const [campaign] = await db.select().from(emailCampaigns)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
    .limit(1);
  if (!campaign) throw notFound('Email campaign');

  const progress = await computeCampaignProgressData(campaign);

  return {
    ...toCampaignDto(campaign),
    counts: progress.counts,
    outbox: progress.outbox,
    quota: progress.quota,
  };
}

export async function getCampaignProgress(eventId: string, campaignId: string) {
  const [campaign] = await db.select().from(emailCampaigns)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
    .limit(1);
  if (!campaign) throw notFound('Email campaign');

  const progress = await computeCampaignProgressData(campaign);

  return {
    campaignId: campaign.id,
    eventId: campaign.eventId,
    name: campaign.name,
    status: campaign.status,
    pauseReason: campaign.pauseReason,
    dispatchGeneration: campaign.dispatchGeneration,
    inngestRunId: campaign.inngestRunId,
    counts: progress.counts,
    outbox: progress.outbox,
    quota: progress.quota,
    timestamps: {
      createdAt: campaign.createdAt,
      startedAt: campaign.startedAt,
      pausedAt: campaign.pausedAt,
      lastProcessedAt: campaign.lastProcessedAt,
      completedAt: campaign.completedAt,
      cancelledAt: campaign.cancelledAt,
      failedAt: campaign.failedAt,
    },
  };
}

export async function listCampaignRecipients(
  eventId: string,
  campaignId: string,
  q: { page: number; pageSize: number; status?: EmailRecipientStatus; q?: string },
) {
  const [campaign] = await db.select({ id: emailCampaigns.id }).from(emailCampaigns)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
    .limit(1);
  if (!campaign) throw notFound('Email campaign');

  const conds: SQL[] = [eq(emailCampaignRecipients.campaignId, campaignId)];
  if (q.status) conds.push(eq(emailCampaignRecipients.status, q.status));
  if (q.q) {
    const pattern = `%${q.q.replace(/[%_\\]/g, '\\$&')}%`;
    const search = or(
      ilike(emailCampaignRecipients.recipientName, pattern),
      ilike(emailCampaignRecipients.recipientEmail, pattern),
      ilike(emailCampaignRecipients.orderIdSnapshot, pattern),
      ilike(emailCampaignRecipients.scanIdSnapshot, pattern),
    );
    if (search) conds.push(search);
  }
  const where = and(...conds);

  const [rows, [{ total }]] = await Promise.all([
    db.select().from(emailCampaignRecipients).where(where)
      .orderBy(asc(emailCampaignRecipients.createdAt), asc(emailCampaignRecipients.id))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(emailCampaignRecipients).where(where),
  ]);

  return pageResult(rows.map((r) => ({
    id: r.id,
    campaignId: r.campaignId,
    attendeeId: r.attendeeId,
    recipientEmail: r.recipientEmail,
    recipientName: r.recipientName,
    orderId: r.orderIdSnapshot,
    scanId: r.scanIdSnapshot,
    status: r.status,
    attempts: r.attempts,
    lastAttemptAt: r.lastAttemptAt,
    nextAttemptAt: r.nextAttemptAt,
    sentAt: r.sentAt,
    providerMessageId: r.providerMessageId,
    failureType: r.failureType,
    retryable: r.retryable,
    lastError: r.lastError,
  })), total, q.page, q.pageSize);
}

export async function startCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  assertSmtpConfigured();
  const now = clock.now();
  await reconcileExpiredQuotaReservations(now);

  const { updated, outboxId } = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status !== 'DRAFT' && campaign.status !== 'READY') {
      throw conflict(`Campaign in status ${campaign.status} cannot be started`, 'INVALID_CAMPAIGN_STATUS');
    }
    if (campaign.totalPending <= 0) {
      throw conflict('Campaign has no pending recipients to send', 'NO_PENDING_RECIPIENTS');
    }

    const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone, now);
    if (quota.remainingToday <= 0) {
      throw conflict('Daily email quota reached. Start or resume this campaign after the daily reset.', 'DAILY_QUOTA_EXHAUSTED', {
        status: campaign.status,
        dailyLimit: campaign.dailyLimit,
        acceptedToday: quota.acceptedToday,
        usedToday: quota.usedToday,
        quotaDate: quota.quotaDate,
        timezone: campaign.timezone,
        nextResetAt: quota.nextResetAt,
      });
    }

    const nextGeneration = campaign.dispatchGeneration + 1;
    const [row] = await tx.update(emailCampaigns).set({
      status: 'SENDING',
      dispatchGeneration: nextGeneration,
      startedAt: campaign.startedAt ?? now,
      pausedAt: null,
      pauseReason: null,
      completedAt: null,
      failedAt: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    const outbox = await enqueueOutboxEvent(tx, {
      aggregateType: 'email_campaign',
      aggregateId: campaignId,
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_START,
      idempotencyKey: `campaign:${campaignId}:start:gen-${nextGeneration}`,
      payload: {
        campaignId,
        eventId,
        generation: nextGeneration,
        requestedBy: actor.identifier,
      },
    });

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.started', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status, generation: nextGeneration, outboxId: outbox.id });
    return { updated: row, outboxId: outbox.id };
  });

  await tryDispatchOutboxNow([outboxId]);
  return toCampaignDto(updated);
}

export async function pauseCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  const now = clock.now();

  const updated = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status !== 'SENDING' && campaign.status !== 'READY') {
      throw conflict(`Campaign in status ${campaign.status} cannot be paused`, 'INVALID_CAMPAIGN_STATUS');
    }

    // Only recover ALREADY-EXPIRED pre-SMTP leases; let any active in-flight SMTP operation finish safely.
    const expiredPreSmtp = await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      processingStepId: null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(
      eq(emailCampaignRecipients.campaignId, campaignId),
      eq(emailCampaignRecipients.status, 'PROCESSING'),
      lte(emailCampaignRecipients.leaseExpiresAt, now),
      isNull(emailCampaignRecipients.smtpSubmittedAt),
    )).returning({ id: emailCampaignRecipients.id });

    if (expiredPreSmtp.length > 0) {
      await releaseStaleRecipientReservationsInTx(tx, expiredPreSmtp.map((r) => r.id), now);
    }

    const nextGeneration = campaign.dispatchGeneration + 1;
    const [row] = await tx.update(emailCampaigns).set({
      status: 'PAUSED',
      dispatchGeneration: nextGeneration,
      pausedAt: now,
      pauseReason: 'Paused manually by administrator',
      processingLockId: null,
      processingLockExpiresAt: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.paused', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status, generation: nextGeneration });
    return row;
  });

  return toCampaignDto(updated);
}

export async function resumeCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  assertSmtpConfigured();
  const now = clock.now();
  await reconcileExpiredQuotaReservations(now);

  const { updated, outboxId } = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status !== 'PAUSED' && campaign.status !== 'PAUSED_DAILY_LIMIT' && campaign.status !== 'FAILED') {
      throw conflict(`Campaign in status ${campaign.status} cannot be resumed`, 'INVALID_CAMPAIGN_STATUS');
    }

    // Safely recover expired PROCESSING leases without blindly re-queueing post-SMTP rows.
    const expiredRows = await tx.select().from(emailCampaignRecipients)
      .where(and(
        eq(emailCampaignRecipients.campaignId, campaignId),
        eq(emailCampaignRecipients.status, 'PROCESSING'),
        lte(emailCampaignRecipients.leaseExpiresAt, now),
      ));

    const expiredPreIds = expiredRows.filter((r) => r.smtpSubmittedAt === null).map((r) => r.id);
    const expiredConfirmedPostIds = expiredRows.filter((r) => r.smtpSubmittedAt !== null && Boolean(r.providerMessageId)).map((r) => r.id);
    const expiredUnknownPostIds = expiredRows.filter((r) => r.smtpSubmittedAt !== null && !r.providerMessageId).map((r) => r.id);

    if (expiredPreIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'PENDING',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredPreIds));
      await releaseStaleRecipientReservationsInTx(tx, expiredPreIds, now);
    }
    if (expiredConfirmedPostIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'SENT',
        sentAt: now,
        failureType: null,
        retryable: false,
        lastError: null,
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredConfirmedPostIds));
      const resRows = await tx.select({ id: emailQuotaReservations.id }).from(emailQuotaReservations)
        .where(inArray(emailQuotaReservations.recipientId, expiredConfirmedPostIds));
      for (const r of resRows) {
        await finalizeDailyQuotaSlotInTx(tx, r.id, 'SENT', now);
      }
    }
    if (expiredUnknownPostIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'UNKNOWN',
        failureType: 'UNKNOWN',
        retryable: false,
        lastAttemptAt: now,
        lastError: 'Lease expired after SMTP submission before resume; marked UNKNOWN to prevent duplicate send.',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredUnknownPostIds));
      await markStaleRecipientReservationsUnknownInTx(tx, expiredUnknownPostIds, now);
    }

    const [{ pendingCount }] = await tx.select({ pendingCount: count() }).from(emailCampaignRecipients)
      .where(and(eq(emailCampaignRecipients.campaignId, campaignId), eq(emailCampaignRecipients.status, 'PENDING')));

    if (pendingCount === 0) {
      throw conflict('No pending recipients remain in this campaign', 'NO_PENDING_RECIPIENTS');
    }

    const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone, now);
    if (quota.remainingToday <= 0) {
      throw conflict(
        `Daily email quota (${campaign.dailyLimit}) for ${quota.quotaDate} (${campaign.timezone}) is exhausted. Resume after ${quota.nextResetAt.toISOString()}.`,
        'DAILY_QUOTA_EXHAUSTED',
        {
          status: campaign.status,
          dailyLimit: campaign.dailyLimit,
          acceptedToday: quota.acceptedToday,
          usedToday: quota.usedToday,
          quotaDate: quota.quotaDate,
          timezone: campaign.timezone,
          nextResetAt: quota.nextResetAt,
        },
      );
    }

    const nextGeneration = campaign.dispatchGeneration + 1;
    const [row] = await tx.update(emailCampaigns).set({
      status: 'SENDING',
      dispatchGeneration: nextGeneration,
      startedAt: campaign.startedAt ?? now,
      pausedAt: null,
      pauseReason: null,
      completedAt: null,
      failedAt: null,
      totalPending: pendingCount,
      processingLockId: null,
      processingLockExpiresAt: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    const outbox = await enqueueOutboxEvent(tx, {
      aggregateType: 'email_campaign',
      aggregateId: campaignId,
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_RESUME,
      idempotencyKey: `campaign:${campaignId}:resume:gen-${nextGeneration}`,
      payload: {
        campaignId,
        eventId,
        generation: nextGeneration,
        requestedBy: actor.identifier,
      },
    });

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.resumed', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status, generation: nextGeneration, remainingToday: quota.remainingToday, outboxId: outbox.id });
    return { updated: row, outboxId: outbox.id };
  });

  await tryDispatchOutboxNow([outboxId]);
  return toCampaignDto(updated);
}

export async function cancelCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  const now = clock.now();

  const { updated, outboxId } = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status === 'CANCELLED' || campaign.status === 'COMPLETED') {
      throw conflict(`Campaign in status ${campaign.status} cannot be cancelled`, 'INVALID_CAMPAIGN_STATUS');
    }

    // Mark PENDING rows SKIPPED. For PROCESSING rows:
    // - Expired pre-SMTP leases become SKIPPED and release their quota reservations.
    // - Expired post-SMTP leases become SENT (if providerMessageId) or UNKNOWN (preserving quota).
    // - Active unexpired PROCESSING rows stay PROCESSING so in-flight outcomes settle cleanly
    //   (and pre-fence workers see CANCELLED in executeRecipientSmtpStep and abort to SKIPPED).
    await tx.update(emailCampaignRecipients).set({
      status: 'SKIPPED',
      lastError: 'Campaign cancelled by administrator',
      processingStepId: null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(
      eq(emailCampaignRecipients.campaignId, campaignId),
      eq(emailCampaignRecipients.status, 'PENDING'),
    ));

    const expiredProcessing = await tx.select().from(emailCampaignRecipients)
      .where(and(
        eq(emailCampaignRecipients.campaignId, campaignId),
        eq(emailCampaignRecipients.status, 'PROCESSING'),
        lte(emailCampaignRecipients.leaseExpiresAt, now),
      ));

    const expiredPreIds = expiredProcessing.filter((r) => r.smtpSubmittedAt === null).map((r) => r.id);
    const expiredConfirmedIds = expiredProcessing.filter((r) => r.smtpSubmittedAt !== null && Boolean(r.providerMessageId)).map((r) => r.id);
    const expiredUnknownIds = expiredProcessing.filter((r) => r.smtpSubmittedAt !== null && !r.providerMessageId).map((r) => r.id);

    if (expiredPreIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'SKIPPED',
        lastError: 'Campaign cancelled by administrator',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredPreIds));
      await releaseStaleRecipientReservationsInTx(tx, expiredPreIds, now);
    }
    if (expiredConfirmedIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'SENT',
        sentAt: now,
        failureType: null,
        retryable: false,
        lastError: null,
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredConfirmedIds));
      const resRows = await tx.select({ id: emailQuotaReservations.id }).from(emailQuotaReservations)
        .where(inArray(emailQuotaReservations.recipientId, expiredConfirmedIds));
      for (const r of resRows) {
        await finalizeDailyQuotaSlotInTx(tx, r.id, 'SENT', now);
      }
    }
    if (expiredUnknownIds.length > 0) {
      await tx.update(emailCampaignRecipients).set({
        status: 'UNKNOWN',
        failureType: 'UNKNOWN',
        retryable: false,
        lastAttemptAt: now,
        lastError: 'Lease expired after SMTP submission before cancellation; marked UNKNOWN.',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(inArray(emailCampaignRecipients.id, expiredUnknownIds));
      await markStaleRecipientReservationsUnknownInTx(tx, expiredUnknownIds, now);
    }

    const counts = await tx.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId))
      .groupBy(emailCampaignRecipients.status);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;

    const nextGeneration = campaign.dispatchGeneration + 1;
    const [row] = await tx.update(emailCampaigns).set({
      status: 'CANCELLED',
      dispatchGeneration: nextGeneration,
      cancelledAt: now,
      pauseReason: 'Cancelled by administrator',
      processingLockId: null,
      processingLockExpiresAt: null,
      totalAccepted: byStatus.SENT ?? 0,
      totalFailed: byStatus.FAILED ?? 0,
      totalSkipped: byStatus.SKIPPED ?? 0,
      totalUnknown: byStatus.UNKNOWN ?? 0,
      totalPending: byStatus.PROCESSING ?? 0,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    const outbox = await enqueueOutboxEvent(tx, {
      aggregateType: 'email_campaign',
      aggregateId: campaignId,
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_CANCEL,
      idempotencyKey: `campaign:${campaignId}:cancel:gen-${nextGeneration}`,
      payload: {
        campaignId,
        eventId,
        generation: nextGeneration,
        requestedBy: actor.identifier,
      },
    });

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.cancelled', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status, generation: nextGeneration, outboxId: outbox.id });
    return { updated: row, outboxId: outbox.id };
  });

  await tryDispatchOutboxNow([outboxId]);
  return toCampaignDto(updated);
}

export async function retryFailedRecipients(
  eventId: string,
  campaignId: string,
  actor: AdminActor,
  options: { includePermanent?: boolean; recipientIds?: string[]; autoStart?: boolean } = {},
) {
  const now = clock.now();
  if (options.autoStart) {
    assertSmtpConfigured();
    await reconcileExpiredQuotaReservations(now);
  }

  const { result, outboxId } = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status === 'CANCELLED') {
      throw conflict('Cancelled campaigns cannot be retried', 'INVALID_CAMPAIGN_STATUS');
    }

    const conds: SQL[] = [
      eq(emailCampaignRecipients.campaignId, campaignId),
      eq(emailCampaignRecipients.status, 'FAILED'),
    ];
    if (!options.includePermanent) {
      conds.push(or(isNull(emailCampaignRecipients.failureType), ne(emailCampaignRecipients.failureType, 'PERMANENT'))!);
    }
    if (options.recipientIds?.length) {
      conds.push(inArray(emailCampaignRecipients.id, options.recipientIds));
    }

    const retried = await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: null,
      smtpSubmittedAt: null,
      processingStepId: null,
      failureType: null,
      retryable: false,
      lastError: null,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(...conds))
      .returning({ id: emailCampaignRecipients.id });

    if (retried.length === 0) {
      throw conflict('There are no eligible failed recipients to retry', 'NO_FAILED_RECIPIENTS');
    }

    const counts = await tx.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId))
      .groupBy(emailCampaignRecipients.status);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;

    let nextStatus: EmailCampaignStatus =
      campaign.status === 'COMPLETED' || campaign.status === 'FAILED' ? 'READY' : campaign.status;
    let nextGeneration = campaign.dispatchGeneration;
    let outboxIdLocal: string | null = null;

    if (options.autoStart && nextStatus !== 'SENDING') {
      const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone, now, tx);
      if (quota.remainingToday <= 0) {
        throw conflict('Daily email quota reached. Retried recipients are queued; resume after daily reset.', 'DAILY_QUOTA_EXHAUSTED');
      }
      nextStatus = 'SENDING';
    }

    if (nextStatus === 'SENDING') {
      nextGeneration = campaign.dispatchGeneration + 1;
      const outbox = await enqueueOutboxEvent(tx, {
        aggregateType: 'email_campaign',
        aggregateId: campaignId,
        eventName: MAIL_EVENT_NAMES.CAMPAIGN_BATCH,
        idempotencyKey: `campaign:${campaignId}:retry:gen-${nextGeneration}`,
        payload: {
          campaignId,
          eventId,
          generation: nextGeneration,
          batchIndex: 0,
          reason: 'RETRY_FAILED',
        },
      });
      outboxIdLocal = outbox.id;
    }

    const [row] = await tx.update(emailCampaigns).set({
      status: nextStatus,
      dispatchGeneration: nextGeneration,
      startedAt: nextStatus === 'SENDING' ? (campaign.startedAt ?? now) : campaign.startedAt,
      pausedAt: nextStatus === 'SENDING' ? null : campaign.pausedAt,
      pauseReason: nextStatus === 'SENDING' ? null : campaign.pauseReason,
      completedAt: null,
      failedAt: null,
      totalAccepted: byStatus.SENT ?? 0,
      totalFailed: byStatus.FAILED ?? 0,
      totalSkipped: byStatus.SKIPPED ?? 0,
      totalUnknown: byStatus.UNKNOWN ?? 0,
      totalPending: (byStatus.PENDING ?? 0) + (byStatus.PROCESSING ?? 0),
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.retried', 'mail_campaign', campaignId,
      { status: campaign.status }, { retriedCount: retried.length, status: row.status, includePermanent: Boolean(options.includePermanent) });
    return { result: { campaign: toCampaignDto(row), retriedCount: retried.length }, outboxId: outboxIdLocal };
  });

  if (outboxId) {
    await tryDispatchOutboxNow([outboxId]);
  }
  return result;
}

export async function getRecipientDetails(eventId: string, campaignId: string, recipientId: string) {
  const [recipient] = await db.select().from(emailCampaignRecipients)
    .where(and(
      eq(emailCampaignRecipients.id, recipientId),
      eq(emailCampaignRecipients.campaignId, campaignId),
      eq(emailCampaignRecipients.eventId, eventId),
    ))
    .limit(1);
  if (!recipient) throw notFound('Campaign recipient');

  const [attempts, reservations] = await Promise.all([
    db.select().from(emailSendAttempts)
      .where(eq(emailSendAttempts.recipientId, recipientId))
      .orderBy(desc(emailSendAttempts.createdAt)),
    db.select().from(emailQuotaReservations)
      .where(eq(emailQuotaReservations.recipientId, recipientId))
      .orderBy(desc(emailQuotaReservations.createdAt)),
  ]);

  return {
    id: recipient.id,
    campaignId: recipient.campaignId,
    eventId: recipient.eventId,
    attendeeId: recipient.attendeeId,
    recipientEmail: recipient.recipientEmail,
    recipientName: recipient.recipientName,
    orderId: recipient.orderIdSnapshot,
    scanId: recipient.scanIdSnapshot,
    status: recipient.status,
    attempts: recipient.attempts,
    lastAttemptAt: recipient.lastAttemptAt,
    nextAttemptAt: recipient.nextAttemptAt,
    sentAt: recipient.sentAt,
    smtpSubmittedAt: recipient.smtpSubmittedAt,
    providerMessageId: recipient.providerMessageId,
    failureType: recipient.failureType,
    retryable: recipient.retryable,
    lastError: recipient.lastError,
    resolvedAt: recipient.resolvedAt,
    resolvedBy: recipient.resolvedBy,
    resolutionNote: recipient.resolutionNote,
    attemptHistory: attempts,
    quotaReservations: reservations,
  };
}

export async function resolveUnknownRecipient(
  eventId: string,
  campaignId: string,
  recipientId: string,
  input:
    | { resolution: 'MARK_SENT'; providerMessageId?: string; note?: string }
    | { resolution: 'MARK_FAILED'; releaseQuota: boolean; note?: string }
    | { resolution: 'MARK_SKIPPED'; releaseQuota: boolean; note?: string }
    | { resolution: 'REQUEUE'; confirmNotSent: true; autoStart: boolean; note?: string },
  actor: AdminActor,
) {
  const now = clock.now();
  if (input.resolution === 'REQUEUE' && input.autoStart) {
    assertSmtpConfigured();
    await reconcileExpiredQuotaReservations(now);
  }

  const { recipient: updatedRecipient, campaign: updatedCampaign, outboxId } = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    const [recipient] = await tx.select().from(emailCampaignRecipients)
      .where(and(eq(emailCampaignRecipients.id, recipientId), eq(emailCampaignRecipients.campaignId, campaignId)))
      .for('update');
    if (!recipient) throw notFound('Campaign recipient');

    if (recipient.status !== 'UNKNOWN') {
      throw conflict(`Only UNKNOWN recipients can be resolved (current status: ${recipient.status})`, 'INVALID_RECIPIENT_STATUS');
    }

    let nextRecipientStatus: EmailRecipientStatus;
    let quotaResolution: 'MARK_SENT' | 'RELEASE' | 'KEEP_UNKNOWN' = 'KEEP_UNKNOWN';
    let patch: Partial<typeof emailCampaignRecipients.$inferInsert> = {
      resolvedAt: now,
      resolvedBy: actor.identifier,
      resolutionNote: input.note ?? null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    };

    if (input.resolution === 'MARK_SENT') {
      nextRecipientStatus = 'SENT';
      quotaResolution = 'MARK_SENT';
      patch = {
        ...patch,
        status: 'SENT',
        sentAt: recipient.lastAttemptAt ?? now,
        providerMessageId: input.providerMessageId ?? recipient.providerMessageId,
        failureType: null,
        retryable: false,
        lastError: null,
      };
    } else if (input.resolution === 'MARK_FAILED') {
      nextRecipientStatus = 'FAILED';
      quotaResolution = input.releaseQuota ? 'RELEASE' : 'KEEP_UNKNOWN';
      patch = {
        ...patch,
        status: 'FAILED',
        failureType: 'PERMANENT',
        retryable: false,
      };
    } else if (input.resolution === 'MARK_SKIPPED') {
      nextRecipientStatus = 'SKIPPED';
      quotaResolution = input.releaseQuota ? 'RELEASE' : 'KEEP_UNKNOWN';
      patch = {
        ...patch,
        status: 'SKIPPED',
        failureType: null,
        retryable: false,
      };
    } else {
      nextRecipientStatus = 'PENDING';
      quotaResolution = 'RELEASE';
      patch = {
        ...patch,
        status: 'PENDING',
        smtpSubmittedAt: null,
        processingStepId: null,
        nextAttemptAt: null,
        failureType: null,
        retryable: false,
        lastError: null,
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
      };
    }

    const [savedRecipient] = await tx.update(emailCampaignRecipients).set(patch)
      .where(eq(emailCampaignRecipients.id, recipientId))
      .returning();

    // Update quota reservation before evaluating remaining capacity for autoStart.
    await resolveUnknownQuotaReservationInTx(tx, recipientId, quotaResolution, now);

    const counts = await tx.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId))
      .groupBy(emailCampaignRecipients.status);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;

    const totalAccepted = byStatus.SENT ?? 0;
    const totalFailed = byStatus.FAILED ?? 0;
    const totalSkipped = byStatus.SKIPPED ?? 0;
    const totalUnknown = byStatus.UNKNOWN ?? 0;
    const totalPending = (byStatus.PENDING ?? 0) + (byStatus.PROCESSING ?? 0);

    let nextCampaignStatus = campaign.status;
    let nextGeneration = campaign.dispatchGeneration;
    let completedAt = nextRecipientStatus === 'PENDING' ? null : campaign.completedAt;
    let failedAt = nextRecipientStatus === 'PENDING' ? null : campaign.failedAt;
    let pausedAt = campaign.pausedAt;
    let pauseReason = campaign.pauseReason;
    let startedAt = campaign.startedAt;
    let outboxIdLocal: string | null = null;

    if (nextRecipientStatus === 'PENDING') {
      if (input.resolution === 'REQUEUE' && input.autoStart && campaign.status !== 'CANCELLED') {
        if (campaign.status !== 'SENDING') {
          const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone, now, tx);
          if (quota.remainingToday <= 0) {
            throw conflict('Daily email quota reached. Recipient was not requeued; resume after daily reset.', 'DAILY_QUOTA_EXHAUSTED');
          }
        }
        nextCampaignStatus = 'SENDING';
        startedAt = campaign.startedAt ?? now;
        pausedAt = null;
        pauseReason = null;
      } else if (campaign.status === 'COMPLETED' || campaign.status === 'FAILED') {
        nextCampaignStatus = 'READY';
      }
      if (nextCampaignStatus === 'SENDING') {
        nextGeneration = campaign.dispatchGeneration + 1;
        const outbox = await enqueueOutboxEvent(tx, {
          aggregateType: 'email_campaign',
          aggregateId: campaignId,
          eventName: MAIL_EVENT_NAMES.CAMPAIGN_BATCH,
          idempotencyKey: `campaign:${campaignId}:resolve-requeue:gen-${nextGeneration}`,
          payload: {
            campaignId,
            eventId,
            generation: nextGeneration,
            batchIndex: 0,
            reason: 'UNKNOWN_REQUEUED',
          },
        });
        outboxIdLocal = outbox.id;
      }
    } else if (campaign.status === 'SENDING' && totalPending === 0 && totalUnknown === 0) {
      if (totalAccepted === 0 && totalFailed > 0) {
        nextCampaignStatus = 'FAILED';
        failedAt = now;
      } else {
        nextCampaignStatus = 'COMPLETED';
        completedAt = now;
      }
      pausedAt = null;
      pauseReason = null;
    }

    const [savedCampaign] = await tx.update(emailCampaigns).set({
      status: nextCampaignStatus,
      dispatchGeneration: nextGeneration,
      startedAt,
      pausedAt,
      pauseReason,
      completedAt,
      failedAt,
      totalAccepted,
      totalFailed,
      totalSkipped,
      totalUnknown,
      totalPending,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_recipient.unknown_resolved', 'mail_campaign_recipient', recipientId,
      { status: recipient.status },
      { resolution: input.resolution, status: savedRecipient.status, note: input.note ?? null });

    return {
      recipient: savedRecipient,
      campaign: savedCampaign,
      outboxId: outboxIdLocal,
    };
  });

  if (outboxId) {
    await tryDispatchOutboxNow([outboxId]);
  }

  return {
    recipient: {
      id: updatedRecipient.id,
      campaignId: updatedRecipient.campaignId,
      status: updatedRecipient.status,
      resolvedAt: updatedRecipient.resolvedAt,
      resolvedBy: updatedRecipient.resolvedBy,
      resolutionNote: updatedRecipient.resolutionNote,
    },
    campaign: toCampaignDto(updatedCampaign),
  };
}
