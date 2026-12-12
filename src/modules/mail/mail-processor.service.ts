import crypto from 'node:crypto';
import { and, count, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import {
  emailCampaignRecipients, emailCampaigns, emailQuotaReservations, events,
  type EmailCampaign, type EmailCampaignRecipient, type EmailRecipientStatus,
} from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { logger } from '../../utils/logger';
import { recordEventAudit, type AdminActor } from '../attendees/event-audit.service';
import { codeAttachmentFilename, generateCodePngBuffer, INLINE_CODE_CID } from './mail-code.service';
import {
  finalizeDailyQuotaSlot, getDailyQuotaStatus, releaseStaleRecipientReservations,
  reserveDailyQuotaSlot, reserveGlobalRateLimitSlot,
} from './mail-quota.service';
import { renderPersonalizedEmail } from './mail-template.service';
import {
  assertSmtpConfigured, classifySmtpError, formatFromHeader, getMailTransport, getSenderScope,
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

async function acquireCampaignLock(eventId: string, campaignId: string, workerId: string, now: Date) {
  const lockExpiresAt = new Date(now.getTime() + env.MAIL_LEASE_SECONDS * 1000);
  return db.transaction(async (tx) => {
    const [campaign] = await tx.select().from(emailCampaigns)
      .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
      .for('update');
    if (!campaign) throw notFound('Email campaign');

    const [event] = await tx.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!event) throw notFound('Event');

    if (campaign.status === 'PAUSED_DAILY_LIMIT') {
      return { kind: 'already_daily_paused' as const, campaign, event };
    }
    if (campaign.status !== 'SENDING') {
      throw conflict(`Campaign in status ${campaign.status} is not actively sending`, 'INVALID_CAMPAIGN_STATUS');
    }

    if (
      campaign.processingLockId
      && campaign.processingLockExpiresAt
      && campaign.processingLockExpiresAt > now
    ) {
      throw conflict('This campaign is already being processed by another worker', 'CAMPAIGN_PROCESSING_ACTIVE');
    }

    const [locked] = await tx.update(emailCampaigns).set({
      processingLockId: workerId,
      processingLockExpiresAt: lockExpiresAt,
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    return { kind: 'acquired' as const, campaign: locked, event };
  });
}

async function recoverExpiredLeases(campaignId: string, now: Date): Promise<number> {
  const recovered = await db.update(emailCampaignRecipients).set({
    status: 'PENDING',
    lockedAt: null,
    lockedBy: null,
    leaseExpiresAt: null,
  }).where(and(
    eq(emailCampaignRecipients.campaignId, campaignId),
    eq(emailCampaignRecipients.status, 'PROCESSING'),
    lte(emailCampaignRecipients.leaseExpiresAt, now),
  )).returning({ id: emailCampaignRecipients.id });

  if (recovered.length > 0) {
    await releaseStaleRecipientReservations(recovered.map((r) => r.id), now);
  }
  return recovered.length;
}

async function claimNextRecipient(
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
      .orderBy(emailCampaignRecipients.createdAt, emailCampaignRecipients.id)
      .limit(1)
      .for('update', { skipLocked: true });

    const candidate = rows[0];
    if (!candidate) return null;

    const [claimed] = await tx.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      lockedAt: now,
      lockedBy: workerId,
      leaseExpiresAt,
    }).where(eq(emailCampaignRecipients.id, candidate.id)).returning();

    return claimed;
  });
}

async function releaseRecipientLease(recipientId: string): Promise<void> {
  await db.update(emailCampaignRecipients).set({
    status: 'PENDING',
    lockedAt: null,
    lockedBy: null,
    leaseExpiresAt: null,
  }).where(eq(emailCampaignRecipients.id, recipientId));
}

