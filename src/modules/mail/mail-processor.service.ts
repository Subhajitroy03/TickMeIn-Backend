import crypto from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import {
  emailCampaignRecipients, emailCampaigns, emailQuotaReservations, emailSendAttempts, events,
  type EmailCampaign, type EmailCampaignRecipient, type EmailRecipientStatus, type EventRow,
} from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { logger } from '../../utils/logger';
import { recordEventAudit, type AdminActor } from '../attendees/event-audit.service';
import { codeAttachmentFilename, generateCodePngBuffer, INLINE_CODE_CID } from './mail-code.service';
import {
  finalizeDailyQuotaSlotInTx, getDailyQuotaStatus, markStaleRecipientReservationsUnknownInTx,
  reconcileExpiredQuotaReservations, releaseStaleRecipientReservations, reserveDailyQuotaSlot,
  reserveGlobalRateLimitSlot,
} from './mail-quota.service';
import { renderPersonalizedEmail } from './mail-template.service';
import {
  assertSmtpConfigured, classifySmtpError, formatFromHeader, getMailTransport, getSenderScope,
  type ClassifiedSmtpError,
} from './mail-transport.service';
import { toCampaignDto } from './mail-campaign.service';

export type BatchStopReason =
  | 'COMPLETED'
  | 'BATCH_LIMIT'
  | 'TIME_BUDGET'
  | 'DAILY_QUOTA'
  | 'RATE_LIMIT'
  | 'AUTH_ERROR'
  | 'TLS_ERROR'
  | 'EXTERNAL_STATUS_CHANGE'
  | 'NO_ELIGIBLE_PENDING';

export interface ProcessBatchResult {
  campaign: ReturnType<typeof toCampaignDto>;
  status: EmailCampaign['status'];
  pauseReason: string | null;
  stoppedReason: BatchStopReason;
  elapsedMs: number;
  processedInBatch: number;
  acceptedInBatch: number;
  failedInBatch: number;
  retriedInBatch: number;
  unknownInBatch: number;
  dailyLimit: number;
  acceptedToday: number;
  campaignAcceptedToday: number;
  testAcceptedToday: number;
  usedToday: number;
  remainingToday: number;
  totalAccepted: number;
  totalPending: number;
  totalFailed: number;
  totalUnknown: number;
  totalSkipped: number;
  hasMore: boolean;
  rateLimited: boolean;
  retryAfterMs?: number;
  nextResetAt?: Date;
  message: string;
}

export interface CampaignStateOverride {
  status?: EmailCampaign['status'];
  pauseReason?: string | null;
  pausedAt?: Date | null;
}

export interface PreparedSendTicket {
  campaignId: string;
  eventId: string;
  recipientId: string;
  workerId: string;
  quotaReservationId: string;
  attemptNumber: number;
  processingStepId: string;
  recipientEmail: string;
  recipientName: string;
  orderIdSnapshot: string;
  scanIdSnapshot: string;
  customValuesSnapshot: Record<string, unknown>;
  subject: string;
  htmlBody: string;
  textBody: string;
  codeFormat: 'BARCODE' | 'QR';
  hasInlinePlaceholder: boolean;
  eventName: string;
  eventDate: string;
  startedAtIso: string;
}

export type PrepareNextResult =
  | { kind: 'SEND'; ticket: PreparedSendTicket }
  | { kind: 'DUPLICATE_RECONCILED' }
  | { kind: 'SKIPPED'; recipientId: string }
  | {
    kind: 'STOP';
    reason: BatchStopReason;
    message: string;
    retryAfterMs?: number;
    nextResetAt?: Date;
    override?: CampaignStateOverride;
  };

export type SmtpStepOutcome =
  | { kind: 'ALREADY_SENT'; messageId: string | null; durationMs: number }
  | { kind: 'NO_LONGER_PROCESSING'; status: string; durationMs: number }
  | { kind: 'AMBIGUOUS_CRASH_RECOVERY'; message: string; durationMs: number }
  | { kind: 'ACCEPTED'; messageId: string | null; durationMs: number; recoveredFromRow?: boolean }
  | { kind: 'SMTP_ERROR'; classified: ClassifiedSmtpError; durationMs: number };

export interface PersistOutcomeResult {
  alreadyFinalized?: boolean;
  outcome: 'ACCEPTED' | 'FAILED' | 'RETRY_SCHEDULED' | 'UNKNOWN' | 'PAUSED' | 'RATE_LIMITED' | 'SKIPPED';
  stopReason?: BatchStopReason;
  retryAfterMs?: number;
  override?: CampaignStateOverride;
  message?: string;
}

export async function acquireCampaignLock(
  eventId: string,
  campaignId: string,
  workerId: string,
  now: Date,
  options: { inngestRunId?: string; expectedGeneration?: number; throwOnConflict?: boolean } = {},
) {
  const lockExpiresAt = new Date(now.getTime() + env.MAIL_LEASE_SECONDS * 1000);
  const throwOnConflict = options.throwOnConflict ?? true;

  return db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    const [event] = await tx.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!event) throw notFound('Event');

    if (
      options.expectedGeneration !== undefined
      && campaign.dispatchGeneration !== options.expectedGeneration
    ) {
      return { kind: 'stale_generation' as const, campaign, event };
    }

    if (campaign.status === 'PAUSED_DAILY_LIMIT') {
      return { kind: 'already_daily_paused' as const, campaign, event };
    }
    if (campaign.status !== 'SENDING') {
      if (!throwOnConflict) {
        return { kind: 'not_sending' as const, campaign, event };
      }
      throw conflict(`Campaign in status ${campaign.status} is not actively sending`, 'INVALID_CAMPAIGN_STATUS');
    }

    if (
      campaign.processingLockId
      && campaign.processingLockExpiresAt
      && campaign.processingLockExpiresAt > now
    ) {
      if (!throwOnConflict) {
        return { kind: 'locked_by_other' as const, campaign, event };
      }
      throw conflict('This campaign is already being processed by another worker', 'CAMPAIGN_PROCESSING_ACTIVE');
    }

    const [locked] = await tx.update(emailCampaigns).set({
      processingLockId: workerId,
      processingLockExpiresAt: lockExpiresAt,
      ...(options.inngestRunId ? { inngestRunId: options.inngestRunId } : {}),
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    return { kind: 'acquired' as const, campaign: locked, event };
  });
}

export async function releaseCampaignLock(campaignId: string, workerId: string): Promise<void> {
  await db.update(emailCampaigns).set({
    processingLockId: null,
    processingLockExpiresAt: null,
  }).where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.processingLockId, workerId)))
    .catch((releaseErr) => logger.error({ releaseErr, campaignId }, 'Failed to release campaign lock'));
}

