import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { db, type Tx } from '../../config/database';
import { env } from '../../config/env';
import { attendeeFieldDefinitions, attendeeImports, attendees, eventOrderIds, events, importPreviews } from '../../db/schema';
import { badRequest, conflict, notFound, unprocessable } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { getEvent } from '../events/event.service';
import { recordEventAudit, type AdminActor } from './event-audit.service';
import { isFieldValueValid } from './attendee-validation.service';
import { generateScanId } from '../../utils/scan-id';
import { generateAndAssignOrderIds } from './order-id.service';

export interface ImportRow {
  rowNumber: number; eventId: string;
  orderId: string | null; name: string; company: string | null; contactNo: string | null; registrationType: string | null; email: string | null; mealPreference: 'VEG' | 'NON_VEG' | null;
  customValues?: Record<string, unknown>;
}
type ImportRowWithOrderId = Omit<ImportRow, 'orderId'> & { orderId: string };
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
  const hasFullName = colOf.firstName !== undefined || colOf.lastName !== undefined;
  if (hasFullName) {
    if (colOf.firstName === undefined) missing.push('First Name');
    if (colOf.lastName === undefined) missing.push('Last Name');
  } else if (colOf.name === undefined) {
    missing.push('Name');
  }
  if (missing.length) {
    throw unprocessable(`Missing required column(s): ${missing.join(', ')}`, 'MISSING_COLUMNS',
      { expected: ['First Name', 'Last Name', 'Name'] });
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

const normalizeHeader = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  function parseFieldCell(type: string, value: string, options: string[] | null): unknown {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (type === 'STRING') return trimmed;
    if (type === 'EMAIL') return trimmed.replace(/^mailto:/i, '');
    if (type === 'NUMBER') {
      const number = Number(trimmed);
      return Number.isFinite(number) ? number : trimmed;
    }
    if (type === 'BOOLEAN') {
      const normalized = trimmed.toLowerCase();
      if (['true', 'yes', '1'].includes(normalized)) return true;
      if (['false', 'no', '0'].includes(normalized)) return false;
      return trimmed;
    }
    if (type === 'DATE') return trimmed;
    if (type === 'SELECT') {
      return options?.find((option) => option.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
    }
    if (type === 'MULTI_SELECT') {
      return trimmed.split(/[;,|]/).map((part) =>
        options?.find((option) => option.toLowerCase() === part.trim().toLowerCase()) ?? part.trim());
    }
    return trimmed;
  }

  async function loadImportWorkbook(file: { buffer: Buffer; originalname: string }) {
    const workbook = new ExcelJS.Workbook();
    try {
      if (/\.csv$/i.test(file.originalname)) {
        await workbook.csv.read(Readable.from([file.buffer]));
      } else {
        await workbook.xlsx.load(file.buffer as unknown as ExcelJS.Buffer);
      }
    } catch {
      throw unprocessable('The file could not be read as an XLSX or CSV file', 'INVALID_IMPORT_FILE');
    }
    const worksheet = workbook.worksheets[0];
    if (!worksheet) throw unprocessable('The file contains no worksheets or rows', 'INVALID_IMPORT_FILE');
    if (worksheet.rowCount - 1 > env.MAX_IMPORT_ROWS) {
      throw unprocessable(`Too many rows (max ${env.MAX_IMPORT_ROWS})`, 'TOO_MANY_ROWS');
    }
    return worksheet;
  }

  async function insertImportRows(tx: Tx, eventId: string, rows: ImportRowWithOrderId[]): Promise<Map<string, string>> {
    const insertedScanIds = new Map<string, string>();
    let pending = rows;
    for (let attempt = 0; pending.length > 0 && attempt < 10; attempt++) {
      const assignedIds = new Set<string>();
      const prepared = pending.map((row) => {
        let scanId = generateScanId();
        while (assignedIds.has(scanId)) scanId = generateScanId();
        assignedIds.add(scanId);
        return { row, scanId };
      });
      const inserted = await tx.insert(attendees).values(prepared.map(({ row, scanId }) => ({
        eventId, scanId, orderId: row.orderId, name: row.name,
        company: row.customValues?.company as string | null ?? row.company,
        contactNo: row.customValues?.contact_no as string | null ?? row.contactNo,
        registrationType: row.customValues?.registration_type as string | null ?? row.registrationType,
        email: row.customValues?.email as string | null ?? row.email,
        mealPreference: row.customValues?.meal_preference as string | null ?? row.mealPreference,
        customValues: row.customValues ?? {
          company: row.company, contact_no: row.contactNo, registration_type: row.registrationType,
          email: row.email, meal_preference: row.mealPreference,
        },
      }))).onConflictDoNothing().returning({ orderId: attendees.orderId, scanId: attendees.scanId });
      inserted.forEach(({ orderId, scanId }) => insertedScanIds.set(orderId, scanId));
      const insertedThisAttempt = new Set(inserted.map(({ orderId }) => orderId));
      const missing = prepared.filter(({ row }) => !insertedThisAttempt.has(row.orderId));
      if (!missing.length) {
        pending = [];
        break;
      }

      const [scanConflicts, orderConflicts] = await Promise.all([
        tx.select({ scanId: attendees.scanId }).from(attendees)
          .where(inArray(attendees.scanId, missing.map(({ scanId }) => scanId))),
        tx.select({ orderId: attendees.orderId }).from(attendees)
          .where(and(eq(attendees.eventId, eventId), inArray(attendees.orderId, missing.map(({ row }) => row.orderId)))),
      ]);
      const collidedScanIds = new Set(scanConflicts.map(({ scanId }) => scanId));
      const collidedOrderIds = new Set(orderConflicts.map(({ orderId }) => orderId));
      pending = missing.filter(({ row, scanId }) => {
        if (collidedScanIds.has(scanId)) return true;
        if (collidedOrderIds.has(row.orderId)) return false;
        throw new Error('Attendee import insert was skipped without a Scan ID or Order ID conflict');
      }).map(({ row }) => row);
    }
    if (pending.length) {
      throw new Error('Could not generate unique Scan IDs for imported attendees');
    }
    return insertedScanIds;
  }

  export async function previewEventImport(
    file: { buffer: Buffer; originalname: string },
    eventId: string,
    actor: AdminActor,
    manualMapping: Record<string, string> = {},
  ) {
    const [event] = await db.select().from(events).where(eq(events.id, eventId));
    if (!event) throw notFound('Event');
    const fields = await db.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));
    const worksheet = await loadImportWorkbook(file);
    const headers: { text: string; normalized: string; column: number }[] = [];
    worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, column) => {
      const text = cellText(cell);
      headers.push({ text, normalized: normalizeHeader(text), column });
    });
    if (!headers.length) throw unprocessable('The file has no header row', 'MISSING_COLUMNS');

    const targets = [
      { key: 'order_id', aliases: event.orderIdExcelAliases.map(normalizeHeader), required: false },
      { key: 'name', aliases: event.nameExcelAliases.map(normalizeHeader), required: true },
      ...fields.map((field) => ({
        key: field.fieldKey,
        aliases: [field.fieldKey, field.fieldName, ...field.excelAliases].map(normalizeHeader),
        required: field.isRequired,
      })),
    ];
    const targetKeys = new Set(targets.map((target) => target.key));
    const unknownTargets = Object.keys(manualMapping).filter((key) => !targetKeys.has(key));
    if (unknownTargets.length) {
      throw unprocessable('Mapping references unknown attendee fields', 'INVALID_COLUMN_MAPPING', { unknownTargets });
    }

    const proposedMapping: Record<string, string> = {};
    const mappingErrors: string[] = [];
    const usedColumns = new Map<number, string>();
    for (const target of targets) {
      const requestedHeader = manualMapping[target.key];
      const matches = requestedHeader
        ? headers.filter((header) => header.normalized === normalizeHeader(requestedHeader))
        : headers.filter((header) => target.aliases.includes(header.normalized));
      if (matches.length > 1) {
        mappingErrors.push(`Multiple source columns match "${target.key}"; choose one explicitly`);
        continue;
      }
      if (!matches.length) continue;
      const match = matches[0];
      const otherTarget = usedColumns.get(match.column);
      if (otherTarget) {
        mappingErrors.push(`Column "${match.text}" is mapped to both "${otherTarget}" and "${target.key}"`);
        continue;
      }
      usedColumns.set(match.column, target.key);
      proposedMapping[target.key] = match.text;
    }
    if (mappingErrors.length) {
      throw unprocessable('The spreadsheet mapping is ambiguous', 'AMBIGUOUS_COLUMN_MAPPING', {
        headers: headers.map((header) => header.text), proposedMapping, mappingErrors,
      });
    }

    const firstNameHeader = headers.find((header) => ['first name', 'given name'].includes(header.normalized));
    const lastNameHeader = headers.find((header) => ['last name', 'surname', 'family name'].includes(header.normalized));
    const fixedMissing = ['name'].filter((key) => !proposedMapping[key]);
    const canCombineName = Boolean(firstNameHeader && lastNameHeader);
    if (fixedMissing.includes('name') && canCombineName) {
      proposedMapping.first_name = firstNameHeader!.text;
      proposedMapping.last_name = lastNameHeader!.text;
      fixedMissing.splice(fixedMissing.indexOf('name'), 1);
    }
    if (fixedMissing.length) {
      throw unprocessable(`Missing required column(s): ${fixedMissing.map((key) => key === 'order_id' ? 'Order ID' : 'Name').join(', ')}`,
        'MISSING_COLUMNS', { expected: ['Name'], headers: headers.map((header) => header.text), proposedMapping });
    }

    const columnFor = (headerName: string | undefined) =>
      headerName === undefined ? undefined : headers.find((header) => header.text === headerName)?.column;
    const orderColumn = columnFor(proposedMapping.order_id);
    const nameColumn = columnFor(proposedMapping.name);
    const firstColumn = columnFor(proposedMapping.first_name);
    const lastColumn = columnFor(proposedMapping.last_name);
    const fieldColumns = new Map(fields.map((field) => [field.fieldKey, columnFor(proposedMapping[field.fieldKey])]));
    const rows: ImportRow[] = [];
    const invalidRows: RowIssue[] = [];
    let totalRows = 0;
    for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber++) {
      const row = worksheet.getRow(rowNumber);
      const orderId = orderColumn === undefined ? '' : cellText(row.getCell(orderColumn));
      const name = nameColumn !== undefined
        ? cellText(row.getCell(nameColumn))
        : `${firstColumn ? cellText(row.getCell(firstColumn)) : ''} ${lastColumn ? cellText(row.getCell(lastColumn)) : ''}`.trim();
      const customValues: Record<string, unknown> = {};
      const errors: string[] = [];
      if (!name) errors.push('Name is required');
      if (orderId.length > 100) errors.push('Order ID exceeds 100 characters');
      if (name.length > 255) errors.push('Name exceeds 255 characters');
      if (orderId && CONTROL_RE.test(orderId)) errors.push('Order ID contains control characters');
      for (const field of fields) {
        const column = fieldColumns.get(field.fieldKey);
        const cell = column ? row.getCell(column) : undefined;
        const rawValue = cell?.value instanceof Date
          ? cell.value.toISOString().slice(0, 10)
          : cell ? cellText(cell) : '';
        let value = parseFieldCell(field.dataType, rawValue, field.options);
        if (value === undefined) value = field.defaultValue ?? undefined;
        if (field.isRequired && (value === undefined || value === null || value === '')) {
          errors.push(`${field.fieldName} is required`);
        } else if (!isFieldValueValid(field.dataType, value, field.options)) {
          errors.push(`${field.fieldName} has an invalid ${field.dataType.toLowerCase()} value`);
        }
        if (value !== undefined) customValues[field.fieldKey] = value;
      }
      if (!orderId && !name && Object.keys(customValues).length === 0) continue;
      totalRows++;
      if (errors.length) {
        invalidRows.push({ rowNumber, orderId: orderId || null, errors });
        continue;
      }
      rows.push({
        rowNumber, eventId, orderId: orderId || null, name,
        company: typeof customValues.company === 'string' ? customValues.company : null,
        contactNo: typeof customValues.contact_no === 'string' ? customValues.contact_no : null,
        registrationType: typeof customValues.registration_type === 'string' ? customValues.registration_type : null,
        email: typeof customValues.email === 'string' ? customValues.email : null,
        mealPreference: customValues.meal_preference === 'VEG' || customValues.meal_preference === 'NON_VEG' ? customValues.meal_preference : null,
        customValues,
      });
    }

    const duplicateRows = new Map<string, number[]>();
    for (const row of rows) {
      if (row.orderId) duplicateRows.set(row.orderId, [...(duplicateRows.get(row.orderId) ?? []), row.rowNumber]);
    }
    const duplicateOrderIds = new Set([...duplicateRows].filter(([, numbers]) => numbers.length > 1).map(([id]) => id));
    for (const id of duplicateOrderIds) {
      const numbers = duplicateRows.get(id)!;
      for (const number of numbers) invalidRows.push({
        rowNumber: number, orderId: id,
        errors: [`Duplicate Order ID in file (also on row ${numbers.filter((n) => n !== number).join(', ')})`],
      });
    }
    const candidates = rows.filter((row) => !row.orderId || !duplicateOrderIds.has(row.orderId));
    const rowsWithOrderIds = candidates.filter((row): row is ImportRowWithOrderId => row.orderId !== null);
    const existingIds = new Set<string>();
    for (let index = 0; index < rowsWithOrderIds.length; index += 1000) {
      const ids = rowsWithOrderIds.slice(index, index + 1000).map((row) => row.orderId);
      const found = await db.select({ orderId: eventOrderIds.orderId }).from(eventOrderIds)
        .where(and(eq(eventOrderIds.eventId, eventId), inArray(eventOrderIds.orderId, ids), ne(eventOrderIds.state, 'RESERVED')));
      found.forEach(({ orderId }) => existingIds.add(orderId));
    }
    const valid = candidates.filter((row) => !row.orderId || !existingIds.has(row.orderId));
    const existingRows = rowsWithOrderIds.filter((row) => existingIds.has(row.orderId))
      .map((row) => ({ rowNumber: row.rowNumber, orderId: row.orderId, name: row.name, reason: 'Order ID is already assigned or void for this event' }));
    const summary = {
      totalRows, validCount: valid.length,
      existingCount: existingRows.length, invalidCount: invalidRows.length, invalidRows, existingRows,
    };
    const now = clock.now();
    const expiresAt = new Date(now.getTime() + env.IMPORT_PREVIEW_TTL_MINUTES * 60_000);
    const saved = await db.transaction(async (tx) => {
      const [history] = await tx.insert(attendeeImports).values({
        eventId, actorId: actor.id, actorIdentifier: actor.identifier, fileName: file.originalname.slice(0, 255),
        status: 'PREVIEWED', totalRows: summary.totalRows, failedRows: summary.invalidCount, skippedRows: summary.existingCount,
      }).returning({ id: attendeeImports.id });
      const [preview] = await tx.insert(importPreviews).values({
        eventId, schemaVersion: event.attendeeSchemaVersion, importHistoryId: history.id,
        fieldMapping: proposedMapping, actorIdentifier: actor.identifier,
        fileName: file.originalname.slice(0, 255), fileHash: crypto.createHash('sha256').update(file.buffer).digest('hex'),
        validRows: valid, summary, createdAt: now, expiresAt,
      }).returning({ id: importPreviews.id });
      await recordEventAudit(tx, eventId, actor, 'attendee_import.previewed', 'attendee_import', history.id,
        null, { totalRows: summary.totalRows, validRows: valid.length, mapping: proposedMapping });
      return preview;
    });
    const mappedColumns = new Set(Object.values(proposedMapping).map(normalizeHeader));
    const unmappedColumns = headers.filter((header) => !mappedColumns.has(header.normalized)).map((header) => header.text);
    return {
      importId: saved.id, fileName: file.originalname, expiresAt, ...summary, proposedMapping, unmappedColumns,
      validRows: valid.slice(0, 1000), validRowsTruncated: valid.length > 1000,
    };
  }
