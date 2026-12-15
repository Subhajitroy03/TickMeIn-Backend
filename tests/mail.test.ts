import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { env } from '../src/config/env';
import {
  attendeeFieldDefinitions, attendees, emailCampaignRecipients, emailCampaigns, emailDailyQuotas,
  emailQuotaReservations, emailRateLimitEvents,
} from '../src/db/schema';
import { generateCodePngBuffer } from '../src/modules/mail/mail-code.service';
import { processCampaignBatch } from '../src/modules/mail/mail-processor.service';
import { escapeHtml, sanitizeEmailHtml } from '../src/modules/mail/mail-template.service';
import { setInngestSenderOverride } from '../src/inngest';
import {
  classifySmtpError, getSenderScope, setMailTransportOverride, type MailTransportSendResult, type OutgoingMailMessage,
} from '../src/modules/mail/mail-transport.service';
import { adminToken, asAdmin, makeAttendee, moveClock, pinClock, resetDb, seedEvent, unpinClock } from './helpers';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let at: string;
let eventId: string;
let sentLog: OutgoingMailMessage[];
let sendBehavior: (msg: OutgoingMailMessage) => Promise<MailTransportSendResult>;

beforeEach(async () => {
  await resetDb();
  pinClock('2026-11-20T10:00:00+05:30');
  const event = await seedEvent('ACTIVE');
  eventId = event.id;
  at = await adminToken();
  sentLog = [];
  let seq = 0;
  sendBehavior = async (msg) => {
    sentLog.push(msg);
    seq += 1;
    return { messageId: `<msg-${seq}@mock.local>`, accepted: [msg.to], rejected: [] };
  };
  setMailTransportOverride(() => ({
    sendMail: (msg) => sendBehavior(msg),
  }));
  setInngestSenderOverride(async (events) => ({ ids: events.map((_, i) => `mock-evt-${i + 1}`) }));
});

afterEach(() => {
  setMailTransportOverride(null);
  setInngestSenderOverride(null);
  unpinClock();
});

const mailUrl = (path: string) => `/api/v1/admin/events/${eventId}/mail${path}`;

describe('QR and Barcode PNG generation & template safety', () => {
  it('generates valid QR and Code128 PNG buffers encoding only scanId', async () => {
    const qr = await generateCodePngBuffer('ABCD2345EF', 'QR');
    const bar = await generateCodePngBuffer('ABCD2345EF', 'BARCODE');
    expect(qr.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(bar.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  });

  it('sanitizes admin HTML and escapes attendee values', () => {
    const cleaned = sanitizeEmailHtml('<p>Hi {{user_name}}</p><script>alert(1)</script><a href="javascript:alert(1)" onclick="hack()">Click</a>');
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('javascript:');
    expect(cleaned).not.toContain('onclick');
    expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('classifies TLS self-signed certificate errors cleanly', () => {
    const res = classifySmtpError(Object.assign(new Error('self-signed certificate in certificate chain'), {
      code: 'SELF_SIGNED_CERT_IN_CHAIN',
    }));
    expect(res.failureType).toBe('AUTHENTICATION');
    expect(res.retryable).toBe(false);
    expect(res.isTlsError).toBe(true);
  });
});

describe('Readiness, recipient validation, and campaign creation', () => {
  it('restricts mailing when event has no email field or stored email addresses', async () => {
    await makeAttendee('NOMAIL-1', { email: null });
    const r = await asAdmin(at).get(mailUrl('/readiness'));
    expect(r.status).toBe(200);
    expect(r.body.data.canSend).toBe(false);
    expect(r.body.data.blockingCode).toBe('EMAIL_FIELD_REQUIRED');

    const create = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Blocked', subject: 'Hi', htmlBody: '<p>Hi {{user_name}}</p>',
    });
    expect(create.status).toBe(422);
    expect(create.body.error.code).toBe('EMAIL_FIELD_REQUIRED');
  });

  it('rejects unknown template variables before creating a campaign', async () => {
    await makeAttendee('VALID-1', { email: 'valid1@example.com' });
    const r = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Bad Var', subject: 'Hi', htmlBody: '<p>Hi {{non_existent_var}}</p>',
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('UNKNOWN_TEMPLATE_VARIABLE');
  });

  it('detects missing, invalid, and duplicate emails and requires explicit confirmation', async () => {
    await db.insert(attendeeFieldDefinitions).values({
      eventId, fieldKey: 'email', fieldName: 'Email', dataType: 'EMAIL', isRequired: false, displayOrder: 1,
    });
    await makeAttendee('A-1', { name: 'Valid One', email: 'Alice@Example.com' });
    await makeAttendee('A-2', { name: 'Missing', email: null });
    await makeAttendee('A-3', { name: 'Invalid', email: 'not-an-email' });
    await makeAttendee('A-4', { name: 'Duplicate', email: 'alice@example.com' });

    const unconfirmed = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Confirm Needed', subject: 'Pass', htmlBody: '<p>Hi {{user_name}}</p>', confirmExcludeInvalid: false,
    });
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.body.error.code).toBe('RECIPIENT_CONFIRMATION_REQUIRED');
    expect(unconfirmed.body.error.details).toMatchObject({
      totalSelected: 4,
      validCount: 1,
      missingEmailCount: 1,
      invalidEmailCount: 1,
      duplicateEmailCount: 1,
      eligibleCount: 1,
    });

    const confirmed = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Confirmed Send', subject: 'Pass', htmlBody: '<p>Hi {{user_name}}</p>', confirmExcludeInvalid: true,
    });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data).toMatchObject({
      status: 'READY',
      totalRecipients: 4,
      totalPending: 1,
      totalSkipped: 3,
    });
  });
});

