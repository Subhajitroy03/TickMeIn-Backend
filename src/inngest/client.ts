import { Inngest } from 'inngest';
import { env } from '../config/env';
import { logger } from '../utils/logger';

export interface InngestSendPayload {
  id?: string;
  name: string;
  data: Record<string, unknown>;
  v?: string;
  ts?: number;
}

export interface InngestSendResult {
  ids: string[];
}

export type InngestSenderLike = (events: InngestSendPayload[]) => Promise<InngestSendResult>;

let senderOverride: InngestSenderLike | null = null;

/**
 * Allows automated tests to mock Inngest event publishing without calling Inngest Cloud.
 */
export function setInngestSenderOverride(sender: InngestSenderLike | null): void {
  senderOverride = sender;
}

const isExplicitDev = env.INNGEST_DEV === '1' || env.INNGEST_DEV.toLowerCase() === 'true';

export const inngest = new Inngest({
  id: 'tickmein-backend',
  name: 'Tickmein Backend',
  ...(env.INNGEST_EVENT_KEY ? { eventKey: env.INNGEST_EVENT_KEY } : {}),
  ...(env.INNGEST_SIGNING_KEY ? { signingKey: env.INNGEST_SIGNING_KEY } : {}),
  ...(env.INNGEST_SIGNING_KEY_FALLBACK ? { signingKeyFallback: env.INNGEST_SIGNING_KEY_FALLBACK } : {}),
  ...(env.INNGEST_BASE_URL ? { baseUrl: env.INNGEST_BASE_URL } : {}),
  ...(env.INNGEST_ENV ? { env: env.INNGEST_ENV } : {}),
  ...(env.INNGEST_DEV ? { isDev: isExplicitDev } : env.isTest ? { isDev: true } : {}),
  logger,
});

export function isInngestConfigured(): boolean {
  if (senderOverride) return true;
  if (env.isProd) {
    return Boolean(env.INNGEST_EVENT_KEY && env.INNGEST_SIGNING_KEY);
  }
  return Boolean(env.INNGEST_EVENT_KEY || isExplicitDev || env.INNGEST_BASE_URL);
}

export async function sendInngestEvents(events: InngestSendPayload[]): Promise<InngestSendResult> {
  if (events.length === 0) return { ids: [] };
  if (senderOverride) {
    return senderOverride(events);
  }
  const result = await inngest.send(events as Parameters<typeof inngest.send>[0]);
  return { ids: Array.isArray(result?.ids) ? result.ids : [] };
}