export async function previewImport(
  file: { buffer: Buffer; originalname: string },
  eventId?: string,
  actor?: AdminActor,
) {
  const event = eventId
    ? (await db.select().from(events).where(eq(events.id, eventId)))[0]
    : await getEvent();
  if (!event) throw notFound('Event');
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
      rowNumber: r.rowNumber, eventId: event.id, orderId: r.raw.orderId || null, name,
      company: r.raw.company || null, contactNo: r.raw.contactNo || null, registrationType: r.raw.registrationType || null,
      email: r.raw.email.replace(/^mailto:/i, '') || null,
      mealPreference: r.raw.mealPreference ? r.raw.mealPreference.trim().toUpperCase().replace(/[\s-]+/g, '_') as 'VEG' | 'NON_VEG' : null,
    });
  }

  const existingIds = new Set<string>();
  const rowsWithOrderIds = candidates.filter((row): row is ImportRowWithOrderId => row.orderId !== null);
  for (let i = 0; i < rowsWithOrderIds.length; i += 1000) {
    const chunk = rowsWithOrderIds.slice(i, i + 1000).map((c) => c.orderId);
    const found = await db.select({ orderId: eventOrderIds.orderId }).from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, event.id), inArray(eventOrderIds.orderId, chunk), ne(eventOrderIds.state, 'RESERVED')));
    found.forEach((f) => existingIds.add(f.orderId));
  }
  const valid = candidates.filter((c) => !c.orderId || !existingIds.has(c.orderId));
  const existing = rowsWithOrderIds.filter((c) => existingIds.has(c.orderId))
    .map((c) => ({ rowNumber: c.rowNumber, orderId: c.orderId, name: c.name, reason: 'Order ID already exists in the database; it will be skipped, not overwritten' }));

  const summary = {
    totalRows: parsed.rows.length, validCount: valid.length, existingCount: existing.length, invalidCount: invalid.length,
    invalidRows: invalid, existingRows: existing,
  };
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + env.IMPORT_PREVIEW_TTL_MINUTES * 60_000);
  const saved = await db.transaction(async (tx) => {
    const [history] = await tx.insert(attendeeImports).values({
      eventId: event.id, actorId: actor?.id ?? null, actorIdentifier: actor?.identifier ?? 'legacy-api',
      fileName: file.originalname.slice(0, 255), status: 'PREVIEWED', totalRows: summary.totalRows,
      failedRows: summary.invalidCount, skippedRows: summary.existingCount,
    }).returning({ id: attendeeImports.id });
    const [preview] = await tx.insert(importPreviews).values({
      eventId: event.id, schemaVersion: event.attendeeSchemaVersion, importHistoryId: history.id,
      actorIdentifier: actor?.identifier ?? 'legacy-api',
      fileName: file.originalname.slice(0, 255), fileHash: crypto.createHash('sha256').update(file.buffer).digest('hex'),
      validRows: valid, summary, createdAt: now, expiresAt,
    }).returning({ id: importPreviews.id });
    if (actor) await recordEventAudit(tx, event.id, actor, 'attendee_import.previewed', 'attendee_import', history.id,
      null, { totalRows: summary.totalRows, validRows: valid.length });
    return { importId: preview.id, historyId: history.id };
  });

  return { importId: saved.importId, fileName: file.originalname, expiresAt, ...summary, validRows: valid.slice(0, 1000), validRowsTruncated: valid.length > 1000 };
}