/**
 * Recovers stale PROCESSING recipient leases safely:
 * - Pre-SMTP crash (`smtpSubmittedAt IS NULL`): safe to return to PENDING and release quota.
 * - Post-SMTP crash (`smtpSubmittedAt IS NOT NULL`): ambiguous outcome -> mark UNKNOWN and preserve quota!
 */
export async function recoverStaleProcessingRecipients(
  campaignId?: string,
  now = clock.now(),
  inngestRunId?: string,
): Promise<{ recoveredPending: number; markedUnknown: number; affectedCampaignIds: string[] }> {
  const conds: SQL[] = [
    eq(emailCampaignRecipients.status, 'PROCESSING'),
    lte(emailCampaignRecipients.leaseExpiresAt, now),
  ];
  if (campaignId) {
    conds.push(eq(emailCampaignRecipients.campaignId, campaignId));
  }

  const staleRows = await db.select().from(emailCampaignRecipients).where(and(...conds));
  if (staleRows.length === 0) {
    return { recoveredPending: 0, markedUnknown: 0, affectedCampaignIds: [] };
  }

  const preSmtp = staleRows.filter((r) => r.smtpSubmittedAt === null);
  const postSmtp = staleRows.filter((r) => r.smtpSubmittedAt !== null);
  const affectedCampaignIds = [...new Set(staleRows.map((r) => r.campaignId))];

  if (preSmtp.length > 0) {
    const preIds = preSmtp.map((r) => r.id);
    const campaignStatuses = await db.select({ id: emailCampaigns.id, status: emailCampaigns.status })
      .from(emailCampaigns)
      .where(inArray(emailCampaigns.id, [...new Set(preSmtp.map((r) => r.campaignId))]));
    const cancelledSet = new Set(campaignStatuses.filter((c) => c.status === 'CANCELLED').map((c) => c.id));

    const preCancelledIds = preSmtp.filter((r) => cancelledSet.has(r.campaignId)).map((r) => r.id);
    const preActiveIds = preSmtp.filter((r) => !cancelledSet.has(r.campaignId)).map((r) => r.id);

    if (preActiveIds.length > 0) {
      await db.update(emailCampaignRecipients).set({
        status: 'PENDING',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(and(
        inArray(emailCampaignRecipients.id, preActiveIds),
        eq(emailCampaignRecipients.status, 'PROCESSING'),
        isNull(emailCampaignRecipients.smtpSubmittedAt),
      ));
    }
    if (preCancelledIds.length > 0) {
      await db.update(emailCampaignRecipients).set({
        status: 'SKIPPED',
        lastError: 'Campaign cancelled before SMTP submission',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(and(
        inArray(emailCampaignRecipients.id, preCancelledIds),
        eq(emailCampaignRecipients.status, 'PROCESSING'),
        isNull(emailCampaignRecipients.smtpSubmittedAt),
      ));
    }
    await releaseStaleRecipientReservations(preIds, now);
  }

  if (postSmtp.length > 0) {
    const confirmedRows = postSmtp.filter((r) => Boolean(r.providerMessageId));
    const ambiguousRows = postSmtp.filter((r) => !r.providerMessageId);

    if (confirmedRows.length > 0) {
      const confirmedIds = confirmedRows.map((r) => r.id);
      await db.transaction(async (tx) => {
        const updated = await tx.update(emailCampaignRecipients).set({
          status: 'SENT',
          attempts: sql`${emailCampaignRecipients.attempts} + 1`,
          lastAttemptAt: now,
          nextAttemptAt: null,
          sentAt: now,
          failureType: null,
          retryable: false,
          lastError: null,
          processingStepId: null,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        }).where(and(
          inArray(emailCampaignRecipients.id, confirmedIds),
          eq(emailCampaignRecipients.status, 'PROCESSING'),
        )).returning();

        for (const row of updated) {
          const [res] = await tx.select({ id: emailQuotaReservations.id }).from(emailQuotaReservations)
            .where(and(
              eq(emailQuotaReservations.recipientId, row.id),
              inArray(emailQuotaReservations.status, ['RESERVED', 'UNKNOWN']),
            ))
            .orderBy(desc(emailQuotaReservations.createdAt))
            .limit(1);
          if (res) {
            await finalizeDailyQuotaSlotInTx(tx, res.id, 'SENT', now);
          }
          await tx.insert(emailSendAttempts).values({
            campaignId: row.campaignId,
            recipientId: row.id,
            eventId: row.eventId,
            attemptNumber: row.attempts,
            workerId: row.lockedBy ?? 'lease-reconciler',
            inngestRunId: inngestRunId ?? null,
            quotaReservationId: res?.id ?? null,
            outcome: 'ACCEPTED',
            failureType: null,
            retryable: false,
            smtpResponseCode: 250,
            providerMessageId: row.providerMessageId,
            errorMessage: null,
            durationMs: null,
            startedAt: row.smtpSubmittedAt ?? row.lockedAt ?? now,
            finishedAt: now,
          });
        }
      });
    }

    if (ambiguousRows.length > 0) {
      const postIds = ambiguousRows.map((r) => r.id);
      await db.transaction(async (tx) => {
        const updated = await tx.update(emailCampaignRecipients).set({
          status: 'UNKNOWN',
          attempts: sql`${emailCampaignRecipients.attempts} + 1`,
          lastAttemptAt: now,
          nextAttemptAt: null,
          failureType: 'UNKNOWN',
          retryable: false,
          lastError: 'Worker lease expired after SMTP submission started; outcome ambiguous (manual review required).',
          processingStepId: null,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        }).where(and(
          inArray(emailCampaignRecipients.id, postIds),
          eq(emailCampaignRecipients.status, 'PROCESSING'),
        )).returning();

        for (const row of updated) {
          const [res] = await tx.select({ id: emailQuotaReservations.id }).from(emailQuotaReservations)
            .where(and(
              eq(emailQuotaReservations.recipientId, row.id),
              inArray(emailQuotaReservations.status, ['RESERVED', 'UNKNOWN']),
            ))
            .orderBy(desc(emailQuotaReservations.createdAt))
            .limit(1);

          await tx.insert(emailSendAttempts).values({
            campaignId: row.campaignId,
            recipientId: row.id,
            eventId: row.eventId,
            attemptNumber: row.attempts,
            workerId: row.lockedBy ?? 'lease-reconciler',
            inngestRunId: inngestRunId ?? null,
            quotaReservationId: res?.id ?? null,
            outcome: 'AMBIGUOUS_UNKNOWN',
            failureType: 'UNKNOWN',
            retryable: false,
            smtpResponseCode: null,
            providerMessageId: null,
            errorMessage: row.lastError,
            durationMs: null,
            startedAt: row.smtpSubmittedAt ?? row.lockedAt ?? now,
            finishedAt: now,
          });
        }
        await markStaleRecipientReservationsUnknownInTx(tx, postIds, now);
      });
    }
  }

  return {
    recoveredPending: preSmtp.length,
    markedUnknown: postSmtp.length,
    affectedCampaignIds,
  };
}

export async function claimNextRecipient(
  campaignId: string,
  workerId: string,
  now: Date,
): Promise<EmailCampaignRecipient | null> {
  const leaseExpiresAt = new Date(now.getTime() + env.MAIL_LEASE_SECONDS * 1000);
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(emailCampaignRecipients)
      .where(and(
        eq(emailCampaignRecipients.campaignId, campaignId),
        eq(emailCampaignRecipients.status, 'PENDING'),
        or(isNull(emailCampaignRecipients.nextAttemptAt), lte(emailCampaignRecipients.nextAttemptAt, now)),
      ))
      .orderBy(emailCampaignRecipients.createdAt, emailCampaignRecipients.orderIdSnapshot, emailCampaignRecipients.id)
      .limit(1)
      .for('update', { skipLocked: true });

    const candidate = rows[0];
    if (!candidate) return null;

    const processingStepId = `${candidate.id}:${candidate.attempts + 1}:${workerId}`;
    const [claimed] = await tx.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      smtpSubmittedAt: null,
      processingStepId,
      lockedAt: now,
      lockedBy: workerId,
      leaseExpiresAt,
    }).where(eq(emailCampaignRecipients.id, candidate.id)).returning();

    return claimed;
  });
}

