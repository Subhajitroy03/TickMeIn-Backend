import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import { emailCampaigns, events } from '../../db/schema';
import { recordEventAudit } from '../../modules/attendees/event-audit.service';
import {
  acquireCampaignLock, executeRecipientSmtpStep, getNextRetryWakeupAt, persistRecipientSmtpOutcome,
  prepareNextRecipientForSend, recoverStaleProcessingRecipients, releaseCampaignLock, syncCampaignCounts,
  type BatchStopReason, type CampaignStateOverride,
} from '../../modules/mail/mail-processor.service';
import { getSenderScope } from '../../modules/mail/mail-transport.service';
import { clock } from '../../utils/clock';
import { logger } from '../../utils/logger';
import { inngest } from '../client';
import { campaignBatchEvent, MAIL_EVENT_NAMES } from '../events';

function normalizeOverride(
  raw: { status?: CampaignStateOverride['status']; pauseReason?: string | null; pausedAt?: string | Date | null } | undefined,
): CampaignStateOverride | undefined {
  if (!raw) return undefined;
  return {
    status: raw.status,
    pauseReason: raw.pauseReason,
    pausedAt: typeof raw.pausedAt === 'string' ? new Date(raw.pausedAt) : raw.pausedAt,
  };
}

export const campaignProcessBatchFn = inngest.createFunction(
  {
    id: 'mail-campaign-process-batch',
    name: 'Mail Campaign Process Batch',
    triggers: [{ event: campaignBatchEvent }],
    idempotency: 'event.data.campaignId + ":" + event.data.generation + ":" + event.data.batchIndex',
    concurrency: [
      { limit: 1, key: 'event.data.campaignId' },
      { limit: 2, key: '"global-mail-sender"' },
    ],
    cancelOn: [{ event: MAIL_EVENT_NAMES.CAMPAIGN_CANCEL, match: 'data.campaignId' }],
    retries: 4,
    timeouts: { finish: '5m' },
    checkpointing: false,
    onFailure: async ({ event, error }) => {
      const { campaignId, eventId, generation, batchIndex } = event.data.event.data;
      logger.error({ campaignId, eventId, generation, batchIndex, err: error }, 'Inngest mail-campaign-process-batch failed');

      // Safely reconcile any stale leases (marking post-SMTP crashes UNKNOWN, never resending blindly)
      await recoverStaleProcessingRecipients(campaignId, clock.now()).catch(() => undefined);
      await db.update(emailCampaigns).set({
        processingLockId: null,
        processingLockExpiresAt: null,
      }).where(eq(emailCampaigns.id, campaignId)).catch(() => undefined);
      await syncCampaignCounts(campaignId, null, clock.now()).catch(() => undefined);
      await db.transaction(async (tx) => {
        await recordEventAudit(tx, eventId, { id: null, identifier: 'inngest-worker' },
          'mail_campaign.inngest_batch_failed', 'mail_campaign', campaignId,
          null, { generation, batchIndex, error: error.message });
      }).catch(() => undefined);
    },
  },
  async ({ event, step, runId }) => {
    const { campaignId, eventId, generation, batchIndex } = event.data;
    const senderScope = getSenderScope();
    const boundedBatchSize = Math.min(10, Math.max(1, event.data.batchSize ?? env.MAIL_BATCH_SIZE));

    const batchInit = await step.run('batch-init', async () => {
      const now = clock.now();
      const workerId = `inngest-${runId}-${crypto.randomUUID().slice(0, 8)}`;
      const lockOutcome = await acquireCampaignLock(eventId, campaignId, workerId, now, {
        inngestRunId: runId,
        expectedGeneration: generation,
        throwOnConflict: false,
      });

      if (lockOutcome.kind !== 'acquired') {
        return { active: false as const, reason: lockOutcome.kind, workerId };
      }

      await recoverStaleProcessingRecipients(campaignId, now, runId);
      return {
        active: true as const,
        workerId,
        campaignId: lockOutcome.campaign.id,
        eventId: lockOutcome.event.id,
      };
    });

    if (!batchInit.active) {
      return { processed: 0, stoppedReason: batchInit.reason, hasMore: false };
    }

    const workerId = batchInit.workerId;
    let processedCount = 0;
    let acceptedCount = 0;
    let failedCount = 0;
    let unknownCount = 0;
    let retriedCount = 0;
    let stopReason: BatchStopReason = 'BATCH_LIMIT';
    let retryAfterMs: number | undefined;
    let override: CampaignStateOverride | undefined;

    for (let i = 0; i < boundedBatchSize; i++) {
      const prep = await step.run(`prepare-recipient-${i}`, async () => {
        const [campaignRow] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
        const [eventRow] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
        if (!campaignRow || !eventRow) {
          return { kind: 'STOP' as const, reason: 'EXTERNAL_STATUS_CHANGE' as const, message: 'Campaign or event missing' };
        }
        return prepareNextRecipientForSend({
          campaign: campaignRow,
          event: eventRow,
          workerId,
          senderScope,
          expectedGeneration: generation,
          now: clock.now(),
        });
      });

      if (prep.kind === 'DUPLICATE_RECONCILED' || prep.kind === 'SKIPPED') {
        processedCount++;
        continue;
      }

      if (prep.kind === 'STOP') {
        stopReason = prep.reason;
        retryAfterMs = prep.retryAfterMs;
        override = normalizeOverride(prep.override);
        break;
      }

      const smtpOutcome = await step.run(`smtp-send-${i}`, async () => {
        return executeRecipientSmtpStep(prep.ticket);
      });

      const persisted = await step.run(`persist-outcome-${i}`, async () => {
        return persistRecipientSmtpOutcome(prep.ticket, smtpOutcome, { inngestRunId: runId });
      });

      if (persisted.outcome === 'ACCEPTED') {
        processedCount++;
        acceptedCount++;
      } else if (persisted.outcome === 'UNKNOWN') {
        processedCount++;
        unknownCount++;
      } else if (persisted.outcome === 'FAILED') {
        processedCount++;
        failedCount++;
      } else if (persisted.outcome === 'RETRY_SCHEDULED') {
        processedCount++;
        retriedCount++;
      } else if (persisted.outcome === 'PAUSED') {
        stopReason = persisted.stopReason ?? 'AUTH_ERROR';
        override = normalizeOverride(persisted.override);
        break;
      } else if (persisted.outcome === 'RATE_LIMITED') {
        stopReason = 'RATE_LIMIT';
        retryAfterMs = persisted.retryAfterMs;
        break;
      }
    }

    const finalize = await step.run('batch-finalize', async () => {
      const endNow = clock.now();
      await releaseCampaignLock(campaignId, workerId);
      const updated = await syncCampaignCounts(campaignId, workerId, endNow, override);

      if (override?.status === 'PAUSED_DAILY_LIMIT') {
        await db.transaction(async (tx) => {
          await recordEventAudit(tx, eventId, { id: null, identifier: 'inngest-worker' },
            'mail_campaign.paused_daily_limit', 'mail_campaign', campaignId,
            { status: 'SENDING' }, { status: 'PAUSED_DAILY_LIMIT', totalAccepted: updated.totalAccepted, totalPending: updated.totalPending });
        });
      } else if (override?.status === 'PAUSED') {
        await db.transaction(async (tx) => {
          await recordEventAudit(tx, eventId, { id: null, identifier: 'inngest-worker' },
            'mail_campaign.paused', 'mail_campaign', campaignId,
            { status: 'SENDING' }, { status: 'PAUSED', pauseReason: updated.pauseReason });
        });
      } else if (updated.status === 'COMPLETED' || updated.status === 'FAILED') {
        await db.transaction(async (tx) => {
          await recordEventAudit(tx, eventId, { id: null, identifier: 'inngest-worker' },
            `mail_campaign.${updated.status.toLowerCase()}`, 'mail_campaign', campaignId,
            { status: 'SENDING' }, { status: updated.status, totalAccepted: updated.totalAccepted, totalFailed: updated.totalFailed });
        });
      }

      const hasMore = updated.status === 'SENDING'
        && updated.dispatchGeneration === generation
        && updated.totalPending > 0;

      let nextRetryAtIso: string | null = null;
      if (hasMore && !retryAfterMs && stopReason === 'NO_ELIGIBLE_PENDING') {
        const nextAt = await getNextRetryWakeupAt(campaignId, endNow);
        if (nextAt) {
          nextRetryAtIso = nextAt.toISOString();
        }
      }

      return {
        status: updated.status,
        hasMore,
        totalPending: updated.totalPending,
        nextRetryAtIso,
      };
    });

    if (finalize.hasMore) {
      let slept = false;
      if (retryAfterMs && retryAfterMs > 0) {
        await step.sleep('wait-rate-limit', retryAfterMs);
        slept = true;
      } else if (finalize.nextRetryAtIso) {
        await step.sleepUntil('wait-retry-backoff', new Date(finalize.nextRetryAtIso));
        slept = true;
      }

      let shouldContinue = true;
      if (slept) {
        shouldContinue = await step.run('verify-continue-after-sleep', async () => {
          const [live] = await db.select({
            status: emailCampaigns.status,
            dispatchGeneration: emailCampaigns.dispatchGeneration,
            totalPending: emailCampaigns.totalPending,
          }).from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
          return Boolean(
            live && live.status === 'SENDING' && live.dispatchGeneration === generation && live.totalPending > 0,
          );
        });
      }

      if (shouldContinue) {
        const nextBatchIndex = batchIndex + 1;
        await step.sendEvent(
          'schedule-next-batch',
          campaignBatchEvent.create(
            {
              campaignId,
              eventId,
              generation,
              batchIndex: nextBatchIndex,
              batchSize: boundedBatchSize,
              reason: slept ? 'RESUME_AFTER_BACKOFF' : 'CONTINUE',
            },
            { id: `campaign:${campaignId}:gen-${generation}:batch-${nextBatchIndex}` },
          ),
        );
      }
    }

    return {
      processedCount,
      acceptedCount,
      failedCount,
      unknownCount,
      retriedCount,
      stopReason,
      status: finalize.status,
      hasMore: finalize.hasMore,
    };
  },
);