async function reconcileDuplicateBlockedRecipient(recipientId: string, now: Date): Promise<void> {
  const [existing] = await db.select().from(emailQuotaReservations)
    .where(and(
      eq(emailQuotaReservations.recipientId, recipientId),
      inArray(emailQuotaReservations.status, ['ACCEPTED', 'UNKNOWN']),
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

async function syncCampaignCounts(
  campaignId: string,
  workerId: string,
  now: Date,
  override?: { status?: EmailCampaign['status']; pauseReason?: string | null; pausedAt?: Date | null },
) {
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

    let nextStatus = override?.status ?? current.status;
    let completedAt = current.completedAt;
    let pausedAt = override?.pausedAt !== undefined ? override.pausedAt : current.pausedAt;
    let pauseReason = override?.pauseReason !== undefined ? override.pauseReason : current.pauseReason;

    // A campaign with pending/processing recipients must NEVER be marked COMPLETED.
    if (
      !override?.status
      && current.status === 'SENDING'
      && totalPending === 0
    ) {
      if (totalAccepted === 0 && totalUnknown === 0 && totalFailed > 0) {
        nextStatus = 'FAILED';
        completedAt = now;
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
      pausedAt,
      pauseReason,
      lastProcessedAt: now,
      ...(current.processingLockId === workerId ? { processingLockId: null, processingLockExpiresAt: null } : {}),
    }).where(eq(emailCampaigns.id, campaignId)).returning();

    return updated;
  });
}

function backoffDelayMs(attemptNumber: number): number {
  const base = Math.min(300_000, 2000 * (2 ** Math.max(0, attemptNumber - 1)));
  const jitter = crypto.randomInt(0, 1000);
  return base + jitter;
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

  const lockOutcome = await acquireCampaignLock(eventId, campaignId, workerId, now);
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

  const { campaign, event } = lockOutcome;
  const hasInlinePlaceholder = /\{\{\s*code_image\s*\}\}/.test(campaign.htmlBody);
  const transport = getMailTransport();

  let processedInBatch = 0;
  let acceptedInBatch = 0;
  let failedInBatch = 0;
  let retriedInBatch = 0;
  let unknownInBatch = 0;
  let rateLimited = false;
  let retryAfterMs: number | undefined;
  let nextResetAt: Date | undefined;
  let override: { status?: EmailCampaign['status']; pauseReason?: string | null; pausedAt?: Date | null } | undefined;
  let customMessage: string | undefined;
  let stoppedReason: BatchStopReason = 'NO_ELIGIBLE_PENDING';

  try {
    await recoverExpiredLeases(campaignId, now);

    while (processedInBatch < batchSize) {
      if (Date.now() - startWallMs >= effectiveStopMs) {
        stoppedReason = 'TIME_BUDGET';
        break;
      }

      // Check if an admin paused or cancelled the campaign while this batch was running.
      const [liveCampaign] = await db.select({ status: emailCampaigns.status })
        .from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
      if (!liveCampaign || liveCampaign.status !== 'SENDING') {
        stoppedReason = 'EXTERNAL_STATUS_CHANGE';
        break;
      }

      const stepNow = clock.now();
      const recipient = await claimNextRecipient(campaignId, workerId, stepNow);
      if (!recipient) {
        stoppedReason = 'NO_ELIGIBLE_PENDING';
        break;
      }

      const quota = await reserveDailyQuotaSlot({
        senderScope,
        dailyLimit: campaign.dailyLimit,
        tz: campaign.timezone,
        now: stepNow,
        kind: 'CAMPAIGN',
        campaignId,
        recipientId: recipient.id,
      });

      if (!quota.reserved) {
        if (quota.duplicateBlocked) {
          await reconcileDuplicateBlockedRecipient(recipient.id, stepNow);
          processedInBatch++;
          continue;
        }
        await releaseRecipientLease(recipient.id);
        override = {
          status: 'PAUSED_DAILY_LIMIT',
          pausedAt: stepNow,
          pauseReason: 'Daily email quota reached. Resume this campaign on the next day.',
        };
        nextResetAt = quota.nextResetAt;
        customMessage = 'Daily email quota reached. Resume this campaign on the next day.';
        stoppedReason = 'DAILY_QUOTA';
        break;
      }

      const rate = await reserveGlobalRateLimitSlot(senderScope, campaign.rateLimitPerMinute, stepNow);
      if (!rate.allowed) {
        await finalizeDailyQuotaSlot(quota.reservationId, 'RELEASE', stepNow);
        await releaseRecipientLease(recipient.id);
        rateLimited = true;
        retryAfterMs = rate.retryAfterMs;
        customMessage = 'Global per-minute SMTP rate limit reached. Wait briefly before continuing.';
        stoppedReason = 'RATE_LIMIT';
        break;
      }

      if (!recipient.recipientEmail) {
        await finalizeDailyQuotaSlot(quota.reservationId, 'RELEASE', stepNow);
        await db.update(emailCampaignRecipients).set({
          status: 'SKIPPED',
          failureType: null,
          retryable: false,
          lastError: 'Missing email address',
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        }).where(eq(emailCampaignRecipients.id, recipient.id));
        processedInBatch++;
        continue;
      }

      const attachmentFilename = codeAttachmentFilename(recipient.orderIdSnapshot);
      try {
        const pngBuffer = await generateCodePngBuffer(recipient.scanIdSnapshot, campaign.codeFormat);
        const rendered = renderPersonalizedEmail(
          { subject: campaign.subject, htmlBody: campaign.htmlBody, textBody: campaign.textBody },
          {
            name: recipient.recipientName,
            email: recipient.recipientEmail,
            orderId: recipient.orderIdSnapshot,
            scanId: recipient.scanIdSnapshot,
            company: typeof recipient.customValuesSnapshot?.company === 'string'
              ? recipient.customValuesSnapshot.company
              : null,
            customValues: recipient.customValuesSnapshot ?? {},
            eventName: event.eventName,
            eventDate: event.eventDate,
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
          ...(hasInlinePlaceholder ? [{
            filename: 'inline-code.png',
            content: pngBuffer,
            contentType: 'image/png',
            cid: INLINE_CODE_CID,
            contentDisposition: 'inline' as const,
          }] : []),
        ];

        const result = await transport.sendMail({
          from: formatFromHeader(),
          to: recipient.recipientEmail,
          ...(env.SMTP_REPLY_TO ? { replyTo: env.SMTP_REPLY_TO } : {}),
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          attachments,
        });

        if (Array.isArray(result.rejected) && result.rejected.length > 0 && (!result.accepted || result.accepted.length === 0)) {
          throw Object.assign(new Error('Recipient rejected by SMTP server'), { responseCode: 550 });
        }

        const doneNow = clock.now();
        await finalizeDailyQuotaSlot(quota.reservationId, 'SENT', doneNow);
        await db.update(emailCampaignRecipients).set({
          status: 'SENT',
          attempts: sql`${emailCampaignRecipients.attempts} + 1`,
          lastAttemptAt: doneNow,
          nextAttemptAt: null,
          sentAt: doneNow,
          providerMessageId: result.messageId ? String(result.messageId).slice(0, 255) : null,
          failureType: null,
          retryable: false,
          lastError: null,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        }).where(eq(emailCampaignRecipients.id, recipient.id));

        processedInBatch++;
        acceptedInBatch++;
      } catch (err) {
        const failNow = clock.now();
        const classified = classifySmtpError(err);
        logger.warn({
          campaignId,
          recipientId: recipient.id,
          failureType: classified.failureType,
          retryable: classified.retryable,
        }, 'Bulk mail recipient SMTP attempt failed');

        if (classified.failureType === 'AUTHENTICATION') {
          await finalizeDailyQuotaSlot(quota.reservationId, 'RELEASE', failNow);
          await db.update(emailCampaignRecipients).set({
            status: 'PENDING',
            lastAttemptAt: failNow,
            failureType: 'AUTHENTICATION',
            retryable: false,
            lastError: classified.message,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          }).where(eq(emailCampaignRecipients.id, recipient.id));
          override = {
            status: 'PAUSED',
            pausedAt: failNow,
            pauseReason: classified.isTlsError
              ? `SMTP TLS certificate error: ${classified.message}`
              : `SMTP authentication failed: ${classified.message}`,
          };
          customMessage = classified.isTlsError
            ? 'SMTP TLS certificate verification failed. Campaign paused; fix TLS/CA configuration and resume.'
            : 'SMTP authentication failed. Campaign paused; verify SMTP credentials and resume.';
          stoppedReason = classified.isTlsError ? 'TLS_ERROR' : 'AUTH_ERROR';
          break;
        }

        if (classified.isRateLimited) {
          await finalizeDailyQuotaSlot(quota.reservationId, 'RELEASE', failNow);
          await db.update(emailCampaignRecipients).set({
            status: 'PENDING',
            lastAttemptAt: failNow,
            nextAttemptAt: new Date(failNow.getTime() + 30_000),
            failureType: 'TEMPORARY',
            retryable: true,
            lastError: classified.message,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          }).where(eq(emailCampaignRecipients.id, recipient.id));
          rateLimited = true;
          retryAfterMs = 30_000;
          customMessage = 'SMTP server reported rate limiting. Backing off before retrying.';
          stoppedReason = 'RATE_LIMIT';
          break;
        }

        if (classified.failureType === 'UNKNOWN') {
          await finalizeDailyQuotaSlot(quota.reservationId, 'UNKNOWN', failNow);
          await db.update(emailCampaignRecipients).set({
            status: 'UNKNOWN',
            attempts: sql`${emailCampaignRecipients.attempts} + 1`,
            lastAttemptAt: failNow,
            nextAttemptAt: null,
            failureType: 'UNKNOWN',
            retryable: false,
            lastError: classified.message,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          }).where(eq(emailCampaignRecipients.id, recipient.id));
          processedInBatch++;
          unknownInBatch++;
          continue;
        }

        // Definitive rejection (PERMANENT) or pre-submission temporary error (TEMPORARY): release reservation.
        await finalizeDailyQuotaSlot(quota.reservationId, 'RELEASE', failNow);
        const nextAttempts = recipient.attempts + 1;
        const canRetry = classified.retryable && nextAttempts < env.MAIL_MAX_RETRIES;

        if (!canRetry) {
          await db.update(emailCampaignRecipients).set({
            status: 'FAILED',
            attempts: nextAttempts,
            lastAttemptAt: failNow,
            nextAttemptAt: null,
            failureType: classified.failureType,
            retryable: false,
            lastError: classified.message,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          }).where(eq(emailCampaignRecipients.id, recipient.id));
          processedInBatch++;
          failedInBatch++;
        } else {
          const delay = backoffDelayMs(nextAttempts);
          await db.update(emailCampaignRecipients).set({
            status: 'PENDING',
            attempts: nextAttempts,
            lastAttemptAt: failNow,
            nextAttemptAt: new Date(failNow.getTime() + delay),
            failureType: 'TEMPORARY',
            retryable: true,
            lastError: classified.message,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          }).where(eq(emailCampaignRecipients.id, recipient.id));
          processedInBatch++;
          retriedInBatch++;
        }
      }
    }

    if (processedInBatch >= batchSize && stoppedReason === 'NO_ELIGIBLE_PENDING') {
      stoppedReason = 'BATCH_LIMIT';
    }
  } finally {
    await db.update(emailCampaigns).set({
      processingLockId: null,
      processingLockExpiresAt: null,
    }).where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.processingLockId, workerId)))
      .catch((releaseErr) => logger.error({ releaseErr, campaignId }, 'Failed to release campaign lock'));
  }

  const endNow = clock.now();
  const updatedCampaign = await syncCampaignCounts(campaignId, workerId, endNow, override);

  if (updatedCampaign.status === 'COMPLETED') {
    stoppedReason = 'COMPLETED';
  }

  if (actor && override?.status === 'PAUSED_DAILY_LIMIT') {
    await db.transaction(async (tx) => {
      await recordEventAudit(tx, eventId, actor, 'mail_campaign.paused_daily_limit', 'mail_campaign', campaignId,
        { status: 'SENDING' }, { status: 'PAUSED_DAILY_LIMIT', totalAccepted: updatedCampaign.totalAccepted, totalPending: updatedCampaign.totalPending });
    });
  } else if (actor && updatedCampaign.status === 'COMPLETED') {
    await db.transaction(async (tx) => {
      await recordEventAudit(tx, eventId, actor, 'mail_campaign.completed', 'mail_campaign', campaignId,
        { status: 'SENDING' }, { status: 'COMPLETED', totalAccepted: updatedCampaign.totalAccepted, totalFailed: updatedCampaign.totalFailed });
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
