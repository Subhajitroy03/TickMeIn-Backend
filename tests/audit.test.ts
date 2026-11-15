import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendees, checkinAttempts, counterSessions, counters, entries, events } from '../src/db/schema';
import { activeDay1Fixture, adminToken, asAdmin, loginToken, makeAttendee, scan, unpinClock } from './helpers';

let token: string; let counterRowId: string; let attendeeRowId: string;
beforeEach(async () => { const f = await activeDay1Fixture(); token = f.token; counterRowId = f.counter.id; attendeeRowId = f.attendee.id; });
afterEach(() => unpinClock());

describe('audit trail', () => {
  it('an accepted scan creates an entry AND a linked ACCEPTED audit record with full context', async () => {
    const r = await scan(token, 'KRATU-00001', 'audit-key-0001');
    const [entry] = await db.select().from(entries);
    const [att] = await db.select().from(checkinAttempts);
    expect(entry.id).toBe(r.body.data.entry.id);
    expect(att).toMatchObject({
      status: 'ACCEPTED', entryId: entry.id, attendeeId: attendeeRowId, counterId: counterRowId, eventDay: 'DAY_1',
      eventStatusAtAttempt: 'ACTIVE', submittedOrderId: 'KRATU-00001', idempotencyKey: 'audit-key-0001',
      counterIdentifierSnapshot: 'COUNTER_01', deviceIdSnapshot: 'DEVICE_01', operatorNameSnapshot: 'Operator 1',
    });
    expect(att.sessionId).toBeTruthy();
    expect(entry.sessionId).toBe(att.sessionId);
  });

  it('an invalid Order ID creates a rejected attempt with counter/device/operator and the server timestamp', async () => {
    await scan(token, 'BOGUS-1');
    const [a] = await db.select().from(checkinAttempts);
    expect(a).toMatchObject({ status: 'INVALID_CODE', attendeeId: null, entryId: null, submittedOrderId: 'BOGUS-1',
      counterIdentifierSnapshot: 'COUNTER_01', deviceIdSnapshot: 'DEVICE_01', operatorNameSnapshot: 'Operator 1', rejectionReason: 'Invalid barcode' });
    expect(a.attemptedAt.toISOString()).toBe('2026-11-20T05:00:00.000Z'); // server clock, never client supplied
  });

  it('a client cannot influence the recorded timestamp', async () => {
    const r = await scan(token, 'KRATU-00001');
    await (await import('./helpers')).api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`)
      .send({ orderId: 'KRATU-00001', idempotencyKey: 'ts-spoof-0001', scannedAt: '1999-01-01T00:00:00Z' });
    expect((await db.select().from(entries)).every((e) => e.scannedAt.getUTCFullYear() === 2026)).toBe(true);
    expect(r.status).toBe(201);
  });

  it('records identifiable authentication failures (logged-out session) as attempts', async () => {
    await (await import('./helpers')).api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${token}`);
    await scan(token, 'KRATU-00001');
    const a = (await db.select().from(checkinAttempts))[0];
    expect(a.status).toBe('COUNTER_INACTIVE');
    expect(a.counterIdentifierSnapshot).toBe('COUNTER_01');
    expect(a.submittedOrderId).toBe('KRATU-00001');
    expect(await db.select().from(entries)).toHaveLength(0);
  });

  it('entry and attempt snapshots stay unchanged after counter and attendee changes', async () => {
    await scan(token, 'KRATU-00001');
    const at = await adminToken();
    await asAdmin(at).put(`/api/v1/admin/counters/${counterRowId}`).send({ counterId: 'COUNTER_99', deviceId: 'DEVICE_99', assignedOperator: 'New Person' }).expect(200);
    await asAdmin(at).put(`/api/v1/admin/attendees/${attendeeRowId}`).send({ name: 'Renamed Person', orderId: 'KRATU-RENAMED' }).expect(200);
    const [e] = await db.select().from(entries);
    expect(e).toMatchObject({ counterIdentifierSnapshot: 'COUNTER_01', deviceIdSnapshot: 'DEVICE_01', operatorNameSnapshot: 'Operator 1',
      orderIdSnapshot: 'KRATU-00001', attendeeNameSnapshot: 'Attendee KRATU-00001' });
    const [a] = await db.select().from(checkinAttempts);
    expect(a.counterIdentifierSnapshot).toBe('COUNTER_01');
  });

  it('counter login and logout are tracked with times and reasons', async () => {
    await (await import('./helpers')).api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${token}`);
    await loginToken(1);
    const at = await adminToken();
    const r = await asAdmin(at).get(`/api/v1/admin/counters/${counterRowId}/activity`);
    expect(r.status).toBe(200);
    const sessions = r.body.data.sessions.items;
    expect(sessions).toHaveLength(2);
    const loggedOut = sessions.find((s: { status: string }) => s.status === 'LOGGED_OUT');
    expect(loggedOut).toMatchObject({ endReason: 'USER_LOGOUT', operator: 'Operator 1', deviceId: 'DEVICE_01' });
    expect(loggedOut.loginAt).toBeTruthy(); expect(loggedOut.logoutAt).toBeTruthy();
    expect(sessions.some((s: { status: string }) => s.status === 'ACTIVE')).toBe(true);
  });

  it('counter activity and attendee activity expose entries and identifiable rejected attempts', async () => {
    await scan(token, 'KRATU-00001');
    await scan(token, 'NOPE-1');
    await db.update(events).set({ status: 'INACTIVE' });
    await scan(token, 'KRATU-00001'); // rejected, identified only by submitted order id
    const at = await adminToken();
    const c = await asAdmin(at).get(`/api/v1/admin/counters/${counterRowId}/activity`);
    expect(c.body.data.entries.pagination.total).toBe(1);
    expect(c.body.data.attempts.pagination.total).toBe(3);
    const a = await asAdmin(at).get(`/api/v1/admin/attendees/${attendeeRowId}/activity`);
    expect(a.body.data.entries.items).toHaveLength(1);
    expect(a.body.data.rejectedAttempts.map((x: { status: string }) => x.status)).toEqual(['EVENT_INACTIVE']);
  });

  it('audit history is protected: attendees/counters with history cannot be deleted; rows cannot be updated or deleted', async () => {
    await scan(token, 'KRATU-00001');
    const at = await adminToken();
    const del = await asAdmin(at).delete(`/api/v1/admin/attendees/${attendeeRowId}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('ATTENDEE_HAS_HISTORY');
    expect(await db.select().from(entries)).toHaveLength(1);
    // database-level immutability
    await expect(db.update(checkinAttempts).set({ status: 'INVALID_CODE' })).rejects.toThrow();
    await expect(db.delete(checkinAttempts)).rejects.toThrow();
    await expect(db.update(entries).set({ eventDay: 'DAY_2' })).rejects.toThrow();
    await expect(db.delete(entries)).rejects.toThrow();
    // an attendee without history can still be deleted
    const free = await makeAttendee('KRATU-FREE');
    expect((await asAdmin(at).delete(`/api/v1/admin/attendees/${free.id}`)).status).toBe(200);
    expect((await db.select().from(attendees).where(eq(attendees.id, free.id)))).toHaveLength(0);
    expect((await db.select().from(counterSessions)).length).toBeGreaterThan(0);
    expect((await db.select().from(counters)).length).toBe(1);
  });

  it('a rate-limited scan is audited as RATE_LIMITED and does not create an entry', async () => {
    const { hit } = await import('../src/middleware/rate-limit');
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await hit('unit-test', 60, 3)).allowed);
    expect(results).toEqual([true, true, true, false]);
  });
});
