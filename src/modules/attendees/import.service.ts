import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import { attendees, importPreviews } from '../../db/schema';
import { badRequest, conflict, notFound, unprocessable } from '../../utils/app-error';
import { clock } from '../../utils/clock';

export interface ImportRow {
  rowNumber: number;
  orderId: string; name: string; company: string | null; contactNo: string | null; registrationType: string | null; email: string | null; mealPreference: 'VEG' | 'NON_VEG' | null;
}
interface RowIssue { rowNumber: number; orderId: string | null; errors: string[] }

type Field = 'orderId' | 'name' | 'firstName' | 'lastName' | 'company' | 'contactNo' | 'registrationType' | 'email' | 'mealPreference';
// Exact supported headers (matched case-insensitively, whitespace-normalised). Everything else is ignored.
const HEADERS: Record<string, Field> = {
  'order id': 'orderId', 'name': 'name', 'first name': 'firstName', 'last name': 'lastName', 'company': 'company',
  'contact no.': 'contactNo', 'contact no': 'contactNo',
  'registration type': 'registrationType', 'email id': 'email', 'meal preference': 'mealPreference',
};
const MAX: Record<Field, number> = { orderId: 100, name: 255, firstName: 255, lastName: 255, company: 255, contactNo: 50, registrationType: 100, email: 255, mealPreference: 20 };
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Text exactly as Excel displays it (keeps text-typed "00125"; honours number formats like 00000). */
function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') {
    // Number stored with a zero-padding format (e.g. 00000): rebuild what Excel displays, so "00125" survives.
    const fmt = cell.numFmt;
    if (fmt && /^0+$/.test(fmt) && Number.isInteger(v) && v >= 0) return String(v).padStart(fmt.length, '0');
    return Number.isInteger(v) ? v.toLocaleString('fullwide', { useGrouping: false }) : String(v);
  }
  const t = typeof v === 'string' ? v : cell.text;
  return String(t ?? '').trim();
}

async function parseWorkbook(buffer: Buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw unprocessable('The file could not be read as an Excel (.xlsx) workbook', 'INVALID_EXCEL_FILE');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw unprocessable('The workbook contains no worksheets', 'INVALID_EXCEL_FILE');
  if (ws.rowCount - 1 > env.MAX_IMPORT_ROWS) {
    throw unprocessable(`Too many rows (max ${env.MAX_IMPORT_ROWS})`, 'TOO_MANY_ROWS');
  }

  const colOf: Partial<Record<Field, number>> = {};
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const f = HEADERS[norm(cellText(cell))];
    if (f && colOf[f] === undefined) colOf[f] = col; // first matching column wins; extras ignored
  });
  const missing: string[] = [];
  if (colOf.orderId === undefined) missing.push('Order ID');
  const hasFullName = colOf.firstName !== undefined || colOf.lastName !== undefined;
  if (hasFullName) {
    if (colOf.firstName === undefined) missing.push('First Name');
    if (colOf.lastName === undefined) missing.push('Last Name');
  } else if (colOf.name === undefined) {
    missing.push('Name');
  }
  if (missing.length) {
    throw unprocessable(`Missing required column(s): ${missing.join(', ')}`, 'MISSING_COLUMNS',
      { expected: ['Order ID', 'First Name', 'Last Name', 'Name', 'Company', 'Contact No.', 'Registration Type', 'Email Id', 'Meal Preference'] });
  }

  const rows: { rowNumber: number; raw: Record<Field, string> }[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const raw = {} as Record<Field, string>;
    for (const f of Object.keys(MAX) as Field[]) raw[f] = colOf[f] ? cellText(row.getCell(colOf[f]!)) : '';
    if (Object.values(raw).every((v) => v === '')) continue; // blank row
    rows.push({ rowNumber: r, raw });
  }
  return { rows, requiresNameParts: colOf.firstName !== undefined || colOf.lastName !== undefined };
}

function validateRow(raw: Record<Field, string>, requiresNameParts: boolean): string[] {
  const errors: string[] = [];
  if (!raw.orderId) errors.push('Order ID is required');
  if (requiresNameParts) {
    if (!raw.firstName) errors.push('First Name is required');
    if (!raw.lastName) errors.push('Last Name is required');
  } else if (!raw.name) {
    errors.push('Name is required');
  }
  (Object.keys(MAX) as Field[]).forEach((f) => { if (raw[f].length > MAX[f]) errors.push(`${f} exceeds ${MAX[f]} characters`); });
  if (raw.orderId && CONTROL_RE.test(raw.orderId)) errors.push('Order ID contains control characters');
  const email = raw.email.replace(/^mailto:/i, '');
  if (email && !EMAIL_RE.test(email)) errors.push(`Email Id "${raw.email}" is not a valid email address`);
  if (raw.mealPreference && !['VEG', 'NON_VEG'].includes(raw.mealPreference.trim().toUpperCase().replace(/[\s-]+/g, '_'))) {
    errors.push(`Meal Preference "${raw.mealPreference}" must be Veg or Non-Veg`);
  }
  return errors;
}

