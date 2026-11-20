import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { adminToken, api, asAdmin, makeAttendee, makeCounter, resetDb, seedEvent } from './helpers';

let at: string;
beforeEach(async () => { await resetDb(); await seedEvent(); at = await adminToken(); });

describe('attendee management', () => {
  it('exports attendees as a protected, formatted XLSX workbook', async () => {
    await makeAttendee('EXPORT-1', { name: 'Exported Person', company: 'Export Co' });

    expect((await api().get('/api/v1/admin/export/attendees')).status).toBe(401);
    expect((await api().get('/api/admin/export/attendees')).status).toBe(404);
    const r = await asAdmin(at).get('/api/v1/admin/export/attendees').buffer(true)
      .parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });

    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/spreadsheetml/);
    expect(r.headers['content-disposition']).toMatch(/attachment; filename="attendees-\d{8}\.xlsx"/);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body as ExcelJS.Buffer);
    const ws = wb.worksheets[0];
    expect(ws.getRow(1).getCell(1).value).toBe('Attendee ID');
    expect(ws.getRow(1).getCell(2).value).toBe('Order ID');
    expect(ws.getRow(1).font.bold).toBe(true);
    expect(ws.views[0].state).toBe('frozen');
    expect(ws.autoFilter).toBeTruthy();
    expect(ws.getRow(2).getCell(2).value).toBe('EXPORT-1');
  });

  it('creates, reads, updates and deletes an attendee; blocks duplicate Order IDs', async () => {
    const c = await asAdmin(at).post('/api/v1/admin/attendees').send({ orderId: 'K-100', name: 'Dana', contactNo: '0123456789', email: '', mealPreference: 'non-veg' });
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ orderId: 'K-100', contactNo: '0123456789', email: null, company: null, mealPreference: 'NON_VEG' });
    expect((await asAdmin(at).post('/api/v1/admin/attendees').send({ orderId: 'K-100', name: 'Other' })).status).toBe(409);
    const id = c.body.data.id;
    expect((await asAdmin(at).get(`/api/v1/admin/attendees/${id}`)).body.data.entryStats.totalEntries).toBe(0);
    const u = await asAdmin(at).put(`/api/v1/admin/attendees/${id}`).send({ company: 'NewCo', contactNo: null });
    expect(u.body.data).toMatchObject({ company: 'NewCo', contactNo: null, name: 'Dana' });
    expect((await asAdmin(at).delete(`/api/v1/admin/attendees/${id}`)).status).toBe(200);
    expect((await asAdmin(at).get(`/api/v1/admin/attendees/${id}`)).status).toBe(404);
  });

  it('searches by order id, name and contact number with pagination', async () => {
    for (let i = 1; i <= 30; i++) await makeAttendee(`ORD-${String(i).padStart(3, '0')}`, { name: i === 7 ? 'Zelda Special' : `Person ${i}`, contactNo: `90000000${String(i).padStart(2, '0')}` });
    const get = (q: string) => asAdmin(at).get(`/api/v1/admin/attendees?${q}`);
    expect((await get('pageSize=10&page=3')).body.data.items).toHaveLength(10);
    expect((await get('pageSize=10')).body.data.pagination).toMatchObject({ total: 30, totalPages: 3 });
    expect((await get('orderId=ORD-007')).body.data.items.map((a: { orderId: string }) => a.orderId)).toEqual(['ORD-007']);
    expect((await get('name=zelda')).body.data.pagination.total).toBe(1);
    expect((await get('contactNo=9000000012')).body.data.items[0].orderId).toBe('ORD-012');
    expect((await get('q=ORD-02')).body.data.pagination.total).toBe(10);
    expect((await get('pageSize=500')).status).toBe(422);
    expect(JSON.stringify((await get('')).body)).not.toMatch(/PRESENT|ABSENT|attendance/i);
  });

  it('treats search input as data (no SQL injection / wildcard abuse)', async () => {
    await makeAttendee('SAFE-1');
    const r = await asAdmin(at).get(`/api/v1/admin/attendees?q=${encodeURIComponent("' OR 1=1; DROP TABLE attendees;--")}`);
    expect(r.status).toBe(200);
    expect(r.body.data.pagination.total).toBe(0);
    expect((await asAdmin(at).get('/api/v1/admin/attendees?q=%25')).body.data.pagination.total).toBe(0); // "%" is escaped, not a wildcard
  });
});

