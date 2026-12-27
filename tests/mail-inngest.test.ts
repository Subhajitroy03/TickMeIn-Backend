import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import express from 'express';
import { Inngest } from 'inngest';
import { serve } from 'inngest/express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { env } from '../src/config/env';
import {
  emailCampaignRecipients, emailCampaigns, emailDailyQuotas, emailQuotaReservations,
  emailSendAttempts, outboxEvents,
} from '../src/db/schema';
import {
  dispatchOutboxEvents, enqueueOutboxEvent, MAIL_EVENT_NAMES, setInngestSenderOverride,
  type InngestSendPayload,
} from '../src/inngest';
import {
  acquireCampaignLock, claimNextRecipient, executeRecipientSmtpStep, persistRecipientSmtpOutcome,
  prepareNextRecipientForSend, reconcileMailSystem, recoverStaleProcessingRecipients,
  releaseCampaignLock, syncCampaignCounts,
} from '../src/modules/mail/mail-processor.service';
import {
  getSenderScope, setMailTransportOverride, type MailTransportSendResult, type OutgoingMailMessage,
} from '../src/modules/mail/mail-transport.service';
import { adminToken, api, asAdmin, makeAttendee, moveClock, pinClock, resetDb, seedEvent, unpinClock } from './helpers';

let at: string;
let eventId: string;
let sentLog: OutgoingMailMessage[];
let sendBehavior: (msg: OutgoingMailMessage) => Promise<MailTransportSendResult>;
let inngestSentLog: InngestSendPayload[];
let inngestSendBehavior: (events: InngestSendPayload[]) => Promise<{ ids: string[] }>;

const mailUrl = (path: string) => `/api/v1/admin/events/${eventId}/mail${path}`;

beforeEach(async () => {
  await resetDb();
  pinClock('2026-11-20T10:00:00+05:30');
  const event = await seedEvent('ACTIVE');
  eventId = event.id;
  at = await adminToken();

  sentLog = [];
  let smtpSeq = 0;
  sendBehavior = async (msg) => {
    sentLog.push(msg);
    smtpSeq += 1;
    return { messageId: `<inngest-msg-${smtpSeq}@mock.local>`, accepted: [msg.to], rejected: [] };
  };
  setMailTransportOverride(() => ({ sendMail: (msg) => sendBehavior(msg) }));

  inngestSentLog = [];
  let evSeq = 0;
  inngestSendBehavior = async (events) => {
    inngestSentLog.push(...events);
    return {
      ids: events.map(() => {
        evSeq += 1;
        return `evt-mock-${evSeq}`;
      }),
    };
  };
  setInngestSenderOverride((events) => inngestSendBehavior(events));
});

afterEach(() => {
  setMailTransportOverride(null);
  setInngestSenderOverride(null);
  unpinClock();
});

describe('Inngest endpoint & signature protection', () => {
  it('exposes /api/inngest GET introspection and enforces SDK signature verification in cloud mode', async () => {
    const getRes = await api().get('/api/inngest');
    expect(getRes.status).toBe(200);
    // 5 primary functions + 3 registered onFailure handlers = 8 Inngest function configs
    expect(getRes.body).toHaveProperty('function_count', 8);
    expect(getRes.body).toHaveProperty('mode', 'dev');

    // Verify official Inngest SDK rejects unsigned POST/PUT in cloud mode
    const cloudApp = express();
    cloudApp.use(express.json());
    const cloudClient = new Inngest({
      id: 'tickmein-cloud-test',
      isDev: false,
      signingKey: 'signkey-test-0123456789abcdef0123456789abcdef',
      eventKey: 'test-event-key',
    });
    const pingFn = cloudClient.createFunction(
      { id: 'ping', triggers: [{ event: 'mail/ping.v1' }] },
      async () => ({ ok: true }),
    );
    cloudApp.use('/api/inngest', serve({ client: cloudClient, functions: [pingFn] }));

    const unsignedPost = await request(cloudApp).post('/api/inngest').send({ test: true });
    expect(unsignedPost.status).toBeGreaterThanOrEqual(400);
    expect(unsignedPost.status).toBeLessThan(500);
  });
});