export async function releaseRecipientLease(recipientId: string): Promise<void> {
  await db.update(emailCampaignRecipients).set({
    status: 'PENDING',
    smtpSubmittedAt: null,
    processingStepId: null,
    lockedAt: null,
    lockedBy: null,
    leaseExpiresAt: null,
  }).where(and(
    eq(emailCampaignRecipients.id, recipientId),
    eq(emailCampaignRecipients.status, 'PROCESSING'),
    isNull(emailCampaignRecipients.smtpSubmittedAt),
  ));
}

async function reconcileDuplicateBlockedRecipient(recipientId: string, now: Date): Promise<void> {
  const [existing] = await db.select().from(emailQuotaReservations)
    .where(and(
      eq(emailQuotaReservations.recipientId, recipientId),
      inArray(emailQuotaReservations.status, ['ACCEPTED', 'UNKNOWN', 'RESERVED']),
    ))
    .limit(1);

  if (existing?.status === 'ACCEPTED') {
    await db.update(emailCampaignRecipients).set({
      status: 'SENT',
      sentAt: existing.updatedAt,
      failureType: null,
      retryable: false,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(eq(emailCampaignRecipients.id, recipientId));
  } else {
    await db.update(emailCampaignRecipients).set({
      status: 'UNKNOWN',
      failureType: 'UNKNOWN',
      retryable: false,
      lastAttemptAt: now,
      lastError: 'Recipient already has an ambiguous or active quota reservation; prevented duplicate send.',
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(eq(emailCampaignRecipients.id, recipientId));
  }
}

export async function prepareNextRecipientForSend(params: {
  campaign: EmailCampaign;
  event: EventRow;
  workerId: string;
  senderScope: string;
  expectedGeneration?: number;
  now?: Date;
}): Promise<PrepareNextResult> {
  const stepNow = params.now ?? clock.now();
  const { campaign, event, workerId, senderScope } = params;

  const [liveCampaign] = await db.select({
    status: emailCampaigns.status,
    dispatchGeneration: emailCampaigns.dispatchGeneration,
    dailyLimit: emailCampaigns.dailyLimit,
    rateLimitPerMinute: emailCampaigns.rateLimitPerMinute,
    timezone: emailCampaigns.timezone,
  }).from(emailCampaigns).where(eq(emailCampaigns.id, campaign.id)).limit(1);

  if (
    !liveCampaign
    || liveCampaign.status !== 'SENDING'
    || (params.expectedGeneration !== undefined && liveCampaign.dispatchGeneration !== params.expectedGeneration)
  ) {
    return {
      kind: 'STOP',
      reason: 'EXTERNAL_STATUS_CHANGE',
      message: `Campaign status changed (${liveCampaign?.status ?? 'missing'}); stopping worker.`,
    };
  }

  const recipient = await claimNextRecipient(campaign.id, workerId, stepNow);
  if (!recipient) {
    return {
      kind: 'STOP',
      reason: 'NO_ELIGIBLE_PENDING',
      message: 'No immediately eligible recipients to process right now.',
    };
  }

  const quota = await reserveDailyQuotaSlot({
    senderScope,
    dailyLimit: liveCampaign.dailyLimit,
    tz: liveCampaign.timezone,
    now: stepNow,
    kind: 'CAMPAIGN',
    campaignId: campaign.id,
    recipientId: recipient.id,
  });

  if (!quota.reserved) {
    if (quota.duplicateBlocked) {
      await reconcileDuplicateBlockedRecipient(recipient.id, stepNow);
      return { kind: 'DUPLICATE_RECONCILED' };
    }
    await releaseRecipientLease(recipient.id);
    return {
      kind: 'STOP',
      reason: 'DAILY_QUOTA',
      nextResetAt: quota.nextResetAt,
      message: 'Daily email quota reached. Resume this campaign on the next day.',
      override: {
        status: 'PAUSED_DAILY_LIMIT',
        pausedAt: stepNow,
        pauseReason: 'Daily email quota reached. Resume this campaign on the next day.',
      },
    };
  }

  const rate = await reserveGlobalRateLimitSlot(senderScope, liveCampaign.rateLimitPerMinute, stepNow);
  if (!rate.allowed) {
    await db.transaction(async (tx) => {
      await finalizeDailyQuotaSlotInTx(tx, quota.reservationId, 'RELEASE', stepNow);
    });
    await releaseRecipientLease(recipient.id);
    return {
      kind: 'STOP',
      reason: 'RATE_LIMIT',
      retryAfterMs: rate.retryAfterMs,
      message: 'Global per-minute SMTP rate limit reached. Wait briefly before continuing.',
    };
  }

  if (!recipient.recipientEmail) {
    await db.transaction(async (tx) => {
      await finalizeDailyQuotaSlotInTx(tx, quota.reservationId, 'RELEASE', stepNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'SKIPPED',
        failureType: null,
        retryable: false,
        lastError: 'Missing email address',
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));
    });
    return { kind: 'SKIPPED', recipientId: recipient.id };
  }

  return {
    kind: 'SEND',
    ticket: {
      campaignId: campaign.id,
      eventId: event.id,
      recipientId: recipient.id,
      workerId,
      quotaReservationId: quota.reservationId,
      attemptNumber: recipient.attempts + 1,
      processingStepId: recipient.processingStepId ?? `${recipient.id}:${recipient.attempts + 1}:${workerId}`,
      recipientEmail: recipient.recipientEmail,
      recipientName: recipient.recipientName,
      orderIdSnapshot: recipient.orderIdSnapshot,
      scanIdSnapshot: recipient.scanIdSnapshot,
      customValuesSnapshot: recipient.customValuesSnapshot ?? {},
      subject: campaign.subject,
      htmlBody: campaign.htmlBody,
      textBody: campaign.textBody,
      codeFormat: campaign.codeFormat,
      hasInlinePlaceholder: /\{\{\s*code_image\s*\}\}/.test(campaign.htmlBody),
      eventName: event.eventName,
      eventDate: event.eventDate,
      startedAtIso: stepNow.toISOString(),
    },
  };
}

/**
 * Executes the external SMTP side effect with strict pre-submission DB fencing.
 * If a worker crashes after SMTP submission started (`smtpSubmittedAt IS NOT NULL`),
 * any Inngest retry refuses to blindly resend and reports AMBIGUOUS_CRASH_RECOVERY.
 */
export async function executeRecipientSmtpStep(ticket: PreparedSendTicket): Promise<SmtpStepOutcome> {
  assertSmtpConfigured();
  const stepStartMs = Date.now();
  const submitNow = clock.now();

  // Atomically persist the pre-submission fence BEFORE calling Nodemailer transport.sendMail.
  // Requires active lease ownership (lockedBy + processingStepId) and non-CANCELLED campaign status.
  const fenced = await db.update(emailCampaignRecipients).set({
    smtpSubmittedAt: submitNow,
    processingStepId: ticket.processingStepId,
    leaseExpiresAt: new Date(submitNow.getTime() + env.MAIL_LEASE_SECONDS * 1000),
  }).where(and(
    eq(emailCampaignRecipients.id, ticket.recipientId),
    eq(emailCampaignRecipients.status, 'PROCESSING'),
    eq(emailCampaignRecipients.lockedBy, ticket.workerId),
    eq(emailCampaignRecipients.processingStepId, ticket.processingStepId),
    isNull(emailCampaignRecipients.smtpSubmittedAt),
    sql`EXISTS (SELECT 1 FROM ${emailCampaigns} WHERE ${emailCampaigns.id} = ${ticket.campaignId} AND ${emailCampaigns.status} <> 'CANCELLED')`,
  )).returning({ id: emailCampaignRecipients.id });

  if (fenced.length === 0) {
    const [[currentRow], [camp]] = await Promise.all([
      db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.id, ticket.recipientId)).limit(1),
      db.select({ status: emailCampaigns.status }).from(emailCampaigns).where(eq(emailCampaigns.id, ticket.campaignId)).limit(1),
    ]);

    if (!currentRow) {
      return { kind: 'NO_LONGER_PROCESSING', status: 'MISSING', durationMs: Date.now() - stepStartMs };
    }
    if (currentRow.status === 'SENT') {
      return { kind: 'ALREADY_SENT', messageId: currentRow.providerMessageId, durationMs: Date.now() - stepStartMs };
    }
    if (currentRow.status !== 'PROCESSING') {
      return { kind: 'NO_LONGER_PROCESSING', status: currentRow.status, durationMs: Date.now() - stepStartMs };
    }
    if (currentRow.smtpSubmittedAt !== null) {
      if (currentRow.providerMessageId) {
        return {
          kind: 'ACCEPTED',
          messageId: currentRow.providerMessageId,
          durationMs: Date.now() - stepStartMs,
          recoveredFromRow: true,
        };
      }
      return {
        kind: 'AMBIGUOUS_CRASH_RECOVERY',
        message: 'SMTP submission was previously started and interrupted before outcome persistence; duplicate send prevented.',
        durationMs: Date.now() - stepStartMs,
      };
    }
    if (camp?.status === 'CANCELLED') {
      return { kind: 'NO_LONGER_PROCESSING', status: 'CANCELLED', durationMs: Date.now() - stepStartMs };
    }
    if (currentRow.lockedBy !== ticket.workerId || currentRow.processingStepId !== ticket.processingStepId) {
      return { kind: 'NO_LONGER_PROCESSING', status: 'LEASE_LOST', durationMs: Date.now() - stepStartMs };
    }
    return {
      kind: 'AMBIGUOUS_CRASH_RECOVERY',
      message: 'SMTP submission fence could not be acquired; duplicate send prevented.',
      durationMs: Date.now() - stepStartMs,
    };
  }

  const transport = getMailTransport();
  const attachmentFilename = codeAttachmentFilename(ticket.orderIdSnapshot);

  try {
    const pngBuffer = await generateCodePngBuffer(ticket.scanIdSnapshot, ticket.codeFormat);
    const rendered = renderPersonalizedEmail(
      { subject: ticket.subject, htmlBody: ticket.htmlBody, textBody: ticket.textBody },
      {
        name: ticket.recipientName,
        email: ticket.recipientEmail,
        orderId: ticket.orderIdSnapshot,
        scanId: ticket.scanIdSnapshot,
        company: typeof ticket.customValuesSnapshot?.company === 'string'
          ? ticket.customValuesSnapshot.company
          : null,
        customValues: ticket.customValuesSnapshot ?? {},
        eventName: ticket.eventName,
        eventDate: ticket.eventDate,
      },
      { attachmentFilename },
    );

    const attachments = [
      {
        filename: attachmentFilename,
        content: pngBuffer,
        contentType: 'image/png',
        contentDisposition: 'attachment' as const,
      },
      ...(ticket.hasInlinePlaceholder ? [{
        filename: 'inline-code.png',
        content: pngBuffer,
        contentType: 'image/png',
        cid: INLINE_CODE_CID,
        contentDisposition: 'inline' as const,
      }] : []),
    ];

    const result = await transport.sendMail({
      from: formatFromHeader(),
      to: ticket.recipientEmail,
      ...(env.SMTP_REPLY_TO ? { replyTo: env.SMTP_REPLY_TO } : {}),
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments,
    });

    if (Array.isArray(result.rejected) && result.rejected.length > 0 && (!result.accepted || result.accepted.length === 0)) {
      throw Object.assign(new Error('Recipient rejected by SMTP server'), { responseCode: 550 });
    }

    const messageId = result.messageId ? String(result.messageId).slice(0, 255) : null;
    if (messageId) {
      await db.update(emailCampaignRecipients).set({
        providerMessageId: messageId,
      }).where(eq(emailCampaignRecipients.id, ticket.recipientId)).catch(() => undefined);
    }

    return {
      kind: 'ACCEPTED',
      messageId,
      durationMs: Date.now() - stepStartMs,
    };
  } catch (err) {
    const classified = classifySmtpError(err);
    return {
      kind: 'SMTP_ERROR',
      classified,
      durationMs: Date.now() - stepStartMs,
    };
  }
}

function backoffDelayMs(attemptNumber: number): number {
  const base = Math.min(300_000, 2000 * (2 ** Math.max(0, attemptNumber - 1)));
  const jitter = crypto.randomInt(0, 1000);
  return base + jitter;
}

export async function persistRecipientSmtpOutcome(
  ticket: PreparedSendTicket,
  smtpOutcome: SmtpStepOutcome,
  options: { inngestRunId?: string; now?: Date } = {},
): Promise<PersistOutcomeResult> {
  const doneNow = options.now ?? clock.now();
  const startedAt = new Date(ticket.startedAtIso);

  return db.transaction(async (tx) => {
    const [recipient] = await tx.select().from(emailCampaignRecipients)
      .where(eq(emailCampaignRecipients.id, ticket.recipientId))
      .for('update');

    if (!recipient) {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
      return { alreadyFinalized: true, outcome: 'SKIPPED' };
    }

    if (smtpOutcome.kind === 'NO_LONGER_PROCESSING' && smtpOutcome.status === 'LEASE_LOST') {
      return { alreadyFinalized: true, outcome: 'SKIPPED' };
    }

    // Never overwrite an explicit administrator resolution of an UNKNOWN recipient.
    if (recipient.resolvedAt !== null) {
      return {
        alreadyFinalized: true,
        outcome: recipient.status === 'SENT' ? 'ACCEPTED'
          : recipient.status === 'UNKNOWN' ? 'UNKNOWN'
            : recipient.status === 'SKIPPED' ? 'SKIPPED' : 'FAILED',
      };
    }

    if (
      recipient.status === 'UNKNOWN'
      && smtpOutcome.kind === 'ACCEPTED'
      && recipient.attempts === ticket.attemptNumber
    ) {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'SENT', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'SENT',
        sentAt: doneNow,
        providerMessageId: smtpOutcome.messageId ?? recipient.providerMessageId,
        failureType: null,
        retryable: false,
        lastError: null,
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(and(
        eq(emailCampaignRecipients.id, recipient.id),
        eq(emailCampaignRecipients.status, 'UNKNOWN'),
        isNull(emailCampaignRecipients.resolvedAt),
      ));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: recipient.attempts + 1,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: 'ACCEPTED',
        failureType: null,
        retryable: false,
        smtpResponseCode: 250,
        providerMessageId: smtpOutcome.messageId ?? recipient.providerMessageId,
        errorMessage: null,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return { outcome: 'ACCEPTED' };
    }

    if (recipient.status !== 'PROCESSING') {
      if (recipient.status === 'SKIPPED') {
        await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
      }
      return {
        alreadyFinalized: true,
        outcome: recipient.status === 'SENT' ? 'ACCEPTED'
          : recipient.status === 'UNKNOWN' ? 'UNKNOWN'
            : recipient.status === 'SKIPPED' ? 'SKIPPED' : 'FAILED',
      };
    }

    // Stale worker whose lease was reclaimed by a newer worker must NEVER overwrite the newer worker's state.
    if (recipient.lockedBy !== ticket.workerId || recipient.processingStepId !== ticket.processingStepId) {
      return { alreadyFinalized: true, outcome: 'SKIPPED' };
    }

    if (smtpOutcome.kind === 'ALREADY_SENT') {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'SENT', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'SENT',
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));
      return { alreadyFinalized: true, outcome: 'ACCEPTED' };
    }

    if (smtpOutcome.kind === 'NO_LONGER_PROCESSING') {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
      if (smtpOutcome.status === 'CANCELLED') {
        await tx.update(emailCampaignRecipients).set({
          status: 'SKIPPED',
          lastError: 'Campaign cancelled before SMTP submission',
          processingStepId: null,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        }).where(eq(emailCampaignRecipients.id, recipient.id));
      }
      return { alreadyFinalized: true, outcome: 'SKIPPED' };
    }

    if (smtpOutcome.kind === 'ACCEPTED') {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'SENT', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'SENT',
        attempts: sql`${emailCampaignRecipients.attempts} + 1`,
        lastAttemptAt: doneNow,
        nextAttemptAt: null,
        sentAt: doneNow,
        providerMessageId: smtpOutcome.messageId,
        failureType: null,
        retryable: false,
        lastError: null,
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: recipient.attempts + 1,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: 'ACCEPTED',
        failureType: null,
        retryable: false,
        smtpResponseCode: 250,
        providerMessageId: smtpOutcome.messageId,
        errorMessage: null,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return { outcome: 'ACCEPTED' };
    }

    if (
      smtpOutcome.kind === 'AMBIGUOUS_CRASH_RECOVERY'
      || (smtpOutcome.kind === 'SMTP_ERROR' && smtpOutcome.classified.failureType === 'UNKNOWN')
    ) {
      const errorMsg = smtpOutcome.kind === 'AMBIGUOUS_CRASH_RECOVERY'
        ? smtpOutcome.message
        : smtpOutcome.classified.message;
      const smtpCode = smtpOutcome.kind === 'SMTP_ERROR' ? smtpOutcome.classified.smtpResponseCode : null;

      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'UNKNOWN', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'UNKNOWN',
        attempts: sql`${emailCampaignRecipients.attempts} + 1`,
        lastAttemptAt: doneNow,
        nextAttemptAt: null,
        failureType: 'UNKNOWN',
        retryable: false,
        lastError: errorMsg,
        processingStepId: null,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: recipient.attempts + 1,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: 'AMBIGUOUS_UNKNOWN',
        failureType: 'UNKNOWN',
        retryable: false,
        smtpResponseCode: smtpCode,
        providerMessageId: null,
        errorMessage: errorMsg,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return { outcome: 'UNKNOWN' };
    }

    const classified = smtpOutcome.classified;
    logger.warn({
      campaignId: ticket.campaignId,
      recipientId: ticket.recipientId,
      failureType: classified.failureType,
      retryable: classified.retryable,
      smtpResponseCode: classified.smtpResponseCode,
    }, 'Bulk mail recipient SMTP attempt failed');

    if (classified.failureType === 'AUTHENTICATION') {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'PENDING',
        smtpSubmittedAt: null,
        processingStepId: null,
        lastAttemptAt: doneNow,
        failureType: 'AUTHENTICATION',
        retryable: false,
        lastError: classified.message,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: recipient.attempts + 1,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: 'AUTHENTICATION_ERROR',
        failureType: 'AUTHENTICATION',
        retryable: false,
        smtpResponseCode: classified.smtpResponseCode,
        providerMessageId: null,
        errorMessage: classified.message,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return {
        outcome: 'PAUSED',
        stopReason: classified.isTlsError ? 'TLS_ERROR' : 'AUTH_ERROR',
        override: {
          status: 'PAUSED',
          pausedAt: doneNow,
          pauseReason: classified.isTlsError
            ? `SMTP TLS certificate error: ${classified.message}`
            : `SMTP authentication failed: ${classified.message}`,
        },
        message: classified.isTlsError
          ? 'SMTP TLS certificate verification failed. Campaign paused; fix TLS/CA configuration and resume.'
          : 'SMTP authentication failed. Campaign paused; verify SMTP credentials and resume.',
      };
    }

    if (classified.isRateLimited) {
      await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
      await tx.update(emailCampaignRecipients).set({
        status: 'PENDING',
        smtpSubmittedAt: null,
        processingStepId: null,
        lastAttemptAt: doneNow,
        nextAttemptAt: new Date(doneNow.getTime() + 30_000),
        failureType: 'TEMPORARY',
        retryable: true,
        lastError: classified.message,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: recipient.attempts + 1,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: 'RATE_LIMITED',
        failureType: 'TEMPORARY',
        retryable: true,
        smtpResponseCode: classified.smtpResponseCode,
        providerMessageId: null,
        errorMessage: classified.message,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return {
        outcome: 'RATE_LIMITED',
        stopReason: 'RATE_LIMIT',
        retryAfterMs: 30_000,
        message: 'SMTP server reported rate limiting. Backing off before retrying.',
      };
    }

    // Definitive rejection (PERMANENT) or pre-acceptance temporary error (TEMPORARY): release reservation.
    await finalizeDailyQuotaSlotInTx(tx, ticket.quotaReservationId, 'RELEASE', doneNow);
    const nextAttempts = recipient.attempts + 1;
    const canRetry = classified.retryable && nextAttempts < env.MAIL_MAX_RETRIES;

    if (!canRetry) {
      await tx.update(emailCampaignRecipients).set({
        status: 'FAILED',
        attempts: nextAttempts,
        lastAttemptAt: doneNow,
        nextAttemptAt: null,
        smtpSubmittedAt: null,
        processingStepId: null,
        failureType: classified.failureType,
        retryable: false,
        lastError: classified.message,
        lockedAt: null,
        lockedBy: null,
        leaseExpiresAt: null,
      }).where(eq(emailCampaignRecipients.id, recipient.id));

      await tx.insert(emailSendAttempts).values({
        campaignId: ticket.campaignId,
        recipientId: ticket.recipientId,
        eventId: ticket.eventId,
        attemptNumber: nextAttempts,
        workerId: ticket.workerId,
        inngestRunId: options.inngestRunId ?? null,
        quotaReservationId: ticket.quotaReservationId,
        outcome: classified.failureType === 'PERMANENT' ? 'PERMANENT_FAILURE' : 'TEMPORARY_FAILURE',
        failureType: classified.failureType,
        retryable: false,
        smtpResponseCode: classified.smtpResponseCode,
        providerMessageId: null,
        errorMessage: classified.message,
        durationMs: smtpOutcome.durationMs,
        startedAt,
        finishedAt: doneNow,
      });

      return { outcome: 'FAILED' };
    }

    const delay = backoffDelayMs(nextAttempts);
    await tx.update(emailCampaignRecipients).set({
      status: 'PENDING',
      attempts: nextAttempts,
      lastAttemptAt: doneNow,
      nextAttemptAt: new Date(doneNow.getTime() + delay),
      smtpSubmittedAt: null,
      processingStepId: null,
      failureType: 'TEMPORARY',
      retryable: true,
      lastError: classified.message,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
    }).where(eq(emailCampaignRecipients.id, recipient.id));

    await tx.insert(emailSendAttempts).values({
      campaignId: ticket.campaignId,
      recipientId: ticket.recipientId,
      eventId: ticket.eventId,
      attemptNumber: nextAttempts,
      workerId: ticket.workerId,
      inngestRunId: options.inngestRunId ?? null,
      quotaReservationId: ticket.quotaReservationId,
      outcome: 'TEMPORARY_FAILURE',
      failureType: 'TEMPORARY',
      retryable: true,
      smtpResponseCode: classified.smtpResponseCode,
      providerMessageId: null,
      errorMessage: classified.message,
      durationMs: smtpOutcome.durationMs,
      startedAt,
      finishedAt: doneNow,
    });

    return { outcome: 'RETRY_SCHEDULED' };
  });
}

export async function syncCampaignCounts(
  campaignId: string,
  workerId: string | null,
  now: Date,
  override?: CampaignStateOverride,
  options: { updateLastProcessedAt?: boolean } = {},
) {
  const updateLastProcessedAt = options.updateLastProcessedAt ?? true;
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).for('update');
    if (!current) throw notFound('Email campaign');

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

    const isTerminalStatus = current.status === 'CANCELLED' || current.status === 'COMPLETED' || current.status === 'FAILED';
    let nextStatus = isTerminalStatus ? current.status : (override?.status ?? current.status);
    let completedAt = current.completedAt;
    let failedAt = current.failedAt;
    let pausedAt = isTerminalStatus
      ? current.pausedAt
      : (override?.pausedAt !== undefined ? override.pausedAt : current.pausedAt);
    let pauseReason = isTerminalStatus
      ? current.pauseReason
      : (override?.pauseReason !== undefined ? override.pauseReason : current.pauseReason);

    // Only transition when current.status === 'SENDING' and there are zero PENDING/PROCESSING rows.
    if (
      !override?.status
      && current.status === 'SENDING'
      && totalPending === 0
    ) {
      if (totalAccepted === 0 && totalUnknown === 0 && totalFailed > 0) {
        nextStatus = 'FAILED';
        failedAt = now;
      } else {
        nextStatus = 'COMPLETED';
        completedAt = now;
      }
      pausedAt = null;
      pauseReason = null;
    }

    const [updated] = await tx.update(emailCampaigns).set({
      status: nextStatus,
      totalAccepted,
      totalFailed,
      totalSkipped,
      totalUnknown,
      totalPending,
      completedAt,
      failedAt,
      pausedAt,
      pauseReason,
      ...(updateLastProcessedAt ? { lastProcessedAt: now } : {}),
      ...(workerId && current.processingLockId === workerId ? { processingLockId: null, processingLockExpiresAt: null } : {}),
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    return updated;
  });
}

