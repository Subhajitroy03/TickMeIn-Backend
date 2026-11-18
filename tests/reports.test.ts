import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { events } from '../src/db/schema';
import {
  DAY1, DAY2, adminToken, api, asAdmin, loginToken, makeAttendee, makeCounter, moveClock, pinClock, resetDb, scan, seedEvent, unpinClock,
} from './helpers';

let at: string;
beforeEach(async () => {
  await resetDb(); pinClock(DAY1); await seedEvent('ACTIVE');
  await makeCounter(1, { assignedOperator: 'Alice' }); await makeCounter(2, { assignedOperator: 'Bob' }); await makeCounter(3, { assignedOperator: 'Idle' });
  await makeAttendee('A-1', { name: 'Alpha', registrationType: 'VIP' }); await makeAttendee('B-1', { name: 'Beta', registrationType: 'Delegate' }); await makeAttendee('C-1', { name: 'Gamma', registrationType: 'VIP' });
  at = await adminToken();
  // Day 1: A twice at counter 1, B once at counter 2, two invalid codes, one scan while inactive
  const t1 = await loginToken(1), t2 = await loginToken(2);
  await scan(t1, 'A-1'); await scan(t1, 'A-1'); await scan(t2, 'B-1');
  await scan(t1, 'BAD-1'); await scan(t2, 'BAD-2');
  await db.update(events).set({ status: 'INACTIVE' }); await scan(t1, 'A-1'); await db.update(events).set({ status: 'ACTIVE' });
  // Day 2: A again (counter 1), C once (counter 2)
  moveClock(DAY2);
  const d1 = await loginToken(1), d2 = await loginToken(2);
  await scan(d1, 'A-1'); await scan(d2, 'C-1');
  at = await adminToken(); // admin JWT is 8h; re-issue under the Day 2 clock
});
afterEach(() => unpinClock());
const get = (u: string) => asAdmin(at).get(u);

