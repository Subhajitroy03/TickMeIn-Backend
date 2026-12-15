import { and, count, eq } from 'drizzle-orm';
import { db } from '../../config/database';
import { emailCampaignRecipients, emailCampaigns } from '../../db/schema';
import { recordEventAudit } from '../../modules/attendees/event-audit.service';
import { recoverStaleProcessingRecipients, syncCampaignCounts } from '../../modules/mail/mail-processor.service';
import { getDailyQuotaStatus } from '../../modules/mail/mail-quota.service';
import { getSenderScope } from '../../modules/mail/mail-transport.service';
import { clock } from '../../utils/clock';
import { logger } from '../../utils/logger';
import { inngest } from '../client';
import { campaignBatchEvent, campaignResumeEvent } from '../events';

export const campaignResumeFn = inngest.createFunction(
  {
    id: 'mail-campaign-resume',
    name: 'Mail Campaign Resume',
    triggers: [{ event: campaignResumeEvent }],
    idempotency: 'event.data.campaignId + ":" + event.data.generation',
    concurrency: { limit: 1, key: 'event.data.campaignId' },
    retries: 3,
    timeouts: { finish: '30s' },
    checkpointing: false,
    onFailure: async ({ event, error }) => {
      const { campaignId, eventId, generation } = event.data.event.data;
      logger.error({ campaignId, eventId, generation, err: error }, 'Inngest mail-campaign-resume failed');
      await db.transaction(async (tx) => {
        await recordEventAudit(tx, eventId, { id: null, identifier: 'inngest-worker' },
          'mail_campaign.inngest_resume_failed', 'mail_campaign', campaignId,
          null, { generation, error: error.message });
      }).catch(() => undefined);
    },
  },
  async ({ event, step, runId }) => {
    const { campaignId, eventId, generation, batchSize } = event.data;

    const init = await step.run('prepare-resume', async () => {
      const now = clock.now();
      await recoverStaleProcessingRecipients(campaignId, now, runId);

      const [campaign] = await db.select().from(emailCampaigns)
        .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.eventId, eventId)))
        .limit(1);

      if (!campaign) return { proceed: false, reason: 'CAMPAIGN_NOT_FOUND' as const };
      if (campaign.status !== 'SENDING') return { proceed: false, reason: `CAMPAIGN_STATUS_${campaign.status}` as const };
      if (campaign.dispatchGeneration !== generation) return { proceed: false, reason: 'STALE_GENERATION' as const };

      const [{ pendingCount }] = await db.select({ pendingCount: count() }).from(emailCampaignRecipients)
        .where(and(eq(emailCampaignRecipients.campaignId, campaignId), eq(emailCampaignRecipients.status, 'PENDING')));

      if (pendingCount === 0) {
        await syncCampaignCounts(campaignId, null, now);
        return { proceed: false, reason: 'NO_PENDING_RECIPIENTS' as const };
      }

      const quota = await getDailyQuotaStatus(getSenderScope(), campaign.dailyLimit, campaign.timezone, now);
      if (quota.remainingToday <= 0) {
        await db.update(emailCampaigns).set({
          status: 'PAUSED_DAILY_LIMIT',
          pausedAt: now,
          pauseReason: 'Daily email quota reached. Resume this campaign on the next day.',
          inngestRunId: runId,
        }).where(eq(emailCampaigns.id, campaignId));
        return { proceed: false, reason: 'DAILY_QUOTA_EXHAUSTED' as const };
      }

      await db.update(emailCampaigns).set({
        inngestRunId: runId,
      }).where(eq(emailCampaigns.id, campaignId));

      return { proceed: true, reason: 'OK' as const, pendingCount };
    });

    if (!init.proceed) {
      return { resumed: false, reason: init.reason };
    }

    await step.sendEvent(
      'enqueue-resumed-batch',
      campaignBatchEvent.create(
        {
          campaignId,
          eventId,
          generation,
          batchIndex: 0,
          ...(batchSize ? { batchSize } : {}),
          reason: 'RESUME',
        },
        { id: `campaign:${campaignId}:gen-${generation}:batch-0` },
      ),
    );

    return { resumed: true, campaignId, generation };
  },
);