export async function getNextRetryWakeupAt(campaignId: string, now = clock.now()): Promise<Date | null> {
  const [row] = await db.select({
    nextAt: sql<Date | null>`min(${emailCampaignRecipients.nextAttemptAt})`,
  }).from(emailCampaignRecipients).where(and(
    eq(emailCampaignRecipients.campaignId, campaignId),
    eq(emailCampaignRecipients.status, 'PENDING'),
    sql`${emailCampaignRecipients.nextAttemptAt} > ${now}`,
  ));
  return row?.nextAt ? new Date(row.nextAt) : null;
}

export interface ReconcileSummary {
  recoveredPending: number;
  markedUnknown: number;
  reconciledReservations: number;
  releasedLocks: number;
  resyncedCampaigns: number;
  stalledCampaigns: Array<{ id: string; eventId: string; dispatchGeneration: number }>;
}

/**
 * Recovers stale leases, orphaned reservations, expired campaign locks, and detects stalled SENDING campaigns.
 * Never auto-resumes PAUSED_DAILY_LIMIT campaigns.
 */
export async function reconcileMailSystem(options: { eventId?: string; campaignId?: string; now?: Date } = {}): Promise<ReconcileSummary> {
  if (options.eventId && options.campaignId) {
    const [camp] = await db.select({ id: emailCampaigns.id }).from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, options.campaignId), eq(emailCampaigns.eventId, options.eventId)))
      .limit(1);
    if (!camp) throw notFound('Email campaign');
  }
  const now = options.now ?? clock.now();
  const leaseRecovery = await recoverStaleProcessingRecipients(options.campaignId, now);
  const reconciledReservations = await reconcileExpiredQuotaReservations(now);

  const lockConds: SQL[] = [lte(emailCampaigns.processingLockExpiresAt, now)];
  if (options.campaignId) {
    lockConds.push(eq(emailCampaigns.id, options.campaignId));
  }
  const releasedLockRows = await db.update(emailCampaigns).set({
    processingLockId: null,
    processingLockExpiresAt: null,
  }).where(and(...lockConds)).returning({ id: emailCampaigns.id });

  const sendingConds: SQL[] = [eq(emailCampaigns.status, 'SENDING')];
  if (options.campaignId) {
    sendingConds.push(eq(emailCampaigns.id, options.campaignId));
  }
  const sendingCampaigns = await db.select().from(emailCampaigns).where(and(...sendingConds));

  const toResync = new Set<string>([
    ...leaseRecovery.affectedCampaignIds,
    ...sendingCampaigns.map((c) => c.id),
  ]);

  let resyncedCampaigns = 0;
  for (const cid of toResync) {
    await syncCampaignCounts(cid, null, now, undefined, { updateLastProcessedAt: false });
    resyncedCampaigns++;
  }

  const staleCutoff = new Date(now.getTime() - env.MAIL_STALE_CAMPAIGN_SECONDS * 1000);
  const refreshedSending = await db.select().from(emailCampaigns).where(and(...sendingConds));
  const stalledCampaigns: Array<{ id: string; eventId: string; dispatchGeneration: number }> = [];

  for (const c of refreshedSending) {
    if (c.totalPending <= 0) continue;
    const lockActive = Boolean(c.processingLockId && c.processingLockExpiresAt && c.processingLockExpiresAt > now);
    if (lockActive) continue;
    const lastTouch = c.lastProcessedAt ?? c.startedAt ?? c.updatedAt;
    if (lastTouch <= staleCutoff) {
      const quota = await getDailyQuotaStatus(getSenderScope(), c.dailyLimit, c.timezone, now);
      if (quota.remainingToday > 0) {
        stalledCampaigns.push({ id: c.id, eventId: c.eventId, dispatchGeneration: c.dispatchGeneration });
      }
    }
  }

  return {
    recoveredPending: leaseRecovery.recoveredPending,
    markedUnknown: leaseRecovery.markedUnknown,
    reconciledReservations,
    releasedLocks: releasedLockRows.length,
    resyncedCampaigns,
    stalledCampaigns,
  };
}

