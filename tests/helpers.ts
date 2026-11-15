import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { app } from '../src/app';
import { db } from '../src/config/database';
import { attendees, counters, events } from '../src/db/schema';
import { setClock } from '../src/utils/clock';

export const api = () => request(app);
export const ADMIN = { email: 'admin@kratu.test', password: 'AdminPass#12345' };
export const COUNTER_PW = 'Counter#Pass1';
export const DAY1 = '2026-11-20T10:30:00+05:30';
export const DAY2 = '2026-11-21T11:00:00+05:30';
export const BEFORE_EVENT = '2026-11-19T10:00:00+05:30';
export const AFTER_EVENT = '2026-11-22T10:00:00+05:30';

export const pinClock = (iso: string) => { const d = new Date(iso); setClock(() => new Date(d.getTime())); return d; };
export const unpinClock = () => setClock(null);
/** Moves the pinned clock to an absolute instant. */
export const moveClock = pinClock;

export async function resetDb() {
  await db.execute(sql`TRUNCATE checkin_attempts, entries, counter_sessions, counters, moderators, attendees, events, import_previews, rate_limits RESTART IDENTITY CASCADE`);
}

export async function seedEvent(status: 'ACTIVE' | 'INACTIVE' = 'INACTIVE') {
  const [e] = await db.insert(events).values({ eventName: 'KRATU', day1Date: '2026-11-20', day2Date: '2026-11-21', timezone: 'Asia/Kolkata', status }).returning();
  return e;
}

export async function makeCounter(n = 1, over: Partial<typeof counters.$inferInsert> = {}) {
  const p = String(n).padStart(2, '0');
  const [c] = await db.insert(counters).values({
    counterId: `COUNTER_${p}`, deviceId: `DEVICE_${p}`, loginId: `COUNTER_LOGIN_${p}`,
    passwordHash: bcrypt.hashSync(COUNTER_PW, 4), assignedOperator: `Operator ${n}`, ...over,
  }).returning();
  return c;
}

export async function makeAttendee(orderId = 'KRATU-00001', over: Partial<typeof attendees.$inferInsert> = {}) {
  const [a] = await db.insert(attendees).values({ orderId, name: `Attendee ${orderId}`, company: 'Acme', contactNo: '9876543210', registrationType: 'VIP', email: `${orderId.toLowerCase()}@example.com`, ...over }).returning();
  return a;
}

export async function adminToken(): Promise<string> {
  const r = await api().post('/api/v1/auth/admin/login').send(ADMIN);
  return r.body.data.token;
}

export async function counterLogin(n = 1, password = COUNTER_PW) {
  const p = String(n).padStart(2, '0');
  return api().post('/api/v1/auth/counter/login').send({ loginId: `COUNTER_LOGIN_${p}`, password });
}

export async function loginToken(n = 1): Promise<string> {
  const r = await counterLogin(n);
  if (r.status !== 200) throw new Error(`counter login failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.token;
}

export const scan = (token: string, orderId: string, key: string = crypto.randomUUID()) =>
  api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`).send({ orderId, idempotencyKey: key });

export const asAdmin = (token: string) => ({
  get: (u: string) => api().get(u).set('Authorization', `Bearer ${token}`),
  post: (u: string) => api().post(u).set('Authorization', `Bearer ${token}`),
  put: (u: string) => api().put(u).set('Authorization', `Bearer ${token}`),
  patch: (u: string) => api().patch(u).set('Authorization', `Bearer ${token}`),
  delete: (u: string) => api().delete(u).set('Authorization', `Bearer ${token}`),
});

export async function setEvent(adminTok: string, status: 'ACTIVE' | 'INACTIVE') {
  return asAdmin(adminTok).patch('/api/v1/admin/event/status').send({ status });
}

/** Builds an .xlsx buffer. rows[0] is the header row. String cells keep leading zeros exactly. */
export async function makeXlsx(rows: unknown[][], opts: { numFmt?: { col: number; fmt: string } } = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  rows.forEach((r) => ws.addRow(r));
  if (opts.numFmt) ws.eachRow((row, i) => { if (i > 1) row.getCell(opts.numFmt!.col).numFmt = opts.numFmt!.fmt; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const HEADER = ['Order ID', 'Name', 'Company', 'Contact No.', 'Registration Type', 'Email Id', 'Meal Preference'];

export const upload = (tok: string, buf: Buffer, url = '/api/v1/admin/attendees/import/preview', filename = 'attendees.xlsx') =>
  api().post(url).set('Authorization', `Bearer ${tok}`)
    .attach('file', buf, { filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

/** Standard fixture: active event, counter 1, attendee KRATU-00001, clock pinned to Day 1. */
export async function activeDay1Fixture() {
  await resetDb();
  pinClock(DAY1);
  await seedEvent('ACTIVE');
  const counter = await makeCounter(1);
  const attendee = await makeAttendee('KRATU-00001');
  const token = await loginToken(1);
  return { counter, attendee, token };
}
