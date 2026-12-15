import { eventType, staticSchema } from 'inngest';

export interface CampaignStartEventData extends Record<string, unknown> {
  campaignId: string;
  eventId: string;
  generation: number;
  requestedBy: string;
  batchSize?: number;
}

export interface CampaignBatchEventData extends Record<string, unknown> {
  campaignId: string;
  eventId: string;
  generation: number;
  batchIndex: number;
  batchSize?: number;
  reason?: string;
}

export interface CampaignResumeEventData extends Record<string, unknown> {
  campaignId: string;
  eventId: string;
  generation: number;
  requestedBy: string;
  batchSize?: number;
}

export interface CampaignCancelEventData extends Record<string, unknown> {
  campaignId: string;
  eventId: string;
  generation: number;
  requestedBy: string;
}

export interface OutboxDispatchEventData extends Record<string, unknown> {
  limit?: number;
  source?: string;
}

export interface CampaignReconcileEventData extends Record<string, unknown> {
  campaignId?: string;
  source?: string;
}

export const MAIL_EVENT_NAMES = {
  CAMPAIGN_START: 'mail/campaign.start.v1',
  CAMPAIGN_BATCH: 'mail/campaign.batch.v1',
  CAMPAIGN_RESUME: 'mail/campaign.resume.v1',
  CAMPAIGN_CANCEL: 'mail/campaign.cancel.v1',
  OUTBOX_DISPATCH: 'mail/outbox.dispatch.v1',
  CAMPAIGN_RECONCILE: 'mail/campaign.reconcile.v1',
} as const;

export type MailEventName = (typeof MAIL_EVENT_NAMES)[keyof typeof MAIL_EVENT_NAMES];

export const campaignStartEvent = eventType(MAIL_EVENT_NAMES.CAMPAIGN_START, {
  version: 'v1',
  schema: staticSchema<CampaignStartEventData>(),
});

export const campaignBatchEvent = eventType(MAIL_EVENT_NAMES.CAMPAIGN_BATCH, {
  version: 'v1',
  schema: staticSchema<CampaignBatchEventData>(),
});

export const campaignResumeEvent = eventType(MAIL_EVENT_NAMES.CAMPAIGN_RESUME, {
  version: 'v1',
  schema: staticSchema<CampaignResumeEventData>(),
});

export const campaignCancelEvent = eventType(MAIL_EVENT_NAMES.CAMPAIGN_CANCEL, {
  version: 'v1',
  schema: staticSchema<CampaignCancelEventData>(),
});

export const outboxDispatchEvent = eventType(MAIL_EVENT_NAMES.OUTBOX_DISPATCH, {
  version: 'v1',
  schema: staticSchema<OutboxDispatchEventData>(),
});

export const campaignReconcileEvent = eventType(MAIL_EVENT_NAMES.CAMPAIGN_RECONCILE, {
  version: 'v1',
  schema: staticSchema<CampaignReconcileEventData>(),
});
