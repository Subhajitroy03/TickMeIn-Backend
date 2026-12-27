import { Pool } from 'pg';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendees, checkinAttempts, counterSessions, counters, entries, events } from '../src/db/schema';
import {
  AFTER_EVENT, BEFORE_EVENT, activeDay1Fixture, adminToken, api, asAdmin, loginToken, makeAttendee,
  makeCounter, moveClock, scan, setEvent, unpinClock,
} from './helpers';

let token: string;
let fixture: Awaited<ReturnType<typeof activeDay1Fixture>>;
beforeEach(async () => { fixture = await activeDay1Fixture(); token = fixture.token; });
afterEach(() => unpinClock());

const entryCount = async () => (await db.select().from(entries)).length;
const setEventStatusDb = (s: 'ACTIVE' | 'INACTIVE') => db.update(events).set({ status: s });

describe('check-in rules', () => {
  it('accepts a valid Scan ID with an active event and returns attendee + entry data', async () => {
    const r = await scan(token, 'EVENT-00001');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ success: true, message: 'Check-in successful' });
    expect(r.body.data.attendee).toMatchObject({ orderId: 'EVENT-00001', company: 'Acme', contactNo: '9876543210', registrationType: 'VIP' });
    expect(r.body.data.attendee.scanId).toBe(fixture.attendee.scanId);
    expect(r.body.data.entry).toMatchObject({ counterId: 'COUNTER_01', operator: 'Operator 1', scannedAt: '2026-11-20T10:30:00+05:30' });
    expect(r.body.data.entry).not.toHaveProperty('deviceId');
    expect(r.body.data.entry.eventId).toBeTruthy();
    expect(JSON.stringify(r.body)).not.toMatch(/PRESENT|ABSENT|attendance/i);
    expect(await entryCount()).toBe(1);
  });

  it('rejects an invalid Scan ID with INVALID_CODE and creates no entry', async () => {
    const r = await scan(token, 'NOPE-123');
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ success: false, message: 'Invalid barcode', error: { code: 'INVALID_CODE' } });
    expect(await entryCount()).toBe(0);
  });

  it('rejects a valid Scan ID while the event is inactive', async () => {
    await setEventStatusDb('INACTIVE');
    const r = await scan(token, 'EVENT-00001');
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ success: false, message: 'Event is currently inactive', error: { code: 'EVENT_INACTIVE' } });
    expect(await entryCount()).toBe(0);
  });

  it('inactive event blocks attendee lookup: even a valid code is audited without an attendee id', async () => {
    await setEventStatusDb('INACTIVE');
    await scan(token, 'EVENT-00001');
    const [a] = await db.select().from(checkinAttempts);
    expect(a.status).toBe('EVENT_INACTIVE');
    expect(a.attendeeId).toBeNull();
    expect(a.submittedScanId).toBe(fixture.attendee.scanId);
    expect(a.eventStatusAtAttempt).toBe('INACTIVE');
    // and an invalid code is also EVENT_INACTIVE (never INVALID_CODE) because lookup never happens
    const r = await scan(token, 'DOES-NOT-EXIST');
    expect(r.body.error.code).toBe('EVENT_INACTIVE');
  });

  it('rejects manual check-ins and attendee order ID lookup while the event is inactive', async () => {
    await setEventStatusDb('INACTIVE');

    const manual = await api().post('/api/v1/checkins/manual')
      .set('Authorization', `Bearer ${token}`)
      .send({ eventId: fixture.attendee.eventId, scanId: fixture.attendee.scanId, idempotencyKey: 'manual-inactive-001' });
    expect(manual.status).toBe(403);
    expect(manual.body).toEqual({ success: false, message: 'Event is currently inactive', error: { code: 'EVENT_INACTIVE' } });
    const [attempt] = await db.select().from(checkinAttempts);
    expect(attempt.status).toBe('EVENT_INACTIVE');
    expect(attempt.attendeeId).toBeNull();
    expect(attempt.submittedOrderId).toBeNull();
    expect(attempt.eventId).toBe(fixture.attendee.eventId);
    expect(attempt.eventStatusAtAttempt).toBe('INACTIVE');
    expect(await entryCount()).toBe(0);

    const lookup = await api().get('/api/v1/checkins/attendees')
      .set('Authorization', `Bearer ${token}`);
    expect(lookup.status).toBe(403);
    expect(lookup.headers['cache-control']).toBe('no-store');
    expect(lookup.body).toEqual({ success: false, message: 'Event is currently inactive', error: { code: 'EVENT_INACTIVE' } });
  });

  it('rejects scans, manual check-ins, and order ID lookup for an inactive event even when another event is active', async () => {
    const [otherEvent] = await db.insert(events).values({
      eventName: 'Active Other Event', eventDate: '2026-11-21', timezone: 'UTC', status: 'INACTIVE',
    }).returning();
    await makeCounter(2, { eventId: otherEvent.id });
    const otherAttendee = await makeAttendee('OTHER-ACTIVE-1', { eventId: otherEvent.id });
    const at = await adminToken();
    await asAdmin(at).patch(`/api/v1/admin/events/${otherEvent.id}/status`).send({ status: 'ACTIVE' }).expect(200);
    const otherToken = await loginToken(2);

    const normalScan = await scan(token, fixture.attendee.scanId);
    expect(normalScan.status).toBe(403);
    expect(normalScan.body).toEqual({ success: false, message: 'Event is currently inactive', error: { code: 'EVENT_INACTIVE' } });

    const manualScan = await api().post('/api/v1/checkins/manual')
      .set('Authorization', `Bearer ${token}`)
      .send({ eventId: fixture.attendee.eventId, scanId: fixture.attendee.scanId, idempotencyKey: 'manual-other-active-1' });
    expect(manualScan.status).toBe(403);
    expect(manualScan.body.error.code).toBe('EVENT_INACTIVE');

    const lookup = await api().get('/api/v1/checkins/attendees')
      .set('Authorization', `Bearer ${token}`);
    expect(lookup.status).toBe(403);
    expect(lookup.body.error.code).toBe('EVENT_INACTIVE');

    const attempts = await db.select().from(checkinAttempts);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.eventId === fixture.attendee.eventId && a.eventStatusAtAttempt === 'INACTIVE' && a.attendeeId === null && a.status === 'EVENT_INACTIVE')).toBe(true);
    expect(await entryCount()).toBe(0);

    // The active event's own counter remains unaffected.
    const activeLookup = await api().get('/api/v1/checkins/attendees')
      .set('Authorization', `Bearer ${otherToken}`);
    expect(activeLookup.status).toBe(200);
    expect(activeLookup.body.data).toHaveLength(1);
    const activeScan = await api().post('/api/v1/checkins')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ scanId: otherAttendee.scanId, idempotencyKey: 'active-event-scan-1' });
    expect(activeScan.status).toBe(201);
  });

  it('accepts scans before and after the informational event date while the event is active', async () => {
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${token}`).expect(200);
    for (const when of [BEFORE_EVENT, AFTER_EVENT]) {
      moveClock(when);
      const t = await loginToken(1);
      const r = await scan(t, 'EVENT-00001');
      expect(r.status).toBe(201);
    }
    expect(await entryCount()).toBe(2);
  });

  it('rejects an administratively disabled counter that still holds a session row', async () => {
    await db.update(counters).set({ isEnabled: false });
    const r = await scan(token, 'EVENT-00001');
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('COUNTER_DISABLED');
    const attempt = (await db.select().from(checkinAttempts)).find((a) => a.status === 'COUNTER_DISABLED');
    expect(attempt?.counterIdentifierSnapshot).toBe('COUNTER_01');
  });

  it('rejects requests without a valid token (UNAUTHORIZED)', async () => {
    const r = await api().post('/api/v1/checkins').send({ scanId: fixture.attendee.scanId, idempotencyKey: 'abcdefgh1' });
    expect(r.status).toBe(401);
    expect(await entryCount()).toBe(0);
  });

  it('validates the request body', async () => {
    const r = await api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`).send({ scanId: '', idempotencyKey: 'x' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('manual fallback uses the shared check-in workflow and returns both identifiers', async () => {
    const r = await api().post('/api/v1/checkins/manual').set('Authorization', `Bearer ${token}`)
      .send({ eventId: fixture.attendee.eventId, scanId: fixture.attendee.scanId, idempotencyKey: 'manual-key-0001' });
    expect(r.status).toBe(201);
    expect(r.body.data.attendee).toMatchObject({ scanId: fixture.attendee.scanId, orderId: fixture.attendee.orderId });
    expect(await entryCount()).toBe(1);
  });

  it('rejects manual and normal scans for a different event, and rejects archived attendees', async () => {
    const [otherEvent] = await db.insert(events).values({
      eventName: 'Other event', eventDate: '2026-11-20', timezone: 'UTC', status: 'INACTIVE',
    }).returning();
    const otherAttendee = await makeAttendee('OTHER-EVENT-1', { eventId: otherEvent.id });
    const wrongManualEvent = await api().post('/api/v1/checkins/manual').set('Authorization', `Bearer ${token}`)
      .send({ eventId: otherEvent.id, scanId: fixture.attendee.scanId, idempotencyKey: 'wrong-event-001' });
    const normalCrossEvent = await api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`)
      .send({ scanId: otherAttendee.scanId, idempotencyKey: 'cross-event-0001' });
    expect(wrongManualEvent.status).toBe(404);
    expect(normalCrossEvent.status).toBe(404);

    await db.update(attendees).set({ archivedAt: new Date() }).where(eq(attendees.id, fixture.attendee.id));
    const archived = await scan(token, fixture.attendee.scanId);
    expect(archived.status).toBe(404);
    expect(await entryCount()).toBe(0);
  });
});

describe('repeat scans and idempotency', () => {
  it('same attendee twice at the same counter -> two entries', async () => {
    expect((await scan(token, 'EVENT-00001')).status).toBe(201);
    expect((await scan(token, 'EVENT-00001')).status).toBe(201);
    expect(await entryCount()).toBe(2);
  });

  it('same attendee at two different counters -> two entries', async () => {
    await makeCounter(2);
    const t2 = await loginToken(2);
    await scan(token, 'EVENT-00001');
    await scan(t2, 'EVENT-00001');
    const rows = await db.select().from(entries);
    expect(rows.map((e) => e.counterIdentifierSnapshot).sort()).toEqual(['COUNTER_01', 'COUNTER_02']);
  });

  it('same attendee can be checked in repeatedly on the same event', async () => {
    await scan(token, 'EVENT-00001');
    await scan(token, 'EVENT-00001');
    expect(await entryCount()).toBe(2);
  });

  it('many scans with different idempotency keys all create entries', async () => {
    for (let i = 0; i < 6; i++) expect((await scan(token, 'EVENT-00001', `key-multi-${i}-xyz`)).status).toBe(201);
    expect(await entryCount()).toBe(6);
  });

  it('a retry with the same idempotency key returns the original transaction, not a new entry', async () => {
    const first = await scan(token, 'EVENT-00001', 'retry-key-0001');
    const again = await scan(token, 'EVENT-00001', 'retry-key-0001');
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.data.entry.id).toBe(first.body.data.entry.id);
    expect(again.body.data.entry.scannedAt).toBe(first.body.data.entry.scannedAt);
    expect(again.body.data.replayed).toBe(true);
    expect(await entryCount()).toBe(1);
    expect((await db.select().from(checkinAttempts)).filter((a) => a.status === 'ACCEPTED')).toHaveLength(1); // no duplicate logical attempt
  });

  it('a retried rejection returns the original rejection and logs no second attempt', async () => {
    const a = await scan(token, 'NOPE-1', 'retry-key-rej1');
    const b = await scan(token, 'NOPE-1', 'retry-key-rej1');
    expect(b.status).toBe(a.status);
    expect(b.body.error.code).toBe('INVALID_CODE');
    expect(await db.select().from(checkinAttempts)).toHaveLength(1);
  });

  it('concurrent retries of one key produce exactly one entry and identical successful answers', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => scan(token, 'EVENT-00001', 'same-key-concurrent')));
    expect(rs.every((r) => r.body.success === true)).toBe(true);
    expect(new Set(rs.map((r) => r.body.data.entry.id)).size).toBe(1);
    expect(await entryCount()).toBe(1);
  });

  it('concurrent scans with distinct keys all succeed (no lost or merged entries)', async () => {
    const rs = await Promise.all(Array.from({ length: 25 }, (_, i) => scan(token, 'EVENT-00001', `distinct-key-${i}-abc`)));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(await entryCount()).toBe(25);
    expect((await db.select().from(checkinAttempts)).filter((a) => a.status === 'ACCEPTED')).toHaveLength(25);
  });
});

describe('event activation concurrency', () => {
  it('a scan that arrives while deactivation is uncommitted waits for it and is then rejected (never accepted after deactivation)', async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE events SET status = 'INACTIVE'`); // exclusive row lock, not yet committed
      let settled = false;
      const pending = scan(token, 'EVENT-00001').then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false); // blocked on the event row lock
      await client.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('EVENT_INACTIVE');
      expect(await entryCount()).toBe(0);
    } finally { client.release(); await pool.end(); }
  });

  it('attendee order ID lookup waits for uncommitted deactivation and is then rejected', async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE events SET status = 'INACTIVE'`);
      let settled = false;
      const pending = api().get('/api/v1/checkins/attendees')
        .set('Authorization', `Bearer ${token}`)
        .then((r) => { settled = true; return r; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      await client.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ success: false, message: 'Event is currently inactive', error: { code: 'EVENT_INACTIVE' } });
    } finally { client.release(); await pool.end(); }
  });

  it('deactivation waits for an in-flight accepted scan; every accepted attempt saw an ACTIVE event; nothing is accepted afterwards', async () => {
    const at = await adminToken();
    const burst = Promise.all(Array.from({ length: 30 }, (_, i) => scan(token, 'EVENT-00001', `burst-key-${i}-abcd`)));
    await new Promise((r) => setTimeout(r, 15));
    const off = await setEvent(at, 'INACTIVE');
    expect(off.status).toBe(200);
    const results = await burst;
    expect(results.every((r) => [201, 403].includes(r.status))).toBe(true);
    const acceptedBefore = (await db.select().from(entries)).length;
    // After the deactivation response, nothing more may be accepted.
    const after = await Promise.all(Array.from({ length: 10 }, (_, i) => scan(token, 'EVENT-00001', `after-key-${i}-abcd`)));
    expect(after.every((r) => r.body.error?.code === 'EVENT_INACTIVE')).toBe(true);
    expect(await entryCount()).toBe(acceptedBefore);
    const accepted = (await db.select().from(checkinAttempts)).filter((a) => a.status === 'ACCEPTED');
    expect(accepted.every((a) => a.eventStatusAtAttempt === 'ACTIVE')).toBe(true);
    expect(accepted).toHaveLength(acceptedBefore);
  });

  it('activation through the admin API enables check-ins again', async () => {
    const at = await adminToken();
    await setEvent(at, 'INACTIVE');
    expect((await scan(token, 'EVENT-00001')).status).toBe(403);
    expect((await setEvent(at, 'ACTIVE')).body.message).toBe('Event activated');
    expect((await scan(token, 'EVENT-00001')).status).toBe(201);
  });

  it('returns every attendee order ID and name to authenticated counters', async () => {
    await makeAttendee('EVENT-00002', { name: 'Second Attendee' });

    const r = await api().get('/api/v1/checkins/attendees')
      .set('Authorization', `Bearer ${token}`);

    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toMatchObject({
      success: true,
      message: 'Attendee lookup list retrieved',
    });
    expect(r.body.data).toEqual([
      { orderId: 'EVENT-00001', scanId: fixture.attendee.scanId, name: 'Attendee EVENT-00001' },
      { orderId: 'EVENT-00002', scanId: (await db.select().from(attendees)).find((a) => a.orderId === 'EVENT-00002')?.scanId, name: 'Second Attendee' },
    ]);
  });

  it('requires counter authentication to list attendee order IDs', async () => {
    const r = await api().get('/api/v1/checkins/attendees');
    expect(r.status).toBe(401);
  });

  it('check-in history lists only the counter\'s own entries', async () => {
    await makeCounter(2);
    const t2 = await loginToken(2);
    await scan(token, 'EVENT-00001');
    await scan(t2, 'EVENT-00001');
    const r = await asAdmin(token).get('/api/v1/checkins/history');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data.items).toHaveLength(1);
    expect(r.body.data.items[0].counterId).toBe('COUNTER_01');
  });

  it('check-in history shows the result of accepted and rejected scans', async () => {
    await scan(token, 'EVENT-00001');
    await scan(token, 'INVALID-ORDER');

    const r = await asAdmin(token).get('/api/v1/checkins/history?pageSize=50&sortOrder=asc');

    expect(r.status).toBe(200);
    expect(r.body.data.items).toHaveLength(2);
    expect(r.body.data.items).toMatchObject([
      { accepted: true, result: 'ACCEPTED', status: 'ACCEPTED', orderId: 'EVENT-00001', rejectionReason: null },
      { accepted: false, result: 'REJECTED', status: 'INVALID_CODE', orderId: null, submittedScanId: 'INVALID-ORDER', rejectionReason: 'Invalid barcode' },
    ]);
  });

  it('returns the last accepted entry without including rejected scans', async () => {
    await scan(token, 'EVENT-00001');
    await scan(token, 'INVALID-ORDER');

    const r = await asAdmin(token).get('/api/v1/checkins/last-accepted');

    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toMatchObject({
      success: true,
      message: 'Last accepted entry retrieved',
      data: {
        attendee: { orderId: 'EVENT-00001', name: 'Attendee EVENT-00001' },
        entry: { orderId: 'EVENT-00001', counterId: 'COUNTER_01' },
      },
    });
  });

  it('returns null when the counter has no accepted entries', async () => {
    const r = await asAdmin(token).get('/api/v1/checkins/last-accepted');

    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ attendee: null, entry: null });
  });

  it('blocks replay for disabled, logged-out, or expired counters and updates stale lastActivityAt without deadlock', async () => {
    const first = await scan(token, 'EVENT-00001', 'auth-replay-key-1');
    expect(first.status).toBe(201);

    // Advance clock >30s so lastActivityAt is stale; concurrent scans must still succeed cleanly without deadlock.
    moveClock('2026-11-20T10:31:00+05:30');
    const [s1, s2] = await Promise.all([
      scan(token, 'EVENT-00001', 'stale-touch-key-1'),
      scan(token, 'EVENT-00001', 'stale-touch-key-2'),
    ]);
    expect([s1.status, s2.status]).toEqual([201, 201]);
    const [sessAfterTouch] = await db.select().from(counterSessions);
    expect(sessAfterTouch.lastActivityAt.toISOString()).toBe('2026-11-20T05:01:00.000Z');

    // Replay still succeeds while counter/session remain valid (even if event is later deactivated).
    await setEventStatusDb('INACTIVE');
    const validReplay = await scan(token, 'EVENT-00001', 'auth-replay-key-1');
    expect(validReplay.status).toBe(200);
    expect(validReplay.body.data.replayed).toBe(true);
    expect(validReplay.body.data.entry.id).toBe(first.body.data.entry.id);

    // Disabled counter cannot replay a previously accepted key.
    await db.update(counters).set({ isEnabled: false });
    const disabledReplay = await scan(token, 'EVENT-00001', 'auth-replay-key-1');
    expect(disabledReplay.status).toBe(403);
    expect(disabledReplay.body.error.code).toBe('COUNTER_DISABLED');

    // Logged-out counter cannot replay a previously accepted key.
    await db.update(counters).set({ isEnabled: true });
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${token}`).expect(200);
    const loggedOutReplay = await scan(token, 'EVENT-00001', 'auth-replay-key-1');
    expect(loggedOutReplay.status).toBe(401);
    expect(loggedOutReplay.body.error.code).toBe('COUNTER_INACTIVE');

    // Expired session cannot replay a previously accepted key either.
    const t2 = await loginToken(1);
    await db.update(events).set({ status: 'ACTIVE' });
    const seedForExpiry = await scan(t2, 'EVENT-00001', 'expired-replay-key-1');
    expect(seedForExpiry.status).toBe(201);
    moveClock('2026-11-21T02:00:00+05:30'); // > 14h session TTL
    const expiredReplay = await scan(t2, 'EVENT-00001', 'expired-replay-key-1');
    expect(expiredReplay.status).toBe(401);
    expect(expiredReplay.body.error.code).toBe('COUNTER_INACTIVE');
  });

  it('simultaneous scan of the same attendee by two counters preserves repeat-scan rule with matching audit rows', async () => {
    await makeCounter(2);
    const t2 = await loginToken(2);
    const [r1, r2] = await Promise.all([
      scan(token, 'EVENT-00001', 'two-counter-key-1'),
      scan(t2, 'EVENT-00001', 'two-counter-key-2'),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r1.body.data.entry.id).not.toBe(r2.body.data.entry.id);
    const entryRows = await db.select().from(entries);
    const attemptRows = (await db.select().from(checkinAttempts)).filter((a) => a.status === 'ACCEPTED');
    expect(entryRows).toHaveLength(2);
    expect(attemptRows).toHaveLength(2);
  });

  it('rolls back entry creation atomically if the audit insert fails in the writable CTE', async () => {
    const [sess] = await db.select().from(counterSessions);
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`
        WITH new_entry AS (
          INSERT INTO entries (
            attendee_id, counter_id, event_id, session_id,
            order_id_snapshot, attendee_name_snapshot,
            operator_name_snapshot, counter_identifier_snapshot,
            idempotency_key, scanned_at
          ) VALUES (
            ${fixture.attendee.id}, ${fixture.counter.id}, ${fixture.attendee.eventId}, ${sess.id},
            ${fixture.attendee.orderId}, ${fixture.attendee.name},
            ${fixture.counter.assignedOperator}, ${fixture.counter.counterId},
            'rollback-cte-key-1', now()
          )
          RETURNING id, scanned_at
        ),
        new_attempt AS (
          INSERT INTO checkin_attempts (
            status, submitted_order_id, submitted_scan_id, attendee_id,
            event_id, counter_id, session_id,
            operator_name_snapshot, counter_identifier_snapshot,
            event_status_at_attempt, rejection_reason,
            idempotency_key, entry_id, attempted_at
          )
          SELECT
            'ACCEPTED', ${fixture.attendee.orderId}, ${fixture.attendee.scanId}, ${fixture.attendee.id},
            '00000000-0000-4000-8000-000000000099'::uuid, ${fixture.counter.id}, ${sess.id},
            ${fixture.counter.assignedOperator}, ${fixture.counter.counterId},
            'ACTIVE', NULL,
            'rollback-cte-key-1', new_entry.id, new_entry.scanned_at
          FROM new_entry
          RETURNING id
        )
        SELECT id FROM new_entry
      `);
    })).rejects.toThrow();
    expect(await entryCount()).toBe(0);
    expect(await db.select().from(checkinAttempts)).toHaveLength(0);
  });
});