describe('summary / dashboard', () => {
  it('overall totals are exact and come from entries/attempts only', async () => {
    const r = await get('/api/v1/reports/summary');
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.attendees.totalRegistered).toBe(3);
    expect(d.entries).toEqual({ total: 5, day1: 3, day2: 2, uniqueAttendees: 3 });
    expect(d.attempts).toMatchObject({ total: 8, accepted: 5, rejected: 3 });
    expect(d.attempts.byStatus).toMatchObject({ ACCEPTED: 5, INVALID_CODE: 2, EVENT_INACTIVE: 1 });
    expect(d.event.status).toBe('ACTIVE');
    expect(d.counters).toMatchObject({ total: 3, active: 2, inactive: 1 });
    expect(d.recentActivity).toHaveLength(5);
    expect(d.recentInvalidAttempts.map((x: { submittedOrderId: string }) => x.submittedOrderId).sort()).toEqual(['BAD-1', 'BAD-2']);
  });

  it('unique attendees uses DISTINCT across the whole event, not day1-unique + day2-unique', async () => {
    const d = (await get('/api/v1/reports/summary')).body.data;
    const day1 = (await get('/api/v1/reports/day/DAY_1')).body.data;
    const day2 = (await get('/api/v1/reports/day/DAY_2')).body.data;
    expect(day1.entries.uniqueAttendees + day2.entries.uniqueAttendees).toBe(4); // A counted on both days
    expect(d.entries.uniqueAttendees).toBe(3);
  });

  it('Day 1 and Day 2 reports are accurate', async () => {
    const d1 = (await get('/api/v1/reports/day/DAY_1')).body.data;
    expect(d1.entries).toMatchObject({ total: 3, day1: 3, day2: 0, uniqueAttendees: 2 });
    expect(d1.attempts).toMatchObject({ total: 5, accepted: 3, rejected: 2 }); // the inactive-event rejection never resolves an event day, so it only counts in the overall totals
    const d2 = (await get('/api/v1/reports/day/DAY_2')).body.data;
    expect(d2.entries).toMatchObject({ total: 2, day1: 0, day2: 2, uniqueAttendees: 2 });
  });

  it('counter-wise and operator-wise summaries are accurate (idle counters included with zeros)', async () => {
    const c = (await get('/api/v1/reports/counters')).body.data.items;
    const by = (id: string) => c.find((x: { counterId: string }) => x.counterId === id);
    expect(by('COUNTER_01')).toMatchObject({ entries: 3, day1Entries: 2, day2Entries: 1, uniqueAttendees: 1, rejectedAttempts: 2 });
    expect(by('COUNTER_02')).toMatchObject({ entries: 2, day1Entries: 1, day2Entries: 1, uniqueAttendees: 2, rejectedAttempts: 1 });
    expect(by('COUNTER_03')).toMatchObject({ entries: 0, uniqueAttendees: 0, lastEntryAt: null });
    const o = (await get('/api/v1/reports/operators')).body.data.items;
    expect(o).toHaveLength(2);
    expect(o.find((x: { operator: string }) => x.operator === 'Alice')).toMatchObject({ entries: 3, uniqueAttendees: 1, countersUsed: 1 });
    expect(o.find((x: { operator: string }) => x.operator === 'Bob')).toMatchObject({ entries: 2, uniqueAttendees: 2 });
    const sum = (await get('/api/v1/reports/summary')).body.data.counterWise;
    expect(sum.map((x: { entries: number }) => x.entries).reduce((a: number, b: number) => a + b, 0)).toBe(5);
  });

  it('rejected attempts report counts are accurate and filterable', async () => {
    const r = await get('/api/v1/reports/attempts?result=REJECTED');
    expect(r.body.data.pagination.total).toBe(3);
    expect(r.body.data.items.every((x: { result: string }) => x.result === 'REJECTED')).toBe(true);
    expect((await get('/api/v1/reports/attempts?status=INVALID_CODE')).body.data.pagination.total).toBe(2);
    expect((await get('/api/v1/reports/attempts?result=ACCEPTED')).body.data.pagination.total).toBe(5);
    expect((await get('/api/v1/reports/attempts?orderId=BAD-1')).body.data.items).toHaveLength(1);
  });

  it('allows an admin to mark an attempt as not permitted', async () => {
    const before = (await get('/api/v1/reports/attempts?status=ACCEPTED')).body.data.items[0];
    const updated = await asAdmin(at).patch(`/api/v1/reports/attempts/${before.attemptId}/status`)
      .send({ status: 'NOT_PERMITTED', rejectionReason: 'Manual review failed' });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ status: 'NOT_PERMITTED', rejectionReason: 'Manual review failed' });

    const report = await get('/api/v1/reports/attempts?status=NOT_PERMITTED');
    expect(report.body.data.pagination.total).toBe(1);
    expect(report.body.data.items[0]).toMatchObject({ result: 'REJECTED', status: 'NOT_PERMITTED' });

    const restored = await asAdmin(at).patch(`/api/v1/reports/attempts/${before.attemptId}/status`)
      .send({ status: 'ACCEPTED' });
    expect(restored.status).toBe(200);
    expect(restored.body.data).toMatchObject({ status: 'ACCEPTED', rejectionReason: null });
  });

  it('recent activity lists the latest attempts', async () => {
    const r = await get('/api/v1/reports/recent?limit=3');
    expect(r.body.data.items).toHaveLength(3);
  });
});

