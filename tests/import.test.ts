import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendees, importPreviews } from '../src/db/schema';
import { HEADER, adminToken, api, asAdmin, makeAttendee, makeXlsx, resetDb, seedEvent, upload } from './helpers';

let at: string;
beforeEach(async () => { await resetDb(); await seedEvent(); at = await adminToken(); });
const count = async () => (await db.select().from(attendees)).length;
const confirm = (importId: string) => asAdmin(at).post('/api/v1/admin/attendees/import/confirm').send({ importId, confirm: true });

describe('Excel attendee import', () => {
  it('previews a valid file without inserting anything', async () => {
    const buf = await makeXlsx([HEADER, ['EVENT-1', 'Asha', 'Acme', '9876543210', 'VIP', 'asha@example.com'], ['EVENT-2', 'Ben', 'Beta', '9123456780', 'Delegate', 'ben@example.com']]);
    const r = await upload(at, buf);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ totalRows: 2, validCount: 2, invalidCount: 0, existingCount: 0 });
    expect(r.body.data.importId).toBeTruthy();
    expect(r.body.data.validRows).toHaveLength(2);
    expect(r.body.data.validRows.every((row: Record<string, unknown>) => !('scanId' in row))).toBe(true);
    expect(await count()).toBe(0);
  });

  it('confirms and inserts all attendee columns correctly', async () => {
    const buf = await makeXlsx([HEADER, ['EVENT-1', '  Asha  ', 'Acme', '9876543210', 'VIP', 'asha@example.com', 'Non-Veg']]);
    const p = await upload(at, buf);
    const c = await confirm(p.body.data.importId);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ success: true, message: 'Import completed', data: { totalRows: 1, imported: 1, skipped: 0, failed: 0, errors: [] } });
    const [a] = await db.select().from(attendees);
    expect(a).toMatchObject({ orderId: 'EVENT-1', name: 'Asha', company: 'Acme', contactNo: '9876543210', registrationType: 'VIP', email: 'asha@example.com', mealPreference: 'NON_VEG' });
    expect(a.scanId).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
  });

  it('combines First Name and Last Name into the stored name', async () => {
    const p = await upload(at, await makeXlsx([
      ['Order ID', 'First Name', 'Last Name', 'Company'],
      ['EVENT-1', '  Asha ', ' Roy  ', 'Acme'],
    ]));
    expect(p.body.data.validRows[0].name).toBe('Asha Roy');
    await confirm(p.body.data.importId);
    const [a] = await db.select().from(attendees);
    expect(a).toMatchObject({ orderId: 'EVENT-1', name: 'Asha Roy', company: 'Acme' });
  });

  it('generates Order IDs for rows that omit them', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['', 'No Id', 'Acme', '1', 'VIP', 'a@b.co'], ['OK-1', 'Fine', null, null, null, null]]));
    expect(p.body.data).toMatchObject({ validCount: 2, invalidRows: [] });
    const c = await confirm(p.body.data.importId);
    expect(c.body.data).toMatchObject({ imported: 2, failed: 0 });
    expect(c.body.data.importedRows).toHaveLength(2);
    expect(c.body.data.importedRows[0]).toMatchObject({ rowNumber: 2, name: 'No Id' });
    expect(c.body.data.importedRows[1]).toMatchObject({ rowNumber: 3, name: 'Fine', orderId: 'OK-1' });
    expect(c.body.data.importedRows[0].orderId).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(c.body.data.importedRows[0].scanId).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    expect(c.body.data.importedRows[1].scanId).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    expect(await count()).toBe(2);
  });

  it('flags a missing Name', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['EVENT-9', '', null, null, null, null]]));
    expect(p.body.data.invalidRows[0]).toMatchObject({ rowNumber: 2, orderId: 'EVENT-9', errors: ['Name is required'] });
    expect(p.body.data.validCount).toBe(0);
  });

  it('stores missing optional values as NULL', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['EVENT-1', 'Only Name', null, null, null, null]]));
    await confirm(p.body.data.importId);
    const [a] = await db.select().from(attendees);
    expect(a).toMatchObject({ company: null, contactNo: null, registrationType: null, email: null });
  });

  it('works when optional columns are absent entirely and ignores extra columns in any order', async () => {
    const buf = await makeXlsx([['Junk', 'name', 'Order ID', 'Seat', 'Registration Type'], ['x', 'Zed', 'EVENT-5', '12A', 'Speaker']]);
    const p = await upload(at, buf);
    expect(p.body.data.validCount).toBe(1);
    await confirm(p.body.data.importId);
    const [a] = await db.select().from(attendees);
    expect(a).toMatchObject({ orderId: 'EVENT-5', name: 'Zed', registrationType: 'Speaker', company: null });
    expect(Object.keys(a)).not.toContain('seat');
  });

  it('rejects a file missing a required column', async () => {
    const r = await upload(at, await makeXlsx([['Order ID', 'Company'], ['A-1', 'B']]));
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('MISSING_COLUMNS');
  });

  it('accepts a file without an Order ID column', async () => {
    const p = await upload(at, await makeXlsx([['Name', 'Company'], ['A', 'Acme']]));
    expect(p.status).toBe(200);
    expect(p.body.data.validCount).toBe(1);
    const c = await confirm(p.body.data.importId);
    expect(c.body.data.importedRows[0]).toMatchObject({ rowNumber: 2, name: 'A' });
    expect(c.body.data.importedRows[0].orderId).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });

  it('detects duplicate Order IDs inside the file (all occurrences are rejected, nothing guessed)', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['DUP-1', 'A'], ['UNIQ-1', 'B'], ['DUP-1', 'C']]));
    expect(p.body.data.invalidRows.map((x: { rowNumber: number }) => x.rowNumber)).toEqual([2, 4]);
    expect(p.body.data.invalidRows[0].errors[0]).toMatch(/Duplicate Order ID in file \(also on row 4\)/);
    await confirm(p.body.data.importId);
    expect((await db.select().from(attendees)).map((a) => a.orderId)).toEqual(['UNIQ-1']);
  });

  it('detects Order IDs already in the database and never overwrites them', async () => {
    await makeAttendee('EVENT-1', { name: 'Original Name' });
    const p = await upload(at, await makeXlsx([HEADER, ['EVENT-1', 'Changed Name'], ['EVENT-2', 'New Person']]));
    expect(p.body.data).toMatchObject({ validCount: 1, existingCount: 1, invalidCount: 0 });
    expect(p.body.data.existingRows[0].orderId).toBe('EVENT-1');
    const c = await confirm(p.body.data.importId);
    expect(c.body.data).toMatchObject({ imported: 1, skipped: 1, failed: 0 });
    const rows = await db.select().from(attendees);
    expect(rows.find((a) => a.orderId === 'EVENT-1')?.name).toBe('Original Name');
  });

  it('preserves leading zeros in Order IDs and contact numbers (text cells)', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['000123', 'Zero', null, '0098765432', null, null]]));
    await confirm(p.body.data.importId);
    const [a] = await db.select().from(attendees);
    expect(a.orderId).toBe('000123');
    expect(a.contactNo).toBe('0098765432');
  });

  it('preserves leading zeros when Excel holds the Order ID as a number formatted 00000', async () => {
    const p = await upload(at, await makeXlsx([HEADER, [125, 'Fmt']], { numFmt: { col: 1, fmt: '00000' } }));
    await confirm(p.body.data.importId);
    expect((await db.select().from(attendees))[0].orderId).toBe('00125');
  });

  it('stores numeric contact numbers as strings', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'Num', null, 9876543210, null, null]]));
    await confirm(p.body.data.importId);
    const [a] = await db.select().from(attendees);
    expect(typeof a.contactNo).toBe('string');
    expect(a.contactNo).toBe('9876543210');
  });

  it('rejects malformed email values row-by-row', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'Bad', null, null, null, 'not-an-email']]));
    expect(p.body.data.invalidRows[0].errors[0]).toMatch(/not a valid email/);
  });

  it('rejects invalid meal preferences row-by-row', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'Bad meal', null, null, null, null, 'Pescatarian']]));
    expect(p.body.data.invalidRows[0].errors[0]).toMatch(/Meal Preference.*Veg or Non-Veg/);
  });

  it('retrying the confirmation does not create duplicates and returns the same result', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'A'], ['K-2', 'B']]));
    const first = await confirm(p.body.data.importId);
    const second = await confirm(p.body.data.importId);
    expect(first.body.data.imported).toBe(2);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ imported: 2, alreadyConfirmed: true });
    expect(await count()).toBe(2);
  });

  it('concurrent confirmations insert each row exactly once', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'A'], ['K-2', 'B'], ['K-3', 'C']]));
    const rs = await Promise.all([confirm(p.body.data.importId), confirm(p.body.data.importId), confirm(p.body.data.importId)]);
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.data.alreadyConfirmed === false)).toHaveLength(1);
    expect(await count()).toBe(3);
  });

  it('an Order ID added between preview and confirm is skipped, not overwritten', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'From Excel']]));
    await makeAttendee('K-1', { name: 'Added Manually' });
    const c = await confirm(p.body.data.importId);
    expect(c.body.data).toMatchObject({ imported: 0, skipped: 1 });
    expect((await db.select().from(attendees))[0].name).toBe('Added Manually');
  });

  it('rejects an expired or unknown import reference', async () => {
    expect((await confirm('00000000-0000-4000-8000-000000000000')).status).toBe(404);
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'A']]));
    await db.update(importPreviews).set({ expiresAt: new Date(Date.now() - 1000) });
    const c = await confirm(p.body.data.importId);
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe('IMPORT_EXPIRED');
    expect(await count()).toBe(0);
  });

  it('requires explicit confirmation', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'A']]));
    const r = await asAdmin(at).post('/api/v1/admin/attendees/import/confirm').send({ importId: p.body.data.importId });
    expect(r.status).toBe(422);
    expect(await count()).toBe(0);
  });

  it('validates file type, content and presence; requires admin', async () => {
    expect((await upload(at, Buffer.from('a,b\n1,2'), undefined, 'x.txt')).status).toBe(400);
    expect((await upload(at, Buffer.from('a,b\n1,2'), undefined, 'x.csv')).status).toBe(422);
    expect((await upload(at, Buffer.from('this is not a zip file at all'))).status).toBe(400);
    expect((await asAdmin(at).post('/api/v1/admin/attendees/import/preview')).body.error.code).toBe('FILE_REQUIRED');
    const noAuth = await api().post('/api/v1/admin/attendees/import/preview');
    expect(noAuth.status).toBe(401);
  });

  it('skips fully blank rows without counting them', async () => {
    const p = await upload(at, await makeXlsx([HEADER, ['K-1', 'A'], [], [null, null], ['K-2', 'B']]));
    expect(p.body.data).toMatchObject({ totalRows: 2, validCount: 2 });
  });
});
