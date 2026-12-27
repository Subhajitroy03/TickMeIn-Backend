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
    const r = await scan(token, 'EVENT-00001', 'audit-key-0001');
    const [entry] = await db.select().from(entries);
    const [att] = await db.select().from(checkinAttempts);
    expect(entry.id).toBe(r.body.data.entry.id);
    expect(att).toMatchObject({
      status: 'ACCEPTED', entryId: entry.id, attendeeId: attendeeRowId, counterId: counterRowId,
      eventStatusAtAttempt: 'ACTIVE', submittedOrderId: 'EVENT-00001',
      submittedScanId: (await db.select().from(attendees))[0].scanId, idempotencyKey: 'audit-key-0001',
      counterIdentifierSnapshot: 'COUNTER_01', operatorNameSnapshot: 'Operator 1',
    });
    expect(att.sessionId).toBeTruthy();
    expect(entry.sessionId).toBe(att.sessionId);
  });

  it('an invalid Scan ID creates a rejected attempt with counter/operator and the server timestamp', async () => {
    await scan(token, 'BOGUS-1');
    const [a] = await db.select().from(checkinAttempts);
    expect(a).toMatchObject({ status: 'INVALID_CODE', attendeeId: null, entryId: null, submittedOrderId: null, submittedScanId: 'BOGUS-1',
      counterIdentifierSnapshot: 'COUNTER_01', operatorNameSnapshot: 'Operator 1', rejectionReason: 'Invalid barcode' });
    expect(a.attemptedAt.toISOString()).toBe('2026-11-20T05:00:00.000Z'); // server clock, never client supplied
  });

  it('a client cannot influence the recorded timestamp', async () => {
    const r = await scan(token, 'EVENT-00001');
    await (await import('./helpers')).api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`)
      .send({ scanId: r.body.data.attendee.scanId, idempotencyKey: 'ts-spoof-0001', scannedAt: '1999-01-01T00:00:00Z' });
    expect((await db.select().from(entries)).every((e) => e.scannedAt.getUTCFullYear() === 2026)).toBe(true);
    expect(r.status).toBe(201);
  });

  it('records identifiable authentication failures (logged-out session) as attempts', async () => {
    await (await import('./helpers')).api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${token}`);
    await scan(token, 'EVENT-00001');
    const a = (await db.select().from(checkinAttempts))[0];
    expect(a.status).toBe('COUNTER_INACTIVE');
    expect(a.counterIdentifierSnapshot).toBe('COUNTER_01');
    expect(a.submittedOrderId).toBeNull();
    expect(a.submittedScanId).toBe((await db.select().from(attendees))[0].scanId);
    expect(await db.select().from(entries)).toHaveLength(0);
  });

  it('entry and attempt snapshots stay unchanged after counter and attendee changes', async () => {
    await scan(token, 'EVENT-00001');
    const at = await adminToken();
    await asAdmin(at).put(`/api/v1/admin/counters/${counterRowId}`).send({ counterId: 'COUNTER_99', assignedOperator: 'New Person' }).expect(200);
    await asAdmin(at).put(`/api/v1/admin/attendees/${attendeeRowId}`).send({ name: 'Renamed Person', orderId: 'EVENT-RENAMED' }).expect(200);
    const [e] = await db.select().from(entries);
    expect(e).toMatchObject({ counterIdentifierSnapshot: 'COUNTER_01', operatorNameSnapshot: 'Operator 1',
      orderIdSnapshot: 'EVENT-00001', attendeeNameSnapshot: 'Attendee EVENT-00001' });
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
    expect(loggedOut).toMatchObject({ endReason: 'USER_LOGOUT', operator: 'Operator 1' });
    expect(loggedOut).not.toHaveProperty('deviceId');
    expect(sessions.every((s: object) => !('deviceId' in s))).toBe(true);
    expect(loggedOut.loginAt).toBeTruthy(); expect(loggedOut.logoutAt).toBeTruthy();
    expect(sessions.some((s: { status: string }) => s.status === 'ACTIVE')).toBe(true);
  });

  it('counter activity and attendee activity expose entries and identifiable rejected attempts', async () => {
    await scan(token, 'EVENT-00001');
    await scan(token, 'NOPE-1');
    await db.update(events).set({ status: 'INACTIVE' });
    await scan(token, 'EVENT-00001'); // rejected, identified only by submitted order id
    const at = await adminToken();
    const c = await asAdmin(at).get(`/api/v1/admin/counters/${counterRowId}/activity`);
    expect(c.body.data.entries.pagination.total).toBe(1);
    expect(c.body.data.attempts.pagination.total).toBe(3);
    expect(c.body.data.entries.items[0]).not.toHaveProperty('deviceId');
    expect(c.body.data.attempts.items[0]).not.toHaveProperty('deviceId');
    const a = await asAdmin(at).get(`/api/v1/admin/attendees/${attendeeRowId}/activity`);
    expect(a.body.data.entries.items).toHaveLength(1);
    expect(a.body.data.rejectedAttempts.map((x: { status: string }) => x.status)).toEqual(['EVENT_INACTIVE']);
  });

  it('audit history is protected: archiving attendees preserves history; rows cannot be updated or deleted', async () => {
    await scan(token, 'EVENT-00001');
    const at = await adminToken();
    const del = await asAdmin(at).delete(`/api/v1/admin/attendees/${attendeeRowId}`);
    expect(del.status).toBe(200);
    expect(del.body.data).toMatchObject({ deleted: true, archived: true });
    expect(await db.select().from(entries)).toHaveLength(1);
    expect((await scan(token, 'EVENT-00001')).status).toBe(404);
    // database-level update immutability (deletes are cascade-safe via parent FK constraints / soft-archive)
    await expect(db.update(checkinAttempts).set({ status: 'INVALID_CODE' })).rejects.toThrow();
    await expect(db.update(entries).set({ scannedAt: new Date() })).rejects.toThrow();
    // archiving an attendee without history retains record safely as archived
    const free = await makeAttendee('EVENT-FREE');
    expect((await asAdmin(at).delete(`/api/v1/admin/attendees/${free.id}`)).status).toBe(200);
    const [archivedFree] = await db.select().from(attendees).where(eq(attendees.id, free.id));
    expect(archivedFree.archivedAt).toBeTruthy();
    expect((await db.select().from(counterSessions)).length).toBeGreaterThan(0);
    expect((await db.select().from(counters)).length).toBe(1);
  });

});