export async function previewImport(file: { buffer: Buffer; originalname: string }) {
  const parsed = await parseWorkbook(file.buffer);

  const idRows = new Map<string, number[]>();
  for (const r of parsed.rows) if (r.raw.orderId) idRows.set(r.raw.orderId, [...(idRows.get(r.raw.orderId) ?? []), r.rowNumber]);

  const invalid: RowIssue[] = [];
  const candidates: ImportRow[] = [];
  for (const r of parsed.rows) {
    const errors = validateRow(r.raw, parsed.requiresNameParts);
    const dups = r.raw.orderId ? idRows.get(r.raw.orderId)! : [];
    if (dups.length > 1) errors.push(`Duplicate Order ID in file (also on row ${dups.filter((n) => n !== r.rowNumber).join(', ')})`);
    if (errors.length) { invalid.push({ rowNumber: r.rowNumber, orderId: r.raw.orderId || null, errors }); continue; }
    const name = r.raw.firstName || r.raw.lastName ? `${r.raw.firstName} ${r.raw.lastName}`.trim() : r.raw.name;
    candidates.push({
      rowNumber: r.rowNumber, orderId: r.raw.orderId, name,
      company: r.raw.company || null, contactNo: r.raw.contactNo || null, registrationType: r.raw.registrationType || null,
      email: r.raw.email.replace(/^mailto:/i, '') || null,
      mealPreference: r.raw.mealPreference ? r.raw.mealPreference.trim().toUpperCase().replace(/[\s-]+/g, '_') as 'VEG' | 'NON_VEG' : null,
    });
  }

  const existingIds = new Set<string>();
  for (let i = 0; i < candidates.length; i += 1000) {
    const chunk = candidates.slice(i, i + 1000).map((c) => c.orderId);
    const found = await db.select({ orderId: attendees.orderId }).from(attendees).where(inArray(attendees.orderId, chunk));
    found.forEach((f) => existingIds.add(f.orderId));
  }
  const valid = candidates.filter((c) => !existingIds.has(c.orderId));
  const existing = candidates.filter((c) => existingIds.has(c.orderId))
    .map((c) => ({ rowNumber: c.rowNumber, orderId: c.orderId, name: c.name, reason: 'Order ID already exists in the database; it will be skipped, not overwritten' }));

  const summary = {
    totalRows: parsed.rows.length, validCount: valid.length, existingCount: existing.length, invalidCount: invalid.length,
    invalidRows: invalid, existingRows: existing,
  };
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + env.IMPORT_PREVIEW_TTL_MINUTES * 60_000);
  const [saved] = await db.insert(importPreviews).values({
    fileName: file.originalname.slice(0, 255), fileHash: crypto.createHash('sha256').update(file.buffer).digest('hex'),
    validRows: valid, summary, createdAt: now, expiresAt,
  }).returning({ id: importPreviews.id });

  return { importId: saved.id, fileName: file.originalname, expiresAt, ...summary, validRows: valid.slice(0, 1000), validRowsTruncated: valid.length > 1000 };
}

export async function confirmImport(importId: string) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(importPreviews).where(eq(importPreviews.id, importId)).for('update');
    if (!p) throw notFound('Import preview');
    // Idempotent: a retry (or double click) returns the stored result and inserts nothing.
    if (p.status === 'CONFIRMED') return { ...(p.result as object), alreadyConfirmed: true };
    const now = clock.now();
    if (p.expiresAt <= now) throw conflict('This import preview has expired. Upload the file again.', 'IMPORT_EXPIRED');

    const rows = p.validRows as ImportRow[];
    const summary = p.summary as { totalRows: number; invalidRows: RowIssue[]; existingRows: { rowNumber: number; orderId: string; reason: string }[] };
    const insertedIds = new Set<string>();
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const done = await tx.insert(attendees).values(chunk.map(({ rowNumber: _r, ...a }) => a))
        .onConflictDoNothing({ target: attendees.orderId }).returning({ orderId: attendees.orderId });
      done.forEach((d) => insertedIds.add(d.orderId));
    }
    // Order IDs that appeared after the preview was taken are skipped, never overwritten.
    const raced = rows.filter((r) => !insertedIds.has(r.orderId))
      .map((r) => ({ rowNumber: r.rowNumber, orderId: r.orderId, name: r.name, reason: 'Order ID was added after the preview; skipped' }));

    const result = {
      totalRows: summary.totalRows,
      imported: insertedIds.size,
      skipped: summary.existingRows.length + raced.length,
      failed: summary.invalidRows.length,
      errors: summary.invalidRows,
      skippedRows: [...summary.existingRows, ...raced],
      alreadyConfirmed: false,
    };
    await tx.update(importPreviews).set({ status: 'CONFIRMED', confirmedAt: now, result }).where(eq(importPreviews.id, importId));
    return result;
  });
}

export function assertXlsxMagic(buf: Buffer) {
  // .xlsx is a ZIP container: must start with PK\x03\x04
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw badRequest('File content is not a valid .xlsx workbook', 'INVALID_FILE_TYPE');
  }
}
