import { cron } from 'inngest';
import { inngest } from '../client';
import { outboxDispatchEvent } from '../events';
import { dispatchOutboxEvents } from '../outbox.service';

export const outboxDispatchFn = inngest.createFunction(
  {
    id: 'mail-outbox-dispatch',
    name: 'Mail Outbox Dispatcher',
    triggers: [
      { event: outboxDispatchEvent },
      cron('*/1 * * * *'),
    ],
    concurrency: { limit: 1 },
    retries: 3,
    timeouts: { finish: '30s' },
    checkpointing: false,
  },
  async ({ event, step }) => {
    const limit = event && outboxDispatchEvent.is(event) && typeof event.data.limit === 'number'
      ? event.data.limit
      : 30;
    const summary = await step.run('dispatch-pending-outbox', async () => {
      return dispatchOutboxEvents({ limit });
    });
    return summary;
  },
);
