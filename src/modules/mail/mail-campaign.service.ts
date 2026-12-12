import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../config/database';
import { env } from '../../config/env';
import {
  attendeeFieldDefinitions, attendees, emailCampaignRecipients, emailCampaigns, events,
  type Attendee, type AttendeeFieldDefinition, type EmailCampaign, type EmailCampaignStatus, type EmailRecipientStatus,
} from '../../db/schema';
import { AppError, conflict, notFound, unprocessable } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { offsetOf, pageResult } from '../../utils/pagination';
import { isFieldValueValid } from '../attendees/attendee-validation.service';
import { recordEventAudit, type AdminActor } from '../attendees/event-audit.service';
import { codeAttachmentFilename, generateCodeDataUri, generateCodePngBuffer, INLINE_CODE_CID } from './mail-code.service';
import {
  finalizeDailyQuotaSlot, getDailyQuotaStatus, reserveDailyQuotaSlot, reserveGlobalRateLimitSlot,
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
  const quota = await getDailyQuotaStatus(getSenderScope(), env.MAIL_DAILY_LIMIT, env.MAIL_TIMEZONE);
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

    const recipientRows = [
      ...eligibility.eligible.map(({ attendee, email }) => ({
        campaignId: created.id,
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
        campaignId: created.id,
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
        campaignId: created.id,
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
        campaignId: created.id,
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
    createdBy: c.createdBy,
    startedAt: c.startedAt,
    pausedAt: c.pausedAt,
    completedAt: c.completedAt,
    lastProcessedAt: c.lastProcessedAt,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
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

export async function getCampaignDetails(eventId: string, campaignId: string) {
  const [campaign] = await db.select().from(emailCampaigns)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
    .limit(1);
  if (!campaign) throw notFound('Email campaign');

  const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone);

  return {
    ...toCampaignDto(campaign),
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
      nextResetAt: quota.nextResetAt,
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

  const updated = await db.transaction(async (tx) => {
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

    const [row] = await tx.update(emailCampaigns).set({
      status: 'SENDING',
      startedAt: campaign.startedAt ?? now,
      pausedAt: null,
      pauseReason: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.started', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status });
    return row;
  });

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

    // Release any active PROCESSING leases back to PENDING so nothing stays stuck.
    await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(eq(emailCampaignRecipients.campaignId, campaignId), eq(emailCampaignRecipients.status, 'PROCESSING')));

    const [row] = await tx.update(emailCampaigns).set({
      status: 'PAUSED',
      pausedAt: now,
      pauseReason: 'Paused manually by administrator',
      processingLockId: null,
      processingLockExpiresAt: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.paused', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status });
    return row;
  });

  return toCampaignDto(updated);
}

export async function resumeCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  assertSmtpConfigured();
  const now = clock.now();

  const updated = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status !== 'PAUSED' && campaign.status !== 'PAUSED_DAILY_LIMIT' && campaign.status !== 'FAILED') {
      throw conflict(`Campaign in status ${campaign.status} cannot be resumed`, 'INVALID_CAMPAIGN_STATUS');
    }

    // Recover any expired or leftover PROCESSING rows to PENDING before checking counts.
    await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(eq(emailCampaignRecipients.campaignId, campaignId), eq(emailCampaignRecipients.status, 'PROCESSING')));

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

    const [row] = await tx.update(emailCampaigns).set({
      status: 'SENDING',
      startedAt: campaign.startedAt ?? now,
      pausedAt: null,
      pauseReason: null,
      totalPending: pendingCount,
      processingLockId: null,
      processingLockExpiresAt: null,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.resumed', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status, remainingToday: quota.remainingToday });
    return row;
  });

  return toCampaignDto(updated);
}

export async function cancelCampaign(eventId: string, campaignId: string, actor: AdminActor) {
  const updated = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status === 'CANCELLED' || campaign.status === 'COMPLETED') {
      throw conflict(`Campaign in status ${campaign.status} cannot be cancelled`, 'INVALID_CAMPAIGN_STATUS');
    }

    await tx.update(emailCampaignRecipients).set({
      status: 'SKIPPED',
      lastError: 'Campaign cancelled by administrator',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(
      eq(emailCampaignRecipients.campaignId, campaignId),
      inArray(emailCampaignRecipients.status, ['PENDING', 'PROCESSING']),
    ));

    const counts = await tx.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId))
      .groupBy(emailCampaignRecipients.status);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;

    const [row] = await tx.update(emailCampaigns).set({
      status: 'CANCELLED',
      pauseReason: 'Cancelled by administrator',
      processingLockId: null,
      processingLockExpiresAt: null,
      totalAccepted: byStatus.SENT ?? 0,
      totalFailed: byStatus.FAILED ?? 0,
      totalSkipped: byStatus.SKIPPED ?? 0,
      totalUnknown: byStatus.UNKNOWN ?? 0,
      totalPending: 0,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.cancelled', 'mail_campaign', campaignId,
      { status: campaign.status }, { status: row.status });
    return row;
  });

  return toCampaignDto(updated);
}

export async function retryFailedRecipients(eventId: string, campaignId: string, actor: AdminActor) {
  const updated = await db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    if (campaign.status === 'CANCELLED') {
      throw conflict('Cancelled campaigns cannot be retried', 'INVALID_CAMPAIGN_STATUS');
    }

    const retried = await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: null,
      failureType: null,
      retryable: false,
      lastError: null,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(and(eq(emailCampaignRecipients.campaignId, campaignId), eq(emailCampaignRecipients.status, 'FAILED')))
      .returning({ id: emailCampaignRecipients.id });

    if (retried.length === 0) {
      throw conflict('There are no failed recipients to retry', 'NO_FAILED_RECIPIENTS');
    }

    const counts = await tx.select({
      status: emailCampaignRecipients.status,
      n: count(),
    }).from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, campaignId))
      .groupBy(emailCampaignRecipients.status);
    const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Partial<Record<EmailRecipientStatus, number>>;

    const nextStatus: EmailCampaignStatus =
      campaign.status === 'COMPLETED' || campaign.status === 'FAILED' ? 'READY' : campaign.status;

    const [row] = await tx.update(emailCampaigns).set({
      status: nextStatus,
      completedAt: null,
      totalAccepted: byStatus.SENT ?? 0,
      totalFailed: byStatus.FAILED ?? 0,
      totalSkipped: byStatus.SKIPPED ?? 0,
      totalUnknown: byStatus.UNKNOWN ?? 0,
      totalPending: byStatus.PENDING ?? 0,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    await recordEventAudit(tx, eventId, actor, 'mail_campaign.retried', 'mail_campaign', campaignId,
      { status: campaign.status }, { retriedCount: retried.length, status: row.status });
    return { campaign: toCampaignDto(row), retriedCount: retried.length };
  });

  return updated;
}