describe('entry report filters and attendee history', () => {
  it('returns all required fields per entry', async () => {
    const r = await get('/api/v1/reports/entries?orderId=B-1');
    expect(r.body.data.items[0]).toMatchObject({
      orderId: 'B-1', attendeeName: 'Beta', registrationType: 'Delegate', contactNo: '9876543210', email: 'b-1@example.com', company: 'Acme',
      result: 'ACCEPTED', eventDay: 'DAY_1', counterId: 'COUNTER_02', deviceId: 'DEVICE_02', operator: 'Bob', scannedAt: '2026-11-20T10:30:00+05:30',
    });
    expect(r.body.data.items[0].entryId).toBeTruthy();
  });

  it('filters by day, counter, operator, order id and date range', async () => {
    const total = async (q: string) => (await get(`/api/v1/reports/entries?${q}`)).body.data.pagination.total;
    expect(await total('')).toBe(5);
    expect(await total('eventDay=DAY_1')).toBe(3);
    expect(await total('eventDay=DAY_2')).toBe(2);
    expect(await total('counterId=COUNTER_01')).toBe(3);
    expect(await total('operator=Bob')).toBe(2);
    expect(await total('orderId=A-1')).toBe(3); // attendee entry history across both days
    expect(await total('from=2026-11-21&to=2026-11-21')).toBe(2);
    expect(await total('from=2026-11-20&to=2026-11-20')).toBe(3);
    expect(await total('eventDay=DAY_1&operator=Alice')).toBe(2);
  });

  it('paginates and sorts', async () => {
    const p1 = await get('/api/v1/reports/entries?pageSize=2&page=1&sortBy=orderId&sortOrder=asc');
    expect(p1.body.data.items).toHaveLength(2);
    expect(p1.body.data.pagination).toMatchObject({ page: 1, pageSize: 2, total: 5, totalPages: 3 });
    expect(p1.body.data.items[0].orderId).toBe('A-1');
  });

  it('validates query parameters', async () => {
    expect((await get('/api/v1/reports/entries?eventDay=DAY_9')).status).toBe(422);
    expect((await get('/api/v1/reports/entries?from=2026-11-22&to=2026-11-20')).status).toBe(422);
  });

  it('consolidated report gives per-attendee day counts', async () => {
    const r = await get('/api/v1/reports/consolidated?sortBy=orderId');
    expect(r.body.data.pagination.total).toBe(3);
    expect(r.body.data.items[0]).toMatchObject({ orderId: 'A-1', day1Entries: 2, day2Entries: 1, totalEntries: 3 });
  });
});

describe('exports', () => {
  it('CSV export matches the data and guards against formula injection', async () => {
    await makeAttendee('EVIL-1', { name: '=HYPERLINK("http://x")' });
    const t = await loginToken(3);
    await scan(t, 'EVIL-1');
    const r = await get('/api/v1/reports/entries?format=csv&orderId=EVIL-1').buffer(true).parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', (c) => (d += c)); res.on('end', () => cb(null, d)); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-disposition']).toMatch(/attachment; filename="entries-\d{8}\.csv"/);
    const csv = r.body as string;
    expect(csv).toContain('Order ID,Attendee Name,Company');
    expect(csv).toContain("\"'=HYPERLINK(");
    const all = await get('/api/v1/reports/entries?format=csv').buffer(true).parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', (c) => (d += c)); res.on('end', () => cb(null, d)); });
    expect((all.body as string).trim().split('\r\n')).toHaveLength(1 + 6); // header + 6 entries (exports ignore pagination)
  });

  it('XLSX export contains the correct rows', async () => {
    const r = await get('/api/v1/reports/entries?format=xlsx&eventDay=DAY_2').buffer(true)
      .parse((res, cb) => { const ch: Buffer[] = []; res.on('data', (c) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/spreadsheetml/);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.body as ExcelJS.Buffer);
    const ws = wb.worksheets[0];
    expect(ws.rowCount).toBe(3);
    expect(ws.getRow(1).getCell(1).value).toBe('Order ID');
    expect([ws.getRow(2).getCell(1).value, ws.getRow(3).getCell(1).value].sort()).toEqual(['A-1', 'C-1']);
  });

  it('attempts and consolidated exports work in both formats', async () => {
    for (const path of ['attempts', 'consolidated', 'counters', 'operators']) {
      for (const [fmt, type] of [['csv', /csv/], ['xlsx', /spreadsheetml/]] as const) {
        const r = await get(`/api/v1/reports/${path}?format=${fmt}`).buffer(true).parse((res, cb) => { const ch: Buffer[] = []; res.on('data', (c) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });
        expect(r.status, `${path}.${fmt}`).toBe(200);
        expect(r.headers['content-type']).toMatch(type);
      }
    }
  });

  it('reports are admin-only', async () => {
    const ct = await loginToken(3);
    expect((await asAdmin(ct).get('/api/v1/reports/summary')).status).toBe(403);
    expect((await api().get('/api/v1/reports/summary')).status).toBe(401);
  });

  it('no response contains attendance-status concepts', async () => {
    const bodies = await Promise.all(['summary', 'entries', 'attempts', 'consolidated', 'counters', 'operators'].map(async (p) => JSON.stringify((await get(`/api/v1/reports/${p}`)).body)));
    for (const b of bodies) expect(b).not.toMatch(/PRESENT|ABSENT|attendance/i);
  });
});