describe('Transactional outbox creation, publishing, recovery, and duplicate event idempotency', () => {
  it('writes outbox event atomically on campaign start, publishes to Inngest, and persists PUBLISHED status', async () => {
    await makeAttendee('OB-1', { email: 'ob1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Outbox Start Test',
      subject: 'Hello {{user_name}}',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    expect(created.status).toBe(201);
    const cid = created.body.data.id as string;

    const started = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`));
    expect(started.status).toBe(200);
    expect(started.body.data.status).toBe('SENDING');
    expect(started.body.data.dispatchGeneration).toBe(2);

    const outboxRows = await db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, cid));
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]).toMatchObject({
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_START,
      status: 'PUBLISHED',
      attempts: 1,
      idempotencyKey: `campaign:${cid}:start:gen-2`,
    });
    expect(inngestSentLog).toHaveLength(1);
    expect(inngestSentLog[0]).toMatchObject({
      id: `campaign:${cid}:start:gen-2`,
      name: MAIL_EVENT_NAMES.CAMPAIGN_START,
    });
  });

  it('keeps outbox row PENDING on Inngest publish failure and recovers on retry without duplicates', async () => {
    await makeAttendee('OBR-1', { email: 'obr1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Outbox Recovery',
      subject: 'Hello',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;

    inngestSendBehavior = async () => {
      throw new Error('Inngest API 503 unavailable');
    };

    const started = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`));
    expect(started.status).toBe(200);
    expect(started.body.data.status).toBe('SENDING');

    const [afterFail] = await db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, cid));
    expect(afterFail.status).toBe('PENDING');
    expect(afterFail.attempts).toBe(1);
    expect(afterFail.lastError).toContain('503 unavailable');
    expect(afterFail.publishedAt).toBeNull();

    // Restore Inngest publisher and advance clock past 5s backoff
    inngestSendBehavior = async (events) => {
      inngestSentLog.push(...events);
      return { ids: ['evt-recovered-1'] };
    };
    moveClock('2026-11-20T10:00:10+05:30');

    const disp = await asAdmin(at).post(mailUrl('/outbox/dispatch'));
    expect(disp.status).toBe(200);
    expect(disp.body.data).toMatchObject({ claimed: 1, published: 1, retried: 0 });

    const [afterRecover] = await db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, cid));
    expect(afterRecover.status).toBe('PUBLISHED');
    expect(afterRecover.inngestEventIds).toEqual(['evt-recovered-1']);

    // Duplicate enqueue with identical idempotency key is a no-op
    await db.transaction(async (tx) => {
      await enqueueOutboxEvent(tx, {
        aggregateType: 'email_campaign',
        aggregateId: cid,
        eventName: MAIL_EVENT_NAMES.CAMPAIGN_START,
        idempotencyKey: afterRecover.idempotencyKey,
        payload: { campaignId: cid, eventId, generation: 2, requestedBy: 'dup' },
      });
    });
    const allForCid = await db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, cid));
    expect(allForCid).toHaveLength(1);
    const secondDispatch = await dispatchOutboxEvents({ limit: 10 });
    expect(secondDispatch.claimed).toBe(0);
  });
});