export async function processCampaignBatch(
  eventId: string,
  campaignId: string,
  actor?: AdminActor,
  options: { batchSize?: number; budgetMs?: number } = {},
): Promise<ProcessBatchResult> {
  assertSmtpConfigured();
  const batchSize = Math.min(25, Math.max(1, options.batchSize ?? env.MAIL_BATCH_SIZE));
  const rawBudgetMs = Math.max(1, options.budgetMs ?? env.MAIL_INVOCATION_BUDGET_MS);
  // Leave a 2.5s safety margin on production budgets so final DB count sync finishes well within Vercel's 30s limit.
  const effectiveStopMs = rawBudgetMs >= 5000 ? rawBudgetMs - 2500 : rawBudgetMs;

  const workerId = `worker-${crypto.randomUUID()}`;
  const startWallMs = Date.now();
  const now = clock.now();
  const senderScope = getSenderScope();

  const lockOutcome = await acquireCampaignLock(eventId, campaignId, workerId, now, { throwOnConflict: true });
  if (lockOutcome.kind === 'already_daily_paused') {
    const c = lockOutcome.campaign;
    const quota = await getDailyQuotaStatus(senderScope, c.dailyLimit, c.timezone, now);
    return {
      campaign: toCampaignDto(c),
      status: c.status,
      pauseReason: c.pauseReason,
      stoppedReason: 'DAILY_QUOTA',
      elapsedMs: Date.now() - startWallMs,
      processedInBatch: 0,
      acceptedInBatch: 0,
      failedInBatch: 0,
      retriedInBatch: 0,
      unknownInBatch: 0,
      dailyLimit: c.dailyLimit,
      acceptedToday: quota.acceptedToday,
      campaignAcceptedToday: quota.campaignAcceptedToday,
      testAcceptedToday: quota.testAcceptedToday,
      usedToday: quota.usedToday,
      remainingToday: quota.remainingToday,
      totalAccepted: c.totalAccepted,
      totalPending: c.totalPending,
      totalFailed: c.totalFailed,
      totalUnknown: c.totalUnknown,
      totalSkipped: c.totalSkipped,
      hasMore: false,
      rateLimited: false,
      nextResetAt: quota.nextResetAt,
      message: c.pauseReason ?? 'Daily email quota reached. Resume this campaign on the next day.',
    };
  }
  if (lockOutcome.kind !== 'acquired') {
    throw conflict('Campaign is not actively sending', 'INVALID_CAMPAIGN_STATUS');
  }

  const { campaign, event } = lockOutcome;
  let processedInBatch = 0;
  let acceptedInBatch = 0;
  let failedInBatch = 0;
  let retriedInBatch = 0;
  let unknownInBatch = 0;
  let rateLimited = false;
  let retryAfterMs: number | undefined;
  let nextResetAt: Date | undefined;
  let override: CampaignStateOverride | undefined;
  let customMessage: string | undefined;
  let stoppedReason: BatchStopReason = 'NO_ELIGIBLE_PENDING';

  try {
    await recoverStaleProcessingRecipients(campaignId, now);
    const loopStartMs = Date.now();

    while (processedInBatch < batchSize) {
      const elapsedForBudget = rawBudgetMs < 5000 ? (Date.now() - loopStartMs) : (Date.now() - startWallMs);
      if (elapsedForBudget >= effectiveStopMs) {
        stoppedReason = 'TIME_BUDGET';
        break;
      }

      const prep = await prepareNextRecipientForSend({
        campaign,
        event,
        workerId,
        senderScope,
        now: clock.now(),
      });

      if (prep.kind === 'DUPLICATE_RECONCILED' || prep.kind === 'SKIPPED') {
        processedInBatch++;
        continue;
      }
      if (prep.kind === 'STOP') {
        stoppedReason = prep.reason;
        customMessage = prep.message;
        override = prep.override;
        nextResetAt = prep.nextResetAt;
        if (prep.reason === 'RATE_LIMIT') {
          rateLimited = true;
          retryAfterMs = prep.retryAfterMs;
        }
        break;
      }

      const smtpOutcome = await executeRecipientSmtpStep(prep.ticket);
      const persisted = await persistRecipientSmtpOutcome(prep.ticket, smtpOutcome);

      if (persisted.outcome === 'ACCEPTED') {
        processedInBatch++;
        acceptedInBatch++;
      } else if (persisted.outcome === 'UNKNOWN') {
        processedInBatch++;
        unknownInBatch++;
      } else if (persisted.outcome === 'FAILED') {
        processedInBatch++;
        failedInBatch++;
      } else if (persisted.outcome === 'RETRY_SCHEDULED') {
        processedInBatch++;
        retriedInBatch++;
      } else if (persisted.outcome === 'PAUSED') {
        override = persisted.override;
        customMessage = persisted.message;
        stoppedReason = persisted.stopReason ?? 'AUTH_ERROR';
        break;
      } else if (persisted.outcome === 'RATE_LIMITED') {
        rateLimited = true;
        retryAfterMs = persisted.retryAfterMs;
        customMessage = persisted.message;
        stoppedReason = 'RATE_LIMIT';
        break;
      }
    }

    if (processedInBatch >= batchSize && stoppedReason === 'NO_ELIGIBLE_PENDING') {
      stoppedReason = 'BATCH_LIMIT';
    }
  } finally {
    await releaseCampaignLock(campaignId, workerId);
  }

  const endNow = clock.now();
  const updatedCampaign = await syncCampaignCounts(campaignId, workerId, endNow, override);

  if (updatedCampaign.status === 'COMPLETED' || updatedCampaign.status === 'FAILED') {
    if (updatedCampaign.status === 'COMPLETED') {
      stoppedReason = 'COMPLETED';
    }
  }

  if (actor && override?.status === 'PAUSED_DAILY_LIMIT') {
    await db.transaction(async (tx) => {
      await recordEventAudit(tx, eventId, actor, 'mail_campaign.paused_daily_limit', 'mail_campaign', campaignId,
        { status: 'SENDING' }, { status: 'PAUSED_DAILY_LIMIT', totalAccepted: updatedCampaign.totalAccepted, totalPending: updatedCampaign.totalPending });
    });
  } else if (actor && (updatedCampaign.status === 'COMPLETED' || updatedCampaign.status === 'FAILED')) {
    await db.transaction(async (tx) => {
      await recordEventAudit(tx, eventId, actor, `mail_campaign.${updatedCampaign.status.toLowerCase()}`, 'mail_campaign', campaignId,
        { status: 'SENDING' }, { status: updatedCampaign.status, totalAccepted: updatedCampaign.totalAccepted, totalFailed: updatedCampaign.totalFailed });
    });
  }

  const quota = await getDailyQuotaStatus(senderScope, updatedCampaign.dailyLimit, updatedCampaign.timezone, endNow);
  const hasMore = updatedCampaign.status === 'SENDING' && updatedCampaign.totalPending > 0;

  return {
    campaign: toCampaignDto(updatedCampaign),
    status: updatedCampaign.status,
    pauseReason: updatedCampaign.pauseReason,
    stoppedReason,
    elapsedMs: Date.now() - startWallMs,
    processedInBatch,
    acceptedInBatch,
    failedInBatch,
    retriedInBatch,
    unknownInBatch,
    dailyLimit: updatedCampaign.dailyLimit,
    acceptedToday: quota.acceptedToday,
    campaignAcceptedToday: quota.campaignAcceptedToday,
    testAcceptedToday: quota.testAcceptedToday,
    usedToday: quota.usedToday,
    remainingToday: quota.remainingToday,
    totalAccepted: updatedCampaign.totalAccepted,
    totalPending: updatedCampaign.totalPending,
    totalFailed: updatedCampaign.totalFailed,
    totalUnknown: updatedCampaign.totalUnknown,
    totalSkipped: updatedCampaign.totalSkipped,
    hasMore,
    rateLimited,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(nextResetAt ? { nextResetAt } : {}),
    message: customMessage ?? (
      updatedCampaign.status === 'COMPLETED'
        ? 'Campaign completed (all eligible recipients accepted by SMTP or finalized).'
        : hasMore
          ? 'Batch processed; more recipients remain.'
          : 'No immediately eligible recipients to process right now.'
    ),
  };
}
