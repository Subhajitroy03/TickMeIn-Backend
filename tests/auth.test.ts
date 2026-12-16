import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendees, counterSessions, counters } from '../src/db/schema';
import {
  ADMIN, SCAN_EARLY, adminToken, api, asAdmin, counterLogin, loginToken, makeAttendee, makeCounter, moveClock,
  pinClock, resetDb, scan, seedEvent, unpinClock,
} from './helpers';

beforeEach(async () => { await resetDb(); pinClock(SCAN_EARLY); await seedEvent('ACTIVE'); await makeCounter(1); await makeAttendee('EVENT-00001'); });
afterEach(() => unpinClock());

const liveStatus = async () => (await db.select().from(counters))[0].liveStatus;

describe('admin authentication', () => {
  it('logs in with valid credentials', async () => {
    const r = await api().post('/api/v1/auth/admin/login').send(ADMIN);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.token).toBeTruthy();
    expect(JSON.stringify(r.body)).not.toMatch(/\$2[aby]\$/); // hash never exposed
    const me = await asAdmin(r.body.data.token).get('/api/v1/auth/admin/me');
    expect(me.status).toBe(200);
    expect(me.body.data.email).toBe(ADMIN.email);
  });

  it('rejects invalid credentials (wrong password and wrong email) with the same error', async () => {
    const a = await api().post('/api/v1/auth/admin/login').send({ email: ADMIN.email, password: 'nope-nope' });
    const b = await api().post('/api/v1/auth/admin/login').send({ email: 'x@y.com', password: ADMIN.password });
    expect(a.status).toBe(401); expect(b.status).toBe(401);
    expect(a.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(b.body.message).toBe(a.body.message);
  });

  it('returns a validation error for malformed bodies', async () => {
    const r = await api().post('/api/v1/auth/admin/login').send({ email: 'not-an-email' });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ success: false, message: 'Validation failed', error: { code: 'VALIDATION_ERROR' } });
    expect(Array.isArray(r.body.error.details)).toBe(true);
  });

  it('keeps admin routes inaccessible to counter sessions (and vice versa)', async () => {
    const ct = await loginToken(1);
    expect((await asAdmin(ct).get('/api/v1/admin/counters')).status).toBe(403);
    const at = await adminToken();
    expect((await asAdmin(at).get('/api/v1/counters/me')).status).toBe(403);
    expect((await api().get('/api/v1/admin/counters')).status).toBe(401);
    expect((await asAdmin('garbage.token.value').get('/api/v1/admin/counters')).status).toBe(401);
  });

  it('rejects an expired admin token', async () => {
    const at = await adminToken();
    moveClock('2026-11-21T20:00:00+05:30'); // > 8h later
    expect((await asAdmin(at).get('/api/v1/auth/admin/me')).body.error.code).toBe('TOKEN_EXPIRED');
  });
});