describe('Campaign editing, progress reporting, concurrent claiming, and step-level SMTP duplicate safety', () => {
  it('supports editing a DRAFT/READY campaign and reports PostgreSQL-calculated progress including 60s rolling usage', async () => {
    await makeAttendee('ED-1', { email: 'ed1@example.com' });
    await makeAttendee('ED-2', { email: 'ed2@example.com' });

    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Draft Campaign',
      subject: 'Initial',
      htmlBody: '<p>Initial {{user_name}}</p>',
      saveAsDraft: true,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe('DRAFT');
    const cid = created.body.data.id as string;

    const edited = await asAdmin(at).put(mailUrl(`/campaigns/${cid}`)).send({
      name: 'Edited Ready Campaign',
      subject: 'Updated {{order_id}}',
      htmlBody: '<p>Updated {{user_name}}</p>{{code_image}}',
      saveAsDraft: false,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      name: 'Edited Ready Campaign',
      subject: 'Updated {{order_id}}',
      status: 'READY',
      totalPending: 2,
    });

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 1 }).expect(200);

    const progress = await asAdmin(at).get(mailUrl(`/campaigns/${cid}/progress`));
    expect(progress.status).toBe(200);
    expect(progress.body.data).toMatchObject({
      status: 'SENDING',
      counts: {
        totalRecipients: 2,
        pending: 1,
        processing: 0,
        acceptedBySmtp: 1,
        failed: 0,
        skipped: 0,
        unknown: 0,
      },
      quota: {
        acceptedToday: 1,
        remainingToday: 499,
        rateLimitUsedInWindow: 1,
        rateLimitRemainingInWindow: 59,
      },
    });
    expect(progress.body.data.timestamps.startedAt).toBeTruthy();
    expect(progress.body.data.timestamps.lastProcessedAt).toBeTruthy();
  });

  it('prevents two concurrent workers from claiming the same recipient via SKIP LOCKED', async () => {
    await makeAttendee('CL-1', { email: 'cl1@example.com' });
    await makeAttendee('CL-2', { email: 'cl2@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Concurrent Claim',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    const now = new Date('2026-11-20T10:00:00+05:30');
    const [c1, c2, c3] = await Promise.all([
      claimNextRecipient(cid, 'worker-1', now),
      claimNextRecipient(cid, 'worker-2', now),
      claimNextRecipient(cid, 'worker-3', now),
    ]);

    const claimed = [c1, c2, c3].filter(Boolean);
    expect(claimed).toHaveLength(2);
    expect(new Set(claimed.map((r) => r!.id)).size).toBe(2);
  });

  it('prevents duplicate SMTP sends on Inngest step retry after smtpSubmittedAt fence and supports UNKNOWN resolution', async () => {
    await makeAttendee('IDEM-1', { email: 'idem1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Retry Safety',
      subject: 'Pass',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    const workerId = 'inngest-test-worker';
    const now = new Date('2026-11-20T10:00:00+05:30');
    const lock = await acquireCampaignLock(eventId, cid, workerId, now);
    expect(lock.kind).toBe('acquired');
    if (lock.kind !== 'acquired') throw new Error('Expected lock');

    const prep = await prepareNextRecipientForSend({
      campaign: lock.campaign,
      event: lock.event,
      workerId,
      senderScope: getSenderScope(),
      now,
    });
    expect(prep.kind).toBe('SEND');
    if (prep.kind !== 'SEND') throw new Error('Expected SEND ticket');

    // Simulate a crash mid-transport after smtpSubmittedAt was written (before providerMessageId or DB persist)
    sendBehavior = async (msg) => {
      sentLog.push(msg);
      throw Object.assign(new Error('Simulated worker crash before response'), { code: 'ECONNRESET', afterSubmission: true });
    };
    const firstAttempt = await executeRecipientSmtpStep(prep.ticket);
    expect(firstAttempt.kind).toBe('SMTP_ERROR');
    expect(sentLog).toHaveLength(1);

    // Simulate Inngest retrying the exact same smtp-send step!
    // Must REFUSE to call transport.sendMail a second time because smtpSubmittedAt is already set.
    const retryAttempt = await executeRecipientSmtpStep(prep.ticket);
    expect(retryAttempt.kind).toBe('AMBIGUOUS_CRASH_RECOVERY');
    expect(sentLog).toHaveLength(1); // Still only 1 SMTP attempt!

    const persisted = await persistRecipientSmtpOutcome(prep.ticket, retryAttempt, { inngestRunId: 'run-123' });
    expect(persisted.outcome).toBe('UNKNOWN');
    await releaseCampaignLock(cid, workerId);
    await syncCampaignCounts(cid, workerId, now);

    // Quota reservation is preserved as UNKNOWN
    const [quotaRow] = await db.select().from(emailDailyQuotas);
    expect(quotaRow.unknownCount).toBe(1);
    expect(quotaRow.acceptedCount).toBe(0);

    const [attemptRow] = await db.select().from(emailSendAttempts).where(eq(emailSendAttempts.recipientId, prep.ticket.recipientId));
    expect(attemptRow.outcome).toBe('AMBIGUOUS_UNKNOWN');

    // Inspect recipient detail endpoint
    const recDetail = await asAdmin(at).get(mailUrl(`/campaigns/${cid}/recipients/${prep.ticket.recipientId}`));
    expect(recDetail.status).toBe(200);
    expect(recDetail.body.data.status).toBe('UNKNOWN');
    expect(recDetail.body.data.attemptHistory).toHaveLength(1);

    // Admin resolves UNKNOWN as MARK_SENT after checking Gmail Sent folder
    const resolved = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/recipients/${prep.ticket.recipientId}/resolve`)).send({
      resolution: 'MARK_SENT',
      note: 'Verified in Gmail Sent folder',
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data.recipient.status).toBe('SENT');
    expect(resolved.body.data.campaign.totalAccepted).toBe(1);
    expect(resolved.body.data.campaign.totalUnknown).toBe(0);

    const [quotaAfterResolve] = await db.select().from(emailDailyQuotas);
    expect(quotaAfterResolve.acceptedCount).toBe(1);
    expect(quotaAfterResolve.unknownCount).toBe(0);
  });

  it('recovers stale PROCESSING leases differently for pre-SMTP vs post-SMTP crashes and re-enqueues stalled SENDING campaigns', async () => {
    const aPre = await makeAttendee('REC-PRE', { email: 'recpre@example.com' });
    const aPost = await makeAttendee('REC-POST', { email: 'recpost@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Reconcile Recovery',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;

    // Also create a PAUSED_DAILY_LIMIT campaign to verify reconcile NEVER auto-resumes it
    await makeAttendee('DL-1', { email: 'dl1@example.com' });
    const pausedDailyRes = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Daily Paused',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
      audience: { mode: 'SELECTED', attendeeIds: [aPre.id] },
    });
    const dailyPausedId = pausedDailyRes.body.data.id as string;
    await db.update(emailCampaigns).set({
      status: 'PAUSED_DAILY_LIMIT',
      pausedAt: new Date('2026-11-19T18:00:00+05:30'),
    }).where(eq(emailCampaigns.id, dailyPausedId));

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    const [recPre] = await db.select().from(emailCampaignRecipients)
      .where(and(eq(emailCampaignRecipients.campaignId, cid), eq(emailCampaignRecipients.attendeeId, aPre.id)));
    const [recPost] = await db.select().from(emailCampaignRecipients)
      .where(and(eq(emailCampaignRecipients.campaignId, cid), eq(emailCampaignRecipients.attendeeId, aPost.id)));

    const [quotaRow] = await db.insert(emailDailyQuotas).values({
      senderScope: getSenderScope(),
      quotaDate: '2026-11-20',
      timezone: 'Asia/Kolkata',
      acceptedCount: 0,
      reservedCount: 2,
      unknownCount: 0,
    }).returning();

    const expiredAt = new Date('2026-11-20T09:50:00+05:30');
    await db.insert(emailQuotaReservations).values([
      {
        quotaId: quotaRow.id,
        senderScope: getSenderScope(),
        quotaDate: '2026-11-20',
        kind: 'CAMPAIGN',
        campaignId: cid,
        recipientId: recPre.id,
        status: 'RESERVED',
        expiresAt: expiredAt,
      },
      {
        quotaId: quotaRow.id,
        senderScope: getSenderScope(),
        quotaDate: '2026-11-20',
        kind: 'CAMPAIGN',
        campaignId: cid,
        recipientId: recPost.id,
        status: 'RESERVED',
        expiresAt: expiredAt,
      },
    ]);

    // Pre-SMTP crash: smtpSubmittedAt is null
    await db.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      lockedBy: 'dead-worker-1',
      leaseExpiresAt: expiredAt,
      smtpSubmittedAt: null,
    }).where(eq(emailCampaignRecipients.id, recPre.id));

    // Post-SMTP crash: smtpSubmittedAt is NOT null
    await db.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      lockedBy: 'dead-worker-2',
      leaseExpiresAt: expiredAt,
      smtpSubmittedAt: new Date('2026-11-20T09:49:30+05:30'),
    }).where(eq(emailCampaignRecipients.id, recPost.id));

    // Simulate campaign stalled > 3 minutes with expired lock
    await db.update(emailCampaigns).set({
      processingLockId: 'dead-worker-lock',
      processingLockExpiresAt: expiredAt,
      startedAt: new Date('2026-11-20T09:45:00+05:30'),
      lastProcessedAt: new Date('2026-11-20T09:45:00+05:30'),
    }).where(eq(emailCampaigns.id, cid));

    const summary = await reconcileMailSystem({ now: new Date('2026-11-20T10:00:00+05:30') });
    expect(summary.recoveredPending).toBe(1);
    expect(summary.markedUnknown).toBe(1);
    expect(summary.releasedLocks).toBe(1);
    expect(summary.stalledCampaigns.map((c) => c.id)).toContain(cid);
    expect(summary.stalledCampaigns.map((c) => c.id)).not.toContain(dailyPausedId);

    const [preAfter] = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.id, recPre.id));
    const [postAfter] = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.id, recPost.id));
    expect(preAfter.status).toBe('PENDING');
    expect(postAfter.status).toBe('UNKNOWN');

    const [quotaAfter] = await db.select().from(emailDailyQuotas).where(eq(emailDailyQuotas.id, quotaRow.id));
    expect(quotaAfter.reservedCount).toBe(0);
    expect(quotaAfter.unknownCount).toBe(1);

    // PAUSED_DAILY_LIMIT campaign remains PAUSED_DAILY_LIMIT
    const [dailyPausedAfter] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, dailyPausedId));
    expect(dailyPausedAfter.status).toBe('PAUSED_DAILY_LIMIT');
  });

  it('allows admin to REQUEUE an UNKNOWN recipient only when confirmNotSent=true', async () => {
    await makeAttendee('RQ-1', { email: 'rq1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Requeue Test',
      subject: 'Pass',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    sendBehavior = async () => {
      throw Object.assign(new Error('Timeout after DATA'), { code: 'ETIMEDOUT', afterSubmission: true });
    };
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 }).expect(200);

    const [rec] = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, cid));
    expect(rec.status).toBe('UNKNOWN');

    // Missing confirmNotSent=true fails validation
    const invalidReq = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/recipients/${rec.id}/resolve`)).send({
      resolution: 'REQUEUE',
      confirmNotSent: false,
    });
    expect(invalidReq.status).toBe(422);

    const validReq = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/recipients/${rec.id}/resolve`)).send({
      resolution: 'REQUEUE',
      confirmNotSent: true,
      autoStart: true,
      note: 'Confirmed bounce/not delivered in SMTP relay logs',
    });
    expect(validReq.status).toBe(200);
    expect(validReq.body.data.recipient.status).toBe('PENDING');
    expect(validReq.body.data.campaign.status).toBe('SENDING');
    expect(validReq.body.data.campaign.totalPending).toBe(1);

    // Now send succeeds
    sendBehavior = async (msg) => {
      sentLog.push(msg);
      return { messageId: `<ok-${crypto.randomUUID()}@mock>`, accepted: [msg.to], rejected: [] };
    };
    const proc = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(proc.status).toBe(200);
    expect(proc.body.data.status).toBe('COMPLETED');
    expect(proc.body.data.totalAccepted).toBe(1);
    expect(sentLog).toHaveLength(1);
  });

  it('persists in-flight SMTP outcomes across Pause and blocks pre-fence SMTP on Cancel without leaking quota', async () => {
    await makeAttendee('RC-1', { email: 'rc1@example.com' });
    await makeAttendee('RC-2', { email: 'rc2@example.com' });
    await makeAttendee('RC-3', { email: 'rc3@example.com' });

    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Pause Cancel Race',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    const workerId = 'race-worker-1';
    const now = new Date('2026-11-20T10:00:00+05:30');
    const lock = await acquireCampaignLock(eventId, cid, workerId, now);
    if (lock.kind !== 'acquired') throw new Error('Expected lock');

    // Worker claims RC-1 before admin clicks Pause
    const prep1 = await prepareNextRecipientForSend({
      campaign: lock.campaign,
      event: lock.event,
      workerId,
      senderScope: getSenderScope(),
      now,
    });
    if (prep1.kind !== 'SEND') throw new Error('Expected SEND ticket');

    // Admin pauses while RC-1 is in flight
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/pause`)).expect(200);

    // RC-1 finishes SMTP and persists SENT despite campaign now being PAUSED
    const smtp1 = await executeRecipientSmtpStep(prep1.ticket);
    expect(smtp1.kind).toBe('ACCEPTED');
    const persisted1 = await persistRecipientSmtpOutcome(prep1.ticket, smtp1);
    expect(persisted1.outcome).toBe('ACCEPTED');

    const syncedAfterPause = await syncCampaignCounts(cid, workerId, now, { status: 'PAUSED' });
    expect(syncedAfterPause.status).toBe('PAUSED');
    expect(syncedAfterPause.totalAccepted).toBe(1);

    // Resume, claim RC-2, then admin cancels BEFORE RC-2 hits SMTP fence
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/resume`)).expect(200);
    const lock2 = await acquireCampaignLock(eventId, cid, 'race-worker-2', now);
    if (lock2.kind !== 'acquired') throw new Error('Expected lock2');
    const prep2 = await prepareNextRecipientForSend({
      campaign: lock2.campaign,
      event: lock2.event,
      workerId: 'race-worker-2',
      senderScope: getSenderScope(),
      now,
    });
    if (prep2.kind !== 'SEND') throw new Error('Expected SEND ticket 2');

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/cancel`)).expect(200);

    // Pre-fence worker sees CANCELLED and aborts without calling transport.sendMail
    const smtp2 = await executeRecipientSmtpStep(prep2.ticket);
    expect(smtp2).toMatchObject({ kind: 'NO_LONGER_PROCESSING', status: 'CANCELLED' });
    expect(sentLog).toHaveLength(1); // Only RC-1 was sent!

    const persisted2 = await persistRecipientSmtpOutcome(prep2.ticket, smtp2);
    expect(persisted2.outcome).toBe('SKIPPED');

    // Sync must NEVER overwrite CANCELLED even if an override is passed
    const syncedAfterCancel = await syncCampaignCounts(cid, 'race-worker-2', now, { status: 'PAUSED' });
    expect(syncedAfterCancel.status).toBe('CANCELLED');
    expect(syncedAfterCancel.totalAccepted).toBe(1);
    expect(syncedAfterCancel.totalSkipped).toBe(2);

    // RC-2's quota reservation was released cleanly (only RC-1 counts as accepted)
    const [quotaRow] = await db.select().from(emailDailyQuotas);
    expect(quotaRow.acceptedCount).toBe(1);
    expect(quotaRow.reservedCount).toBe(0);
  });

  it('rejects a stale zombie worker at the smtp_submitted_at fence without touching the new owner', async () => {
    await makeAttendee('ZB-1', { email: 'zb1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Zombie Fence',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    const t0 = new Date('2026-11-20T10:00:00+05:30');
    const lock1 = await acquireCampaignLock(eventId, cid, 'zombie-worker', t0);
    if (lock1.kind !== 'acquired') throw new Error('Expected lock1');
    const prepZombie = await prepareNextRecipientForSend({
      campaign: lock1.campaign,
      event: lock1.event,
      workerId: 'zombie-worker',
      senderScope: getSenderScope(),
      now: t0,
    });
    if (prepZombie.kind !== 'SEND') throw new Error('Expected zombie ticket');

    // Simulate lease expiry + recovery + reclaim by fresh worker-2
    const t1 = new Date('2026-11-20T10:02:00+05:30');
    moveClock('2026-11-20T10:02:00+05:30');
    await recoverStaleProcessingRecipients(cid, t1);
    await releaseCampaignLock(cid, 'zombie-worker');

    const lock2 = await acquireCampaignLock(eventId, cid, 'fresh-worker', t1);
    if (lock2.kind !== 'acquired') throw new Error('Expected lock2');
    const prepFresh = await prepareNextRecipientForSend({
      campaign: lock2.campaign,
      event: lock2.event,
      workerId: 'fresh-worker',
      senderScope: getSenderScope(),
      now: t1,
    });
    if (prepFresh.kind !== 'SEND') throw new Error('Expected fresh ticket');

    // Zombie worker wakes up and tries to enter SMTP fence -> rejected with LEASE_LOST
    const zombieSmtp = await executeRecipientSmtpStep(prepZombie.ticket);
    expect(zombieSmtp).toMatchObject({ kind: 'NO_LONGER_PROCESSING', status: 'LEASE_LOST' });
    expect(sentLog).toHaveLength(0);

    const zombiePersist = await persistRecipientSmtpOutcome(prepZombie.ticket, zombieSmtp);
    expect(zombiePersist).toMatchObject({ alreadyFinalized: true, outcome: 'SKIPPED' });

    // Fresh worker still owns the lease and sends once cleanly
    const freshSmtp = await executeRecipientSmtpStep(prepFresh.ticket);
    expect(freshSmtp.kind).toBe('ACCEPTED');
    const freshPersist = await persistRecipientSmtpOutcome(prepFresh.ticket, freshSmtp);
    expect(freshPersist.outcome).toBe('ACCEPTED');
    expect(sentLog).toHaveLength(1);
  });

  it('reclaims expired PROCESSING outbox locks and recovers FAILED outbox rows with includeFailed=true', async () => {
    await makeAttendee('OBL-1', { email: 'obl1@example.com' });
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Outbox Lock & Failed Recovery',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;

    const staleTime = new Date('2026-11-20T09:50:00+05:30');
    const [stuckRow] = await db.insert(outboxEvents).values({
      aggregateType: 'email_campaign',
      aggregateId: cid,
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_START,
      eventVersion: 'v1',
      idempotencyKey: `campaign:${cid}:stuck-proc`,
      payload: { campaignId: cid, eventId, generation: 2, requestedBy: 'admin' },
      status: 'PROCESSING',
      attempts: 1,
      maxAttempts: 10,
      lockedAt: staleTime,
      lockedBy: 'crashed-outbox-worker',
      createdAt: staleTime,
      updatedAt: staleTime,
    }).returning();

    const [failedRow] = await db.insert(outboxEvents).values({
      aggregateType: 'email_campaign',
      aggregateId: cid,
      eventName: MAIL_EVENT_NAMES.CAMPAIGN_BATCH,
      eventVersion: 'v1',
      idempotencyKey: `campaign:${cid}:exhausted-failed`,
      payload: { campaignId: cid, eventId, generation: 2, batchIndex: 1 },
      status: 'FAILED',
      attempts: 10,
      maxAttempts: 10,
      lastError: 'Exhausted retries',
      createdAt: staleTime,
      updatedAt: staleTime,
    }).returning();

    // Default dispatch reclaims expired PROCESSING lock, skips FAILED row
    const d1 = await dispatchOutboxEvents({ limit: 10, now: new Date('2026-11-20T10:00:00+05:30') });
    expect(d1.published).toBe(1);
    expect(d1.publishedIds).toEqual([stuckRow.id]);

    const [stuckAfter] = await db.select().from(outboxEvents).where(eq(outboxEvents.id, stuckRow.id));
    expect(stuckAfter.status).toBe('PUBLISHED');
    expect(stuckAfter.attempts).toBe(3);

    // Explicit includeFailed recovers the FAILED row via HTTP endpoint
    const d2 = await asAdmin(at).post(mailUrl('/outbox/dispatch')).send({ includeFailed: true });
    expect(d2.status).toBe(200);
    expect(d2.body.data.published).toBe(1);

    const [failedAfter] = await db.select().from(outboxEvents).where(eq(outboxEvents.id, failedRow.id));
    expect(failedAfter.status).toBe('PUBLISHED');
  });

  it('prevents stale worker outcome overwrite, preserves admin UNKNOWN resolution, and enforces sender-scoped shared quota across campaigns', async () => {
    const a1 = await makeAttendee('SW-1', { email: 'sw1@example.com' });
    const a2 = await makeAttendee('SW-2', { email: 'sw2@example.com' });

    const c1Res = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Campaign One',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
      audience: { mode: 'SELECTED', attendeeIds: [a1.id] },
    });
    const c2Res = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Campaign Two',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
      audience: { mode: 'SELECTED', attendeeIds: [a2.id] },
    });
    const cid1 = c1Res.body.data.id as string;
    const cid2 = c2Res.body.data.id as string;

    await asAdmin(at).post(mailUrl(`/campaigns/${cid1}/start`)).expect(200);
    await asAdmin(at).post(mailUrl(`/campaigns/${cid2}/start`)).expect(200);

    // 1. Stale worker cannot overwrite newer worker's outcome or admin's UNKNOWN resolution
    const t0 = new Date('2026-11-20T10:00:00+05:30');
    const lock1 = await acquireCampaignLock(eventId, cid1, 'stale-w1', t0);
    if (lock1.kind !== 'acquired') throw new Error('Expected lock1');
    const prep1 = await prepareNextRecipientForSend({
      campaign: lock1.campaign,
      event: lock1.event,
      workerId: 'stale-w1',
      senderScope: getSenderScope(),
      now: t0,
    });
    if (prep1.kind !== 'SEND') throw new Error('Expected SEND ticket 1');

    // Simulate worker 1 completing SMTP after fence, then stalling before persist
    const smtp1 = await executeRecipientSmtpStep(prep1.ticket);
    expect(smtp1.kind).toBe('ACCEPTED');

    // Lease expires and worker/reconciler transitions it to UNKNOWN; admin explicitly resolves MARK_FAILED (keep quota)
    const t1 = new Date('2026-11-20T10:02:00+05:30');
    moveClock('2026-11-20T10:02:00+05:30');
    await db.update(emailCampaignRecipients).set({
      providerMessageId: null,
      leaseExpiresAt: new Date('2026-11-20T10:01:00+05:30'),
    }).where(eq(emailCampaignRecipients.id, prep1.ticket.recipientId));
    await recoverStaleProcessingRecipients(cid1, t1);
    await releaseCampaignLock(cid1, 'stale-w1');

    const resolved = await asAdmin(at).post(mailUrl(`/campaigns/${cid1}/recipients/${prep1.ticket.recipientId}/resolve`)).send({
      resolution: 'MARK_FAILED',
      releaseQuota: false,
      note: 'Admin confirmed permanent failure',
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data.recipient.status).toBe('FAILED');

    // Late persist from stale-w1 must NOT overwrite admin's resolution!
    const latePersist = await persistRecipientSmtpOutcome(prep1.ticket, smtp1, { now: t1 });
    expect(latePersist.alreadyFinalized).toBe(true);
    const [recAfterLate] = await db.select().from(emailCampaignRecipients)
      .where(eq(emailCampaignRecipients.id, prep1.ticket.recipientId));
    expect(recAfterLate.status).toBe('FAILED');
    expect(recAfterLate.resolvedBy).toBeTruthy();

    // Quota reservation was preserved as UNKNOWN (usedToday = 1)
    const [quota1] = await db.select().from(emailDailyQuotas);
    expect(quota1.unknownCount).toBe(1);

    // 2. Concurrent campaigns share the exact same global sender-scoped daily quota (500/day)
    // Top up quota to 499 used (1 remaining across ALL campaigns!)
    await db.update(emailDailyQuotas).set({ acceptedCount: 498, unknownCount: 1 }).where(eq(emailDailyQuotas.id, quota1.id));

    // Campaign 2 consumes the 500th slot
    const p2 = await asAdmin(at).post(mailUrl(`/campaigns/${cid2}/process`)).send({ batchSize: 10 });
    expect(p2.status).toBe(200);
    expect(p2.body.data.status).toBe('COMPLETED');
    expect(p2.body.data.usedToday).toBe(500);
    expect(p2.body.data.remainingToday).toBe(0);

    // A 3rd campaign for the same sender sees 0 remaining quota on start
    const a3 = await makeAttendee('SW-3', { email: 'sw3@example.com' });
    const c3Res = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Campaign Three',
      subject: 'Hi',
      htmlBody: '<p>{{scan_id}}</p>',
      audience: { mode: 'SELECTED', attendeeIds: [a3.id] },
    });
    const cid3 = c3Res.body.data.id as string;
    const start3 = await asAdmin(at).post(mailUrl(`/campaigns/${cid3}/start`));
    expect(start3.status).toBe(409);
    expect(start3.body.error.code).toBe('DAILY_QUOTA_EXHAUSTED');

    // 3. Stale generation lock check rejects obsolete generation events
    const staleGenLock = await acquireCampaignLock(eventId, cid1, 'obsolete-worker', t1, {
      expectedGeneration: 1, // cid1 is already at generation >= 2
      throwOnConflict: false,
    });
    expect(staleGenLock.kind).toBe('stale_generation');

    // 4. Retrying a FAILED recipient previously marked MARK_FAILED clears resolvedAt and allows delivery
    await db.update(emailDailyQuotas).set({ acceptedCount: 100, unknownCount: 0 }).where(eq(emailDailyQuotas.id, quota1.id));
    const retryRes = await asAdmin(at).post(mailUrl(`/campaigns/${cid1}/retry`)).send({
      includePermanent: true,
      autoStart: true,
    });
    expect(retryRes.status).toBe(200);
    const retryProc = await asAdmin(at).post(mailUrl(`/campaigns/${cid1}/process`)).send({ batchSize: 10 });
    expect(retryProc.status).toBe(200);
    expect(retryProc.body.data.status).toBe('COMPLETED');
    expect(retryProc.body.data.totalAccepted).toBe(1);

    // 5. Cross-event reconcile rejects access to another event's campaign
    const otherEv = await asAdmin(at).post('/api/v1/admin/events').send({ eventName: 'Other Mail Event', eventDate: '2026-12-01' });
    const crossReconcile = await asAdmin(at).post(`/api/v1/admin/events/${otherEv.body.data.id}/mail/campaigns/${cid1}/reconcile`);
    expect(crossReconcile.status).toBe(404);
  });
});