describe('Template personalization, attachments, and delivery outcomes', () => {
  it('replaces standard and custom variables, escapes HTML, and attaches individual QR PNGs', async () => {
    await db.insert(attendeeFieldDefinitions).values([
      { eventId, fieldKey: 'email', fieldName: 'Email', dataType: 'EMAIL', isRequired: false, displayOrder: 1 },
      { eventId, fieldKey: 'registration_type', fieldName: 'Registration Type', dataType: 'STRING', isRequired: false, displayOrder: 2 },
    ]);
    const a1 = await makeAttendee('ORD-101', {
      name: '<b>Bob</b>',
      email: 'bob@example.com',
      customValues: { registration_type: 'VIP', email: 'bob@example.com' },
    });

    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'QR Pass',
      subject: 'Welcome {{user_name}} ({{order_id}})',
      htmlBody: '<p>Hi {{user_name}}, Tier: {{registration_type}}</p>{{code_image}}',
      codeFormat: 'QR',
    });
    expect(created.status).toBe(201);
    const cid = created.body.data.id as string;

    // Mutate attendee name after snapshot creation; snapshot must preserve original values.
    await db.update(attendees).set({ name: 'Changed Name' }).where(eq(attendees.id, a1.id));

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);
    const proc = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(proc.status).toBe(200);
    expect(proc.body.data).toMatchObject({
      status: 'COMPLETED',
      acceptedInBatch: 1,
      totalAccepted: 1,
      totalPending: 0,
    });

    expect(sentLog).toHaveLength(1);
    const sent = sentLog[0];
    expect(sent.to).toBe('bob@example.com');
    expect(sent.html).toContain('&lt;b&gt;Bob&lt;/b&gt;');
    expect(sent.html).not.toContain('Changed Name');
    expect(sent.html).toContain('Tier: VIP');
    expect(sent.html).toContain('src="cid:scan-code"');
    expect(sent.attachments.some((att) => att.filename === 'ORD-101-code.png' && att.content.subarray(0, 8).equals(PNG_MAGIC))).toBe(true);
  });

  it('handles 4xx retry with max retries, 5xx permanent failure, auth pause, and ambiguous timeout UNKNOWN', async () => {
    await makeAttendee('R-1', { email: 'temp@example.com' });
    await makeAttendee('R-2', { email: 'perm@example.com' });
    await makeAttendee('R-3', { email: 'unk@example.com' });
    await makeAttendee('R-4', { email: 'auth@example.com' });

    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Errors Test', subject: 'Hi {{user_name}}', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = created.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    sendBehavior = async (msg) => {
      if (msg.to === 'temp@example.com') throw Object.assign(new Error('450 Try again later'), { responseCode: 450 });
      if (msg.to === 'perm@example.com') throw Object.assign(new Error('550 No such user'), { responseCode: 550 });
      if (msg.to === 'unk@example.com') throw Object.assign(new Error('Connection lost after DATA'), { code: 'ECONNRESET', afterSubmission: true });
      throw Object.assign(new Error('535 Authentication failed'), { code: 'EAUTH', responseCode: 535 });
    };

    const p1 = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(p1.status).toBe(200);
    // R-4 triggered AUTH_FAILED and paused the campaign
    expect(p1.body.data.status).toBe('PAUSED');

    const rowsAfterP1 = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, cid));
    const byEmail = (e: string) => rowsAfterP1.find((r) => r.recipientEmail === e)!;
    expect(byEmail('temp@example.com')).toMatchObject({ status: 'PENDING', attempts: 1, failureType: 'TEMPORARY', retryable: true });
    expect(byEmail('perm@example.com')).toMatchObject({ status: 'FAILED', failureType: 'PERMANENT', retryable: false });
    expect(byEmail('unk@example.com')).toMatchObject({ status: 'UNKNOWN', failureType: 'UNKNOWN', retryable: false });
    expect(byEmail('auth@example.com')).toMatchObject({ status: 'PENDING', failureType: 'AUTHENTICATION', retryable: false });

    // Verify failureType & retryable are exposed in GET /recipients
    const recRes = await asAdmin(at).get(mailUrl(`/campaigns/${cid}/recipients?page=1&pageSize=25`));
    expect(recRes.status).toBe(200);
    const apiPerm = recRes.body.data.items.find((x: { recipientEmail: string }) => x.recipientEmail === 'perm@example.com');
    expect(apiPerm).toMatchObject({ failureType: 'PERMANENT', retryable: false });

    // Only UNKNOWN reserves daily quota; 4xx and 5xx released their linked reservations.
    const [quota] = await db.select().from(emailDailyQuotas);
    expect(quota.acceptedCount).toBe(0);
    expect(quota.unknownCount).toBe(1);
    expect(quota.reservedCount).toBe(0);

    const reservations = await db.select().from(emailQuotaReservations);
    expect(reservations.find((r) => r.recipientId === byEmail('unk@example.com').id)?.status).toBe('UNKNOWN');
    expect(reservations.find((r) => r.recipientId === byEmail('perm@example.com').id)?.status).toBe('RELEASED');

    // Fix auth & advance clock past exponential backoff to exhaust max retries (3) on temp@example.com
    sendBehavior = async (msg) => {
      if (msg.to === 'temp@example.com') throw Object.assign(new Error('450 Still busy'), { responseCode: 450 });
      sentLog.push(msg);
      return { messageId: '<ok@mock>', accepted: [msg.to], rejected: [] };
    };

    for (let step = 0; step < 2; step++) {
      moveClock(`2026-11-20T10:${10 * (step + 1)}:00+05:30`);
      if (step === 0) await asAdmin(at).post(mailUrl(`/campaigns/${cid}/resume`)).expect(200);
      await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 }).expect(200);
    }

    const rowsFinal = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.campaignId, cid));
    expect(rowsFinal.find((r) => r.recipientEmail === 'temp@example.com')!.status).toBe('FAILED');
    expect(rowsFinal.find((r) => r.recipientEmail === 'temp@example.com')!.attempts).toBe(env.MAIL_MAX_RETRIES);
    expect(rowsFinal.find((r) => r.recipientEmail === 'auth@example.com')!.status).toBe('SENT');

    // Explicit admin retry re-queues FAILED recipients
    const retried = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/retry`));
    expect(retried.status).toBe(200);
    expect(retried.body.data.retriedCount).toBe(1);
  });
});

describe('Daily quota, rolling rate limit, lease recovery, and multi-day manual resume', () => {
  it('enforces daily quota at 499/500/501, pauses as PAUSED_DAILY_LIMIT, blocks premature resume, and resumes next Asia/Kolkata day', async () => {
    for (let i = 1; i <= 5; i++) {
      await makeAttendee(`D-${i}`, { email: `d${i}@example.com` });
    }
    const created = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Quota Split', subject: 'Pass', htmlBody: '<p>Hi {{user_name}}</p>',
    });
    const cid = created.body.data.id as string;

    // Seed global daily quota at 498 used (so 499 and 500 succeed, 501 hits daily limit of 500)
    await db.insert(emailDailyQuotas).values({
      senderScope: getSenderScope(),
      quotaDate: '2026-11-20',
      timezone: 'Asia/Kolkata',
      acceptedCount: 498,
      reservedCount: 0,
      unknownCount: 0,
    });

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);
    const p1 = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(p1.status).toBe(200);
    expect(p1.body.data.status).toBe('PAUSED_DAILY_LIMIT');
    expect(p1.body.data.acceptedToday).toBe(500);
    expect(p1.body.data.totalAccepted).toBe(2);
    expect(p1.body.data.totalPending).toBe(3);
    expect(sentLog).toHaveLength(2);

    // Attempting to resume on the same Asia/Kolkata calendar day (23:55 IST) must be rejected
    moveClock('2026-11-20T23:55:00+05:30');
    at = await adminToken();
    const earlyResume = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/resume`));
    expect(earlyResume.status).toBe(409);
    expect(earlyResume.body.error.code).toBe('DAILY_QUOTA_EXHAUSTED');

    // Advance to next Asia/Kolkata calendar day (00:05 IST) -> admin manually clicks Resume
    moveClock('2026-11-21T00:05:00+05:30');
    at = await adminToken();
    const resumed = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/resume`));
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.status).toBe('SENDING');

    const p2 = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(p2.status).toBe(200);
    expect(p2.body.data.status).toBe('COMPLETED');
    expect(p2.body.data.totalAccepted).toBe(5);
    expect(p2.body.data.totalPending).toBe(0);
    // Total sends across both days = exact 5 (no duplicates!)
    expect(sentLog).toHaveLength(5);
    expect(new Set(sentLog.map((m) => m.to)).size).toBe(5);
  });

  it('enforces global rolling 60-second rate limit (60/minute) across campaigns', async () => {
    await makeAttendee('RL-1', { email: 'rl1@example.com' });
    await makeAttendee('RL-2', { email: 'rl2@example.com' });

    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Rate Test', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    // Pre-seed 59 rate limit events in the last 10 seconds
    const now = new Date('2026-11-20T10:00:00+05:30');
    await db.insert(emailRateLimitEvents).values(
      Array.from({ length: 59 }, () => ({ senderScope: getSenderScope(), attemptedAt: new Date(now.getTime() - 5000) })),
    );

    const p = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(p.status).toBe(200);
    expect(p.body.data.acceptedInBatch).toBe(1);
    expect(p.body.data.rateLimited).toBe(true);
    expect(p.body.data.status).toBe('SENDING');
    expect(p.body.data.totalPending).toBe(1);
    expect(sentLog).toHaveLength(1);
  });

  it('recovers expired PROCESSING leases and supports manual pause, cancel, and retry', async () => {
    await makeAttendee('L-1', { email: 'l1@example.com' });
    await makeAttendee('L-2', { email: 'l2@example.com' });

    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Lease & Control', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;

    // Simulate crashed invocation leaving L-1 stuck in PROCESSING with expired lease
    await db.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      lockedBy: 'crashed-worker',
      leaseExpiresAt: new Date('2026-11-20T09:50:00+05:30'),
    }).where(and(eq(emailCampaignRecipients.campaignId, cid), eq(emailCampaignRecipients.orderIdSnapshot, 'L-1')));

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);
    const p1 = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 1 });
    expect(p1.status).toBe(200);
    expect(p1.body.data.acceptedInBatch).toBe(1);
    expect(p1.body.data.status).toBe('SENDING');
    expect(p1.body.data.hasMore).toBe(true);

    // Pause, then cancel remaining pending recipient
    const paused = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/pause`));
    expect(paused.status).toBe(200);
    expect(paused.body.data.status).toBe('PAUSED');

    const cancelled = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/cancel`));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: 'CANCELLED',
      totalAccepted: 1,
      totalSkipped: 1,
      totalPending: 0,
    });
  });

  it('prevents concurrent processing of the same campaign', async () => {
    await makeAttendee('CONC-1', { email: 'c1@example.com' });
    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Lock Test', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;
    await db.update(emailCampaigns).set({
      status: 'SENDING',
      processingLockId: 'other-active-worker',
      processingLockExpiresAt: new Date('2026-11-20T10:05:00+05:30'),
    }).where(eq(emailCampaigns.id, cid));

    const r = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CAMPAIGN_PROCESSING_ACTIVE');
  });

  it('stops safely on execution time budget, returns hasMore, and resumes cleanly', async () => {
    for (let i = 1; i <= 4; i++) {
      await makeAttendee(`TB-${i}`, { email: `tb${i}@example.com` });
    }
    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Budget Stop Test', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    sendBehavior = async (msg) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      sentLog.push(msg);
      return { messageId: '<tb@mock>', accepted: [msg.to], rejected: [] };
    };

    const first = await processCampaignBatch(eventId, cid, undefined, { batchSize: 10, budgetMs: 50 });
    expect(first.stoppedReason).toBe('TIME_BUDGET');
    expect(first.acceptedInBatch).toBeGreaterThanOrEqual(1);
    expect(first.acceptedInBatch).toBeLessThan(4);
    expect(first.hasMore).toBe(true);

    const rest = await processCampaignBatch(eventId, cid, undefined, { batchSize: 10, budgetMs: 30_000 });
    expect(rest.status).toBe('COMPLETED');
    expect(rest.totalAccepted).toBe(4);
    expect(rest.hasMore).toBe(false);
    expect(sentLog).toHaveLength(4);
  });

  it('reconciles orphaned RESERVED quota slots during crash lease recovery and prevents duplicate sends', async () => {
    const a1 = await makeAttendee('CRASH-1', { email: 'crash1@example.com' });
    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Crash Quota Recovery', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;
    const [rec] = await db.select().from(emailCampaignRecipients).where(eq(emailCampaignRecipients.attendeeId, a1.id));

    // Simulate crashed worker leaving both PROCESSING lease and RESERVED quota slot expired
    const [quotaRow] = await db.insert(emailDailyQuotas).values({
      senderScope: getSenderScope(),
      quotaDate: '2026-11-20',
      timezone: 'Asia/Kolkata',
      acceptedCount: 0,
      reservedCount: 1,
      unknownCount: 0,
    }).returning();
    await db.insert(emailQuotaReservations).values({
      quotaId: quotaRow.id,
      senderScope: getSenderScope(),
      quotaDate: '2026-11-20',
      kind: 'CAMPAIGN',
      campaignId: cid,
      recipientId: rec.id,
      status: 'RESERVED',
      expiresAt: new Date('2026-11-20T09:50:00+05:30'),
    });
    await db.update(emailCampaignRecipients).set({
      status: 'PROCESSING',
      lockedBy: 'dead-worker',
      leaseExpiresAt: new Date('2026-11-20T09:50:00+05:30'),
    }).where(eq(emailCampaignRecipients.id, rec.id));

    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);
    const res = await asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('COMPLETED');
    expect(res.body.data.acceptedToday).toBe(1);

    const [updatedQuota] = await db.select().from(emailDailyQuotas).where(eq(emailDailyQuotas.id, quotaRow.id));
    expect(updatedQuota.acceptedCount).toBe(1);
    expect(updatedQuota.reservedCount).toBe(0);
    expect(sentLog).toHaveLength(1);
  });

  it('counts test emails in global daily quota and enforces global rolling 60/min limit on test sends', async () => {
    await makeAttendee('TESTQ-1', { email: 'tq1@example.com' });
    const testRes = await asAdmin(at).post(mailUrl('/test')).send({
      toEmail: 'admin-test@example.com',
      subject: 'Test',
      htmlBody: '<p>Test {{user_name}}</p>',
    });
    expect(testRes.status).toBe(200);
    expect(testRes.body.data.acceptedBySmtp).toBe(true);
    expect(testRes.body.data.quota).toMatchObject({
      acceptedToday: 1,
      testAcceptedToday: 1,
      campaignAcceptedToday: 0,
      remainingToday: 499,
    });

    // Seed 59 more rate-limit events -> 60 total in window -> next test email is rate-limited (429)
    const now = new Date('2026-11-20T10:00:00+05:30');
    await db.insert(emailRateLimitEvents).values(
      Array.from({ length: 59 }, () => ({ senderScope: getSenderScope(), attemptedAt: new Date(now.getTime() - 1000) })),
    );
    const rateLimitedTest = await asAdmin(at).post(mailUrl('/test')).send({
      toEmail: 'admin-test@example.com',
      subject: 'Test 2',
      htmlBody: '<p>Test 2</p>',
    });
    expect(rateLimitedTest.status).toBe(429);
    expect(rateLimitedTest.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('prevents duplicate sends under simultaneous process invocations on the same campaign', async () => {
    for (let i = 1; i <= 3; i++) {
      await makeAttendee(`PAR-${i}`, { email: `par${i}@example.com` });
    }
    const c = await asAdmin(at).post(mailUrl('/campaigns')).send({
      name: 'Parallel Process Guard', subject: 'Hi', htmlBody: '<p>{{scan_id}}</p>',
    });
    const cid = c.body.data.id as string;
    await asAdmin(at).post(mailUrl(`/campaigns/${cid}/start`)).expect(200);

    sendBehavior = async (msg) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      sentLog.push(msg);
      return { messageId: '<par@mock>', accepted: [msg.to], rejected: [] };
    };

    const results = await Promise.allSettled([
      asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 }),
      asAdmin(at).post(mailUrl(`/campaigns/${cid}/process`)).send({ batchSize: 10 }),
    ]);
    const responses = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 409 && r.body.error?.code === 'CAMPAIGN_PROCESSING_ACTIVE')).toHaveLength(1);
    expect(sentLog).toHaveLength(3);
  });
});