describe('counter login / logout / sessions', () => {
  it('logs in with valid credentials, sets live status ACTIVE and returns the documented fields', async () => {
    const r = await counterLogin(1);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      tokenType: 'Bearer',
      counter: { counterId: 'COUNTER_01', assignedOperator: 'Operator 1' },
    });
    expect(r.body.data.counter).not.toHaveProperty('deviceId');
    expect(r.body.data.session.expiresAt).toBeTruthy();
    expect(r.body.data.session.expiresInSeconds).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toMatch(/password/i);
    expect(await liveStatus()).toBe('ACTIVE');
    const [s] = await db.select().from(counterSessions);
    expect(s.status).toBe('ACTIVE');
    expect(s.operatorNameSnapshot).toBe('Operator 1');
  });

  it('rejects invalid credentials', async () => {
    expect((await counterLogin(1, 'wrong-password')).status).toBe(401);
    const r = await api().post('/api/v1/auth/counter/login').send({ loginId: 'NOPE', password: 'whatever1' });
    expect(r.status).toBe(401);
    expect(await liveStatus()).toBe('INACTIVE');
  });

  it('rejects login for a disabled counter', async () => {
    await db.update(counters).set({ isEnabled: false });
    const r = await counterLogin(1);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('COUNTER_DISABLED');
    expect(await db.select().from(counterSessions)).toHaveLength(0);
  });

  it('logout revokes the session, records logout_at and sets live status INACTIVE', async () => {
    const t = await loginToken(1);
    const out = await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${t}`);
    expect(out.status).toBe(200);
    const [s] = await db.select().from(counterSessions);
    expect(s.status).toBe('LOGGED_OUT');
    expect(s.logoutAt).toBeTruthy();
    expect(s.endReason).toBe('USER_LOGOUT');
    expect(await liveStatus()).toBe('INACTIVE');
  });

  it('a logged-out session cannot perform check-ins', async () => {
    const t = await loginToken(1);
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${t}`);
    const r = await scan(t, 'EVENT-00001');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('COUNTER_INACTIVE');
  });

  it('an expired session cannot perform check-ins and live status falls back to INACTIVE', async () => {
    const t = await loginToken(1);
    moveClock('2026-11-21T01:00:00+05:30'); // TTL is 14h from 10:30 -> 00:30 next day
    const r = await scan(t, 'EVENT-00001');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('COUNTER_INACTIVE');
    const [s] = await db.select().from(counterSessions);
    expect(s.status).toBe('EXPIRED');
    expect(await liveStatus()).toBe('INACTIVE');
  });

  it('expiry is also reflected for admins listing counters (no timers needed)', async () => {
    await loginToken(1);
    expect(await liveStatus()).toBe('ACTIVE');
    moveClock('2026-11-21T02:00:00+05:30');
    const at = await adminToken();
    const r = await asAdmin(at).get('/api/v1/admin/counters');
    expect(r.body.data.items[0].liveStatus).toBe('INACTIVE');
    expect(r.body.data.summary).toMatchObject({ active: 0, inactive: 1 });
  });

  it('disabling a logged-in counter revokes its session and blocks later check-ins', async () => {
    const t = await loginToken(1);
    const at = await adminToken();
    const [c] = await db.select().from(counters);
    const d = await asAdmin(at).patch(`/api/v1/admin/counters/${c.id}/status`).send({ isEnabled: false });
    expect(d.status).toBe(200);
    expect(d.body.data.sessionsRevoked).toBe(1);
    expect(d.body.data.liveStatus).toBe('INACTIVE');
    expect(d.body.data.isEnabled).toBe(false);
    const r = await scan(t, 'EVENT-00001');
    expect([401, 403]).toContain(r.status);
    expect((await db.select().from(counterSessions))[0].endReason).toBe('COUNTER_DISABLED');
  });

  it('is_enabled and live_status are independent', async () => {
    const [c] = await db.select().from(counters);
    expect(c.isEnabled).toBe(true);
    expect(c.liveStatus).toBe('INACTIVE'); // enabled but nobody logged in
  });

  it('one active session per counter: second login is rejected (409) until the first ends', async () => {
    const first = await loginToken(1);
    const second = await counterLogin(1);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('SESSION_ALREADY_ACTIVE');
    expect(await db.select().from(counterSessions)).toHaveLength(1);
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${first}`);
    expect((await counterLogin(1)).status).toBe(200);
  });

  it('concurrent logins for one counter create exactly one session', async () => {
    const rs = await Promise.all([counterLogin(1), counterLogin(1), counterLogin(1), counterLogin(1)]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(3);
    expect((await db.select().from(counterSessions)).filter((s) => s.status === 'ACTIVE')).toHaveLength(1);
  });

  it('multiple sessions are allowed only when the admin explicitly permits them; live status stays ACTIVE until the last one ends', async () => {
    await db.update(counters).set({ allowMultipleSessions: true });
    const a = await loginToken(1);
    const b = await loginToken(1);
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${a}`);
    expect(await liveStatus()).toBe('ACTIVE');
    await api().post('/api/v1/auth/counter/logout').set('Authorization', `Bearer ${b}`);
    expect(await liveStatus()).toBe('INACTIVE');
  });

  it('ignores any frontend-supplied counter identity on check-in', async () => {
    await makeCounter(2);
    const t = await loginToken(1);
    const [attendee] = await db.select().from(attendees);
    const r = await api().post('/api/v1/checkins').set('Authorization', `Bearer ${t}`)
      .send({ scanId: attendee.scanId, idempotencyKey: 'key-spoof-0001', counterId: 'COUNTER_02', deviceId: 'DEVICE_02', operator: 'Mallory' });
    expect(r.status).toBe(201);
    expect(r.body.data.entry).toMatchObject({ counterId: 'COUNTER_01', operator: 'Operator 1' });
    expect(r.body.data.entry).not.toHaveProperty('deviceId');
  });

  it('GET /counters/me and /auth/counter/me return the session-derived profile without secrets', async () => {
    const t = await loginToken(1);
    for (const url of ['/api/v1/counters/me', '/api/v1/auth/counter/me']) {
      const r = await asAdmin(t).get(url);
      expect(r.status).toBe(200);
      expect(r.body.data.counter).not.toHaveProperty('deviceId');
      expect(r.body.data.counter.counterId).toBe('COUNTER_01');
      expect(r.body.data.event.codeFormat).toBe('BARCODE');
      expect(JSON.stringify(r.body)).not.toMatch(/password|\$2[aby]\$/i);
    }
  });

  it('password reset revokes sessions and applies the administrator-provided password', async () => {
    const t = await loginToken(1);
    const at = await adminToken();
    const [c] = await db.select().from(counters);
    const newPassword = 'New-Counter-Password';
    const r = await asAdmin(at).post(`/api/v1/admin/counters/${c.id}/reset-password`).send({ password: newPassword });
    expect(r.body.data.passwordReset).toBe(true);
    expect((await scan(t, 'EVENT-00001')).status).toBe(401);
    expect((await counterLogin(1, newPassword)).status).toBe(200);
    expect((await db.select().from(counters))[0].passwordHash).not.toContain(newPassword);
  });
});