describe('counter management', () => {
  it('creates counters (hash never exposed), lists, reads, updates, and rejects duplicates', async () => {
    const body = { counterId: 'C-A', deviceId: 'D-A', loginId: 'L-A', password: 'Sup3rSecret!', assignedOperator: 'Op A', assignedEventDays: ['DAY_1'] };
    const c = await asAdmin(at).post('/api/v1/admin/counters').send(body);
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ counterId: 'C-A', assignedEventDays: ['DAY_1'], isEnabled: true, liveStatus: 'INACTIVE' });
    expect(JSON.stringify(c.body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$|Sup3rSecret/);
    for (const field of ['counterId', 'deviceId', 'loginId'] as const) {
      const dup = await asAdmin(at).post('/api/v1/admin/counters').send({ ...body, counterId: 'C-B', deviceId: 'D-B', loginId: 'L-B', [field]: body[field] });
      expect(dup.status).toBe(409);
    }
    const id = c.body.data.id;
    const u = await asAdmin(at).put(`/api/v1/admin/counters/${id}`).send({ deviceId: 'D-NEW', assignedOperator: 'Op Z', assignedEventDays: ['DAY_1', 'DAY_2'] });
    expect(u.body.data).toMatchObject({ deviceId: 'D-NEW', assignedOperator: 'Op Z', assignedEventDays: ['DAY_1', 'DAY_2'] });
    const g = await asAdmin(at).get(`/api/v1/admin/counters/${id}`);
    expect(g.body.data.totalEntries).toBe(0);
    const l = await asAdmin(at).get('/api/v1/admin/counters');
    expect(l.body.data.items).toHaveLength(1);
    expect(JSON.stringify(l.body)).not.toMatch(/passwordHash|\$2[aby]\$/);
    expect((await asAdmin(at).post('/api/v1/admin/counters').send({ ...body, counterId: 'x', password: 'short' })).status).toBe(422);
    expect((await asAdmin(at).get('/api/v1/admin/counters/not-a-uuid')).status).toBe(422);
    expect((await asAdmin(at).get('/api/v1/admin/counters/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('re-enabling a counter lets it log in again', async () => {
    const c = await makeCounter(1);
    await asAdmin(at).patch(`/api/v1/admin/counters/${c.id}/status`).send({ isEnabled: false });
    expect((await api().post('/api/v1/auth/counter/login').send({ loginId: 'COUNTER_LOGIN_01', password: 'Counter#Pass1' })).status).toBe(403);
    await asAdmin(at).patch(`/api/v1/admin/counters/${c.id}/status`).send({ isEnabled: true });
    expect((await api().post('/api/v1/auth/counter/login').send({ loginId: 'COUNTER_LOGIN_01', password: 'Counter#Pass1' })).status).toBe(200);
  });
});

describe('moderator management', () => {
  it('creates, edits, logs in as, uses, and deletes a moderator without exposing the password', async () => {
    const created = await asAdmin(at).post('/api/v1/admin/moderators')
      .send({ email: 'moderator1@kratu.test', password: 'Moderator#Pass1' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ email: 'moderator1@kratu.test', role: 'moderator' });
    expect(JSON.stringify(created.body)).not.toMatch(/passwordHash|password_hash|Moderator#Pass1|\$2[aby]\$/);

    const duplicate = await asAdmin(at).post('/api/v1/admin/moderators')
      .send({ email: 'moderator1@kratu.test', password: 'Another#Pass1' });
    expect(duplicate.status).toBe(409);

    const id = created.body.data.id;
    const updated = await asAdmin(at).put(`/api/v1/admin/moderators/${id}`)
      .send({ email: 'moderator2@kratu.test', password: 'Updated#Pass1' });
    expect(updated.body.data).toMatchObject({ id, email: 'moderator2@kratu.test', role: 'moderator' });

    const login = await api().post('/api/v1/auth/admin/login')
      .send({ email: 'moderator2@kratu.test', password: 'Updated#Pass1' });
    expect(login.status).toBe(200);
    expect(login.body.data.admin).toMatchObject({ email: 'moderator2@kratu.test', role: 'moderator' });
    const moderatorToken = login.body.data.token;
    expect((await asAdmin(moderatorToken).get('/api/v1/auth/admin/me')).body.data)
      .toMatchObject({ id, email: 'moderator2@kratu.test', role: 'moderator' });
    expect((await asAdmin(moderatorToken).get('/api/v1/admin/moderators')).status).toBe(200);

    expect((await asAdmin(at).delete(`/api/v1/admin/moderators/${id}`)).body.data.deleted).toBe(true);
    expect((await api().post('/api/v1/auth/admin/login')
      .send({ email: 'moderator2@kratu.test', password: 'Updated#Pass1' })).status).toBe(401);
  });
});

describe('event management', () => {
  it('views, updates and toggles the event', async () => {
    const g = await asAdmin(at).get('/api/v1/admin/event');
    expect(g.body.data).toMatchObject({ eventName: 'KRATU', day1Date: '2026-11-20', day2Date: '2026-11-21', timezone: 'Asia/Kolkata', status: 'INACTIVE' });
    const u = await asAdmin(at).put('/api/v1/admin/event').send({ eventName: 'KRATU 2026' });
    expect(u.body.data.eventName).toBe('KRATU 2026');
    expect((await asAdmin(at).put('/api/v1/admin/event').send({ day2Date: '2026-11-19' })).body.error.code).toBe('INVALID_EVENT_DATES');
    expect((await asAdmin(at).put('/api/v1/admin/event').send({ timezone: 'Mars/Olympus' })).status).toBe(422);
    expect((await asAdmin(at).put('/api/v1/admin/event').send({ day1Date: '2026-02-30' })).status).toBe(422);
    expect((await asAdmin(at).patch('/api/v1/admin/event/status').send({ status: 'ACTIVE' })).body.data.status).toBe('ACTIVE');
    expect((await asAdmin(at).patch('/api/v1/admin/event/status').send({ status: 'INACTIVE' })).body.data.status).toBe('INACTIVE');
    expect((await asAdmin(at).patch('/api/v1/admin/event/status').send({ status: 'MAYBE' })).status).toBe(422);
  });
});

describe('platform, security and structural guarantees', () => {
  it('health endpoints respond; unknown routes use the standard error shape; bad JSON is a 400', async () => {
    expect((await api().get('/api/v1/health')).body.data.database).toBe('up');
    expect((await api().get('/health')).status).toBe(200);
    const nf = await api().get('/api/v1/nope');
    expect(nf.status).toBe(404);
    expect(nf.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    const bad = await api().post('/api/v1/auth/admin/login').set('Content-Type', 'application/json').send('{bad json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
  });

  it('error responses never leak stack traces or database details', async () => {
    const r = await api().get('/api/v1/admin/attendees/%00').set('Authorization', `Bearer ${at}`);
    expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts|node_modules|select .* from|pg_/i);
  });

  it('sets security headers and honours the CORS allowlist', async () => {
    const root = await api().get('/');
    expect(root.body).toMatchObject({ success: true, data: { service: 'kratu-backend', status: 'ok', health: '/api/v1/health' } });
    const ok = await api().get('/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    const bad = await api().get('/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('has NO attendance-status column or PRESENT/ABSENT logic anywhere', async () => {
    const cols = (await db.execute(sql`select column_name from information_schema.columns where table_schema='public' and table_name='attendees'`)).rows.map((r) => String(r.column_name));
    expect(cols.sort()).toEqual(['company', 'contact_no', 'created_at', 'email', 'id', 'meal_preference', 'name', 'order_id', 'registration_type', 'updated_at']);
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    for (const f of walk(path.resolve(__dirname, '../src'))) {
      expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/\bPRESENT\b|\bABSENT\b|attendance_status|attendanceStatus/);
    }
  });

  it('has no unique constraint on (attendee, event day) and the required tables exist; no admins/staff/operators tables', async () => {
    const t = (await db.execute(sql`select table_name from information_schema.tables where table_schema='public'`)).rows.map((r) => String(r.table_name));
    for (const need of ['attendees', 'counters', 'counter_sessions', 'events', 'entries', 'checkin_attempts']) expect(t).toContain(need);
    for (const banned of ['admins', 'staff', 'operators']) expect(t).not.toContain(banned);
    const idx = (await db.execute(sql`select indexdef from pg_indexes where tablename='entries'`)).rows.map((r) => String(r.indexdef));
    expect(idx.some((d) => /UNIQUE/.test(d) && /attendee_id/.test(d) && /event_day/.test(d))).toBe(false);
  });

  it('is Vercel-ready: api/index.ts exports the Express app and never calls listen()', async () => {
    const mod = await import('../api/index');
    expect(typeof mod.default).toBe('function');
    expect(typeof (mod.default as unknown as { handle: unknown }).handle).toBe('function');
    const entry = fs.readFileSync(path.resolve(__dirname, '../api/index.ts'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/app.ts'), 'utf8');
    expect(entry).not.toMatch(/\.listen\(/);
    expect(appSrc).not.toMatch(/\.listen\(/);
    const vercel = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8'));
    expect(vercel.rewrites[0]).toEqual({ source: '/api/(.*)', destination: '/api/index' });
  });
});
