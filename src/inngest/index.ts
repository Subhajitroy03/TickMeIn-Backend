import { serve } from 'inngest/express';
import { env } from '../config/env';
import { inngest } from './client';
import { campaignProcessBatchFn } from './functions/campaign-process-batch';
import { campaignReconcileFn } from './functions/campaign-reconcile';
import { campaignResumeFn } from './functions/campaign-resume';
import { campaignStartFn } from './functions/campaign-start';
import { outboxDispatchFn } from './functions/outbox-dispatch';

export const inngestFunctions = [
  campaignStartFn,
  campaignProcessBatchFn,
  campaignResumeFn,
  outboxDispatchFn,
  campaignReconcileFn,
] as const;

export const inngestServeHandler = serve({
  client: inngest,
  functions: inngestFunctions,
  ...(env.INNGEST_SIGNING_KEY ? { signingKey: env.INNGEST_SIGNING_KEY } : {}),
  ...(env.INNGEST_SIGNING_KEY_FALLBACK ? { signingKeyFallback: env.INNGEST_SIGNING_KEY_FALLBACK } : {}),
});

export { inngest, isInngestConfigured, setInngestSenderOverride, type InngestSendPayload } from './client';
export { MAIL_EVENT_NAMES } from './events';
export { dispatchOutboxEvents, enqueueOutboxEvent, tryDispatchOutboxNow } from './outbox.service';