export async function confirmImport(importId: string, expectedEventId?: string, actor?: AdminActor) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(importPreviews).where(eq(importPreviews.id, importId)).for('update');
    if (!p) throw notFound('Import preview');
    if (expectedEventId && p.eventId !== expectedEventId) throw notFound('Import preview');
    // Idempotent: a retry (or double click) returns the stored result and inserts nothing.
    if (p.status === 'CONFIRMED') return { ...(p.result as object), alreadyConfirmed: true };
    const now = clock.now();
    if (p.expiresAt <= now) throw conflict('This import preview has expired. Upload the file again.', 'IMPORT_EXPIRED');
    if (!p.eventId || p.schemaVersion === null || !p.importHistoryId) {
      throw conflict('This legacy import preview cannot be confirmed; upload the file again.', 'IMPORT_SCHEMA_STALE');
    }
    const [event] = await tx.select().from(events).where(eq(events.id, p.eventId)).for('update');
    if (!event) throw notFound('Event');
    if (event.attendeeSchemaVersion !== p.schemaVersion) {
      throw conflict('The attendee schema changed. Upload the file again.', 'IMPORT_SCHEMA_STALE');
    }

    const rows = p.validRows as ImportRow[];
    const summary = p.summary as { totalRows: number; invalidRows: RowIssue[]; existingRows: { rowNumber: number; orderId: string; reason: string }[] };
    const insertedIds = new Set<string>();
    const importedRows: { rowNumber: number; name: string; orderId: string; scanId: string }[] = [];
    const skippedByRace: { rowNumber: number; orderId: string; name: string; reason: string }[] = [];
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const rowsWithOrderIds = chunk.filter((row): row is ImportRowWithOrderId => row.orderId !== null);
      const ids = rowsWithOrderIds.map((row) => row.orderId);
      const newClaims = ids.length ? await tx.insert(eventOrderIds).values(ids.map((orderId) => ({
        eventId: p.eventId!, orderId, state: 'ASSIGNED' as const,
      }))).onConflictDoNothing().returning({ orderId: eventOrderIds.orderId }) : [];
      const claimed = new Set(newClaims.map((r) => r.orderId));
      const reservedClaims = ids.length ? await tx.update(eventOrderIds).set({ state: 'ASSIGNED' })
        .where(and(eq(eventOrderIds.eventId, p.eventId), inArray(eventOrderIds.orderId, ids), eq(eventOrderIds.state, 'RESERVED')))
        .returning({ orderId: eventOrderIds.orderId }) : [];
      reservedClaims.forEach((r) => claimed.add(r.orderId));
      const generatedRows = chunk.filter((row) => row.orderId === null);
      const generatedIds = await generateAndAssignOrderIds(tx, p.eventId, generatedRows.length);
      const generatedRowNumbers = new Set(generatedRows.map((row) => row.rowNumber));
      const generatedByRowNumber = new Map<number, string>();
      generatedRows.forEach((row, index) => {
        const orderId = generatedIds[index];
        if (!orderId) throw new Error('Generated Order ID was not returned for an imported attendee');
        generatedByRowNumber.set(row.rowNumber, orderId);
      });
      const assignedChunk: ImportRowWithOrderId[] = chunk.map((row) => {
        const orderId = row.orderId ?? generatedByRowNumber.get(row.rowNumber);
        if (!orderId) throw new Error('Imported attendee is missing its Order ID');
        return { ...row, orderId };
      });
      const claimable = assignedChunk.filter((row) =>
        generatedRowNumbers.has(row.rowNumber) || claimed.has(row.orderId));
      if (claimable.length) {
        const inserted = await insertImportRows(tx, p.eventId!, claimable);
        inserted.forEach((_, orderId) => insertedIds.add(orderId));
        for (const row of claimable) {
          const scanId = inserted.get(row.orderId);
          if (scanId) importedRows.push({
            rowNumber: row.rowNumber, name: row.name, orderId: row.orderId, scanId,
          });
        }
      }
      for (const row of assignedChunk) {
        if (!insertedIds.has(row.orderId)) {
          skippedByRace.push({ rowNumber: row.rowNumber, orderId: row.orderId, name: row.name, reason: 'Order ID became unavailable after the preview; skipped' });
        }
      }
    }
    // Order IDs that appeared after the preview was taken are skipped, never overwritten.
    const result = {
      totalRows: summary.totalRows,
      imported: insertedIds.size,
      importedRows,
      skipped: summary.existingRows.length + skippedByRace.length,
      failed: summary.invalidRows.length,
      errors: summary.invalidRows,
      skippedRows: [...summary.existingRows, ...skippedByRace],
      alreadyConfirmed: false,
    };
    await tx.update(importPreviews).set({ status: 'CONFIRMED', confirmedAt: now, result }).where(eq(importPreviews.id, importId));
    await tx.update(attendeeImports).set({
      status: 'CONFIRMED', importedRows: insertedIds.size,
      failedRows: summary.invalidRows.length, skippedRows: summary.existingRows.length + skippedByRace.length,
      completedAt: now,
    }).where(eq(attendeeImports.id, p.importHistoryId!));
    if (actor || p.actorIdentifier) await recordEventAudit(tx, p.eventId, actor ?? {
      id: null, identifier: p.actorIdentifier!,
    }, 'attendee_import.confirmed', 'attendee_import', p.importHistoryId,
    null, { imported: insertedIds.size, failed: summary.invalidRows.length, skipped: summary.existingRows.length + skippedByRace.length });
    return result;
  });
}

export async function listImportHistory(eventId: string) {
  return db.select().from(attendeeImports).where(eq(attendeeImports.eventId, eventId))
    .orderBy(attendeeImports.createdAt);
}

export function assertSupportedImportFile(buf: Buffer, fileName: string) {
  if (/\.xlsx$/i.test(fileName)) return assertXlsxMagic(buf);
  if (/\.csv$/i.test(fileName)) {
    if (!buf.length || buf.includes(0)) throw badRequest('CSV content is invalid', 'INVALID_FILE_TYPE');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw badRequest('CSV must use UTF-8 text encoding', 'INVALID_FILE_TYPE');
    }
    return;
  }
  throw badRequest('Only .xlsx and .csv files are accepted', 'INVALID_FILE_TYPE');
}

export function assertXlsxMagic(buf: Buffer) {
  // .xlsx is a ZIP container: must start with PK\x03\x04
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    throw badRequest('File content is not a valid .xlsx workbook', 'INVALID_FILE_TYPE');
  }
}
