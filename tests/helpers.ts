import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import { eq, or, sql } from 'drizzle-orm';
import request from 'supertest';
import { app } from '../src/app';
import { db } from '../src/config/database';
import { attendees, counters, eventOrderIds, events } from '../src/db/schema';
import { setClock } from '../src/utils/clock';
import { generateScanId } from '../src/utils/scan-id';

export const api = () => request(app);
export const ADMIN = { email: 'admin@checkmein.test', password: 'AdminPass#12345' };
export const COUNTER_PW = 'Counter#Pass1';
export const SCAN_EARLY = '2026-11-20T10:30:00+05:30';
export const SCAN_LATER = '2026-11-21T11:00:00+05:30';
export const BEFORE_EVENT = '2026-11-19T10:00:00+05:30';
export const AFTER_EVENT = '2026-11-22T10:00:00+05:30';

export const pinClock = (iso: string) => { const d = new Date(iso); setClock(() => new Date(d.getTime())); return d; };
export const unpinClock = () => setClock(null);
/** Moves the pinned clock to an absolute instant. */
export const moveClock = pinClock;

export async function resetDb() {
  await db.execute(sql`TRUNCATE outbox_events, email_send_attempts, email_rate_limit_events, email_quota_reservations, email_daily_quotas, email_campaign_recipients, email_campaigns, checkin_attempts, entries, counter_sessions, counters, admin_users, roles, attendees, events, import_previews RESTART IDENTITY CASCADE`);
}

export async function seedEvent(status: 'ACTIVE' | 'INACTIVE' = 'INACTIVE') {
  const [e] = await db.insert(events).values({ eventName: 'Tickmein Demo Event', eventDate: '2026-11-20', timezone: 'Asia/Kolkata', status }).returning();
  return e;
}

export async function makeCounter(n = 1, over: Partial<typeof counters.$inferInsert> = {}) {
  const p = String(n).padStart(2, '0');
  const [event] = await db.select({ id: events.id }).from(events).orderBy(events.createdAt).limit(1);
  if (!over.eventId && !event) throw new Error('Create an event before creating a counter fixture');
  const [c] = await db.insert(counters).values({
    eventId: over.eventId ?? event.id,
    counterId: `COUNTER_${p}`, deviceId: `DEVICE_${p}`, loginId: `COUNTER_LOGIN_${p}`,
    passwordHash: bcrypt.hashSync(COUNTER_PW, 4), assignedOperator: `Operator ${n}`, ...over,
  }).returning();
  return c;
}

export async function makeAttendee(orderId = 'EVENT-00001', over: Partial<typeof attendees.$inferInsert> = {}) {
  const [event] = await db.select({ id: events.id }).from(events).orderBy(events.createdAt).limit(1);
  if (!over.eventId && !event) throw new Error('Create an event before creating an attendee fixture');
  const eventId = over.eventId ?? event.id;
  return db.transaction(async (tx) => {
    await tx.insert(eventOrderIds).values({ eventId, orderId, state: 'ASSIGNED' });
    const [a] = await tx.insert(attendees).values({
      eventId, orderId, scanId: over.scanId ?? generateScanId(), name: `Attendee ${orderId}`, company: 'Acme', contactNo: '9876543210',
      registrationType: 'VIP', email: `${orderId.toLowerCase()}@example.com`, ...over,
    }).returning();
    return a;
  });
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

export async function scan(token: string, attendeeCode: string, key: string = crypto.randomUUID()) {
  const [attendee] = await db.select({ scanId: attendees.scanId }).from(attendees)
    .where(or(eq(attendees.scanId, attendeeCode), eq(attendees.orderId, attendeeCode))).limit(1);
  return api().post('/api/v1/checkins').set('Authorization', `Bearer ${token}`)
    .send({ scanId: attendee?.scanId ?? attendeeCode, idempotencyKey: key });
}

export const asAdmin = (token: string) => ({
  get: (u: string) => api().get(u).set('Authorization', `Bearer ${token}`),
  post: (u: string) => api().post(u).set('Authorization', `Bearer ${token}`),
  put: (u: string) => api().put(u).set('Authorization', `Bearer ${token}`),
  patch: (u: string) => api().patch(u).set('Authorization', `Bearer ${token}`),
  delete: (u: string) => api().delete(u).set('Authorization', `Bearer ${token}`),
});

export async function setEvent(adminTok: string, status: 'ACTIVE' | 'INACTIVE') {
  const list = await asAdmin(adminTok).get('/api/v1/admin/events');
  const event = list.body.data.find((item: { status: string }) => item.status === 'ACTIVE') ?? list.body.data[0];
  return asAdmin(adminTok).patch(`/api/v1/admin/events/${event.id}/status`).send({ status });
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

/** Standard fixture: active event, counter 1, attendee EVENT-00001, clock pinned to a test instant. */
export async function activeDay1Fixture() {
  await resetDb();
  pinClock(SCAN_EARLY);
  await seedEvent('ACTIVE');
  const counter = await makeCounter(1);
  const attendee = await makeAttendee('EVENT-00001');
  const token = await loginToken(1);
  return { counter, attendee, token };
}
