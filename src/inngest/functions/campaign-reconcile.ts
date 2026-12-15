import { cron } from 'inngest';
import { db } from '../../config/database';
import { reconcileMailSystem } from '../../modules/mail/mail-processor.service';
import { clock } from '../../utils/clock';
import { inngest } from '../client';
import { campaignReconcileEvent, MAIL_EVENT_NAMES } from '../events';
import { dispatchOutboxEvents, enqueueOutboxEvent } from '../outbox.service';

export const campaignReconcileFn = inngest.createFunction(
  {
    id: 'mail-campaign-reconcile',
    name: 'Mail Campaign Reconciler',
    triggers: [
      { event: campaignReconcileEvent },
      cron('*/2 * * * *'),
    ],
    concurrency: { limit: 1 },
    retries: 2,
    timeouts: { finish: '30s' },
    checkpointing: false,
  },
  async ({ event, step }) => {
    const campaignId = event && campaignReconcileEvent.is(event) && typeof event.data.campaignId === 'string'
      ? event.data.campaignId
      : undefined;

    const summary = await step.run('reconcile-mail-state', async () => {
      return reconcileMailSystem({ campaignId });
    });

    const outboxRecovery = await step.run('dispatch-pending-outbox', async () => {
      return dispatchOutboxEvents({ limit: 30 });
    });

    let recoveredCampaigns = 0;
    if (summary.stalledCampaigns.length > 0) {
      recoveredCampaigns = await step.run('requeue-stalled-campaigns', async () => {
        const now = clock.now();
        // 2-minute bucket prevents duplicate batch events within the same reconciliation window
        const timeBucket = Math.floor(now.getTime() / 120_000);
        const outboxIds: string[] = [];

        await db.transaction(async (tx) => {
          for (const c of summary.stalledCampaigns) {
            const outbox = await enqueueOutboxEvent(tx, {
              aggregateType: 'email_campaign',
              aggregateId: c.id,
              eventName: MAIL_EVENT_NAMES.CAMPAIGN_BATCH,
              idempotencyKey: `campaign:${c.id}:reconcile:gen-${c.dispatchGeneration}:b-${timeBucket}`,
              payload: {
                campaignId: c.id,
                eventId: c.eventId,
                generation: c.dispatchGeneration,
                batchIndex: timeBucket,
                reason: 'RECONCILE_STALLED',
              },
            });
            outboxIds.push(outbox.id);
          }
        });

        const res = await dispatchOutboxEvents({ ids: outboxIds, limit: outboxIds.length });
        return res.published;
      });
    }

    return {
      ...summary,
      outboxRecovery,
      recoveredCampaigns,
    };
  },
);
