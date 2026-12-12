import { and, asc, count, desc, eq, ilike, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import {
  attendeeFieldDefinitions, attendees, checkinAttempts, entries, events,
  type Attendee, type AttendeeFieldDefinition,
} from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';
import { isUniqueViolation } from '../../utils/db-errors';
import { claimOrderId, generateAndAssignOrderIds } from './order-id.service';
import { offsetOf, pageResult } from '../../utils/pagination';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent, getEventById } from '../events/event.service';
import { isFieldValueValid, validateAttendeeValues } from './attendee-validation.service';
import { insertAttendeeWithGeneratedScanId } from './scan-id.service';
import { recordEventAudit, type AdminActor } from './event-audit.service';

export const toAttendeeDto = (a: Attendee, extra: Record<string, unknown> = {}) => ({
  id: a.id, eventId: a.eventId, orderId: a.orderId, scanId: a.scanId, name: a.name, customValues: a.customValues,
  archivedAt: a.archivedAt, company: a.company, contactNo: a.contactNo,
  registrationType: a.registrationType, email: a.email, mealPreference: a.mealPreference,
  createdAt: a.createdAt, updatedAt: a.updatedAt, ...extra,
});

const like = (s: string) => `%${s.replace(/[%_\\]/g, '\\$&')}%`;
const entryCountSql = sql<number>`(SELECT count(*)::int FROM entries e WHERE e.attendee_id = ${attendees.id})`;
const activeOnly = isNull(attendees.archivedAt);
const staticValue = (values: Record<string, unknown>, ...keys: string[]) => {
  for (const key of keys) {
    const value = values[key];
    if (typeof value === 'string') return value;
  }
  return null;
};

function parseFieldFilters(value: string | undefined): [string, unknown][] {
  if (value === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw unprocessable('fieldFilters must be a JSON object', 'INVALID_ATTENDEE_FILTERS');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw unprocessable('fieldFilters must be a JSON object', 'INVALID_ATTENDEE_FILTERS');
  }
  const filters = Object.entries(parsed as Record<string, unknown>);
  if (filters.length === 0 || filters.length > 10) {
    throw unprocessable('fieldFilters must contain between 1 and 10 fields', 'INVALID_ATTENDEE_FILTERS');
  }
  return filters;
}

function dynamicSortExpression(field: AttendeeFieldDefinition) {
  if (field.dataType === 'MULTI_SELECT') {
    return sql`${attendees.customValues} -> ${field.fieldKey} ->> 0`;
  }
  const value = sql`(${attendees.customValues} ->> ${field.fieldKey})`;
  if (field.dataType === 'NUMBER') return sql`NULLIF(${value}, '')::numeric`;
  if (field.dataType === 'DATE') return sql`NULLIF(${value}, '')::date`;
  if (field.dataType === 'BOOLEAN') return sql`NULLIF(${value}, '')::boolean`;
  return value;
}

export async function listAttendees(q: {
  page: number; pageSize: number; q?: string; orderId?: string; scanId?: string; name?: string; contactNo?: string; registrationType?: string;
  sortBy?: 'orderId' | 'name' | 'company' | 'registrationType' | 'createdAt'; includeArchived?: boolean;
  sortField?: string; fieldFilters?: string; sortOrder: 'asc' | 'desc';
}, eventId?: string) {
  const resolvedEventId = eventId ?? (await getEvent()).id;
  const conds = [eq(attendees.eventId, resolvedEventId)];
  if (!q.includeArchived) conds.push(activeOnly);
  if (q.q) {
    const search = or(
      ilike(attendees.orderId, like(q.q)),
      ilike(attendees.scanId, like(q.q)),
      ilike(attendees.name, like(q.q)),
      ilike(attendees.contactNo, like(q.q)),
    );
    if (search) conds.push(search);
  }
  if (q.orderId) conds.push(ilike(attendees.orderId, like(q.orderId)));
  if (q.scanId) conds.push(ilike(attendees.scanId, like(q.scanId)));
  if (q.name) conds.push(ilike(attendees.name, like(q.name)));
  if (q.contactNo) conds.push(ilike(attendees.contactNo, like(q.contactNo)));
  if (q.registrationType) conds.push(ilike(attendees.registrationType, like(q.registrationType)));

  const fieldFilters = parseFieldFilters(eventId ? q.fieldFilters : undefined);
  const dynamicFields = eventId && (fieldFilters.length > 0 || q.sortField)
    ? await db.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)))
    : [];
  const fieldByKey = new Map(dynamicFields.map((field) => [field.fieldKey, field]));
  for (const [fieldKey, filterValue] of fieldFilters) {
    const field = fieldByKey.get(fieldKey);
    if (!field) throw unprocessable(`Unknown or archived attendee field "${fieldKey}"`, 'UNKNOWN_ATTENDEE_FIELD');
    const validationValue = field.dataType === 'MULTI_SELECT' ? [filterValue] : filterValue;
    if (filterValue === null || !isFieldValueValid(field.dataType, validationValue, field.options)) {
      throw unprocessable(`Invalid filter value for attendee field "${fieldKey}"`, 'INVALID_ATTENDEE_FILTER_VALUE');
    }
    const storedValue = field.dataType === 'MULTI_SELECT' ? [filterValue] : filterValue;
    conds.push(sql`${attendees.customValues} @> ${JSON.stringify({ [fieldKey]: storedValue })}::jsonb`);
  }

  const where = conds.length ? and(...conds) : undefined;
  const sortField = q.sortField ? fieldByKey.get(q.sortField) : undefined;
  if (q.sortField && !sortField) {
    throw unprocessable(`Unknown or archived attendee field "${q.sortField}"`, 'UNKNOWN_ATTENDEE_FIELD');
  }
  const sortBy = q.sortBy ?? 'createdAt';
  const col = sortField ? dynamicSortExpression(sortField)
    : { orderId: attendees.orderId, name: attendees.name, company: attendees.company, registrationType: attendees.registrationType, createdAt: attendees.createdAt }[sortBy];
  const [rows, [{ total }]] = await Promise.all([
    db.select({ a: attendees, entryCount: entryCountSql }).from(attendees).where(where)
      .orderBy(q.sortOrder === 'asc' ? asc(col) : desc(col), asc(attendees.orderId))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(attendees).where(where),
  ]);
  return pageResult(rows.map((r) => toAttendeeDto(r.a, { entryCount: r.entryCount })), total, q.page, q.pageSize);
}

async function getOr404(id: string, eventId?: string) {
  const resolvedEventId = eventId ?? (await getEvent()).id;
  const [a] = await db.select().from(attendees)
    .where(and(eq(attendees.id, id), eq(attendees.eventId, resolvedEventId), activeOnly));
  if (!a) throw notFound('Attendee');
  return a;
}

export async function getAttendeeDetails(id: string, eventId?: string) {
  const a = await getOr404(id, eventId);
  const tz = (await getEventById(a.eventId)).timezone;
  const [[stats], recent] = await Promise.all([
    db.select({
      totalEntries: count(),
      firstEntryAt: sql<Date | null>`min(${entries.scannedAt})`,
      lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
    }).from(entries).where(eq(entries.attendeeId, id)),
    db.select().from(entries).where(eq(entries.attendeeId, id)).orderBy(desc(entries.scannedAt)).limit(20),
  ]);
  return toAttendeeDto(a, { entryStats: stats, recentEntries: recent.map((e) => entryDto(e, tz)) });
}

export interface EventAttendeeInput {
  orderId?: string;
  name: string;
  customValues?: Record<string, unknown>;
  company?: string | null;
  contactNo?: string | null;
  registrationType?: string | null;
  email?: string | null;
  mealPreference?: 'VEG' | 'NON_VEG' | null;
}

function legacyValues(input: EventAttendeeInput) {
  const values: Record<string, unknown> = { ...(input.customValues ?? {}) };
  const mappings = [
    ['company', input.company], ['contact_no', input.contactNo],
    ['registration_type', input.registrationType], ['email', input.email],
    ['meal_preference', input.mealPreference],
  ] as const;
  for (const [key, value] of mappings) if (value !== undefined) values[key] = value;
  return values;
}

const legacyFieldKeys = new Set(['company', 'contact_no', 'registration_type', 'email', 'meal_preference']);

export async function createEventAttendee(
  eventId: string,
  input: EventAttendeeInput,
  actor?: AdminActor,
  allowLegacyFields = false,
) {
  try {
    return await db.transaction(async (tx) => {
      await getEventById(eventId, tx);
      const fields = await tx.select().from(attendeeFieldDefinitions)
        .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));
      const submitted = legacyValues(input);
      const allowedKeys = allowLegacyFields
        ? new Set([...fields.map((field) => field.fieldKey), ...legacyFieldKeys])
        : new Set(fields.map((field) => field.fieldKey));
      const values = validateAttendeeValues(fields,
        Object.fromEntries(Object.entries(submitted).filter(([key]) => allowedKeys.has(key))),
        {},
        allowLegacyFields ? legacyFieldKeys : new Set());
      const generatedIds = input.orderId === undefined ? await generateAndAssignOrderIds(tx, eventId, 1) : [];
      const orderId = input.orderId ?? generatedIds[0];
      if (!orderId) throw new Error('Order ID generation did not return an ID');
      if (input.orderId !== undefined) await claimOrderId(tx, eventId, orderId);
      const a = await insertAttendeeWithGeneratedScanId(tx, {
        eventId, orderId, name: input.name, customValues: values,
        company: staticValue(values, 'company'),
        contactNo: staticValue(values, 'contact_no', 'phone', 'phone_number'),
        registrationType: staticValue(values, 'registration_type'),
        email: staticValue(values, 'email'),
        mealPreference: staticValue(values, 'meal_preference'),
      });
      if (actor) await recordEventAudit(tx, eventId, actor, 'attendee.created', 'attendee', a.id,
        null, { orderId: a.orderId });
      return toAttendeeDto(a);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(`Order ID "${input.orderId ?? 'generated ID'}" already exists`, 'DUPLICATE_ORDER_ID');
    throw err;
  }
}

export async function createAttendee(input: EventAttendeeInput) {
  return createEventAttendee((await getEvent()).id, input, undefined, true);
}

export async function updateEventAttendee(
  eventId: string,
  id: string,
  input: Partial<EventAttendeeInput>,
  actor?: AdminActor,
  allowLegacyFields = false,
) {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(attendees)
        .where(and(eq(attendees.id, id), eq(attendees.eventId, eventId), activeOnly)).for('update');
      if (!current) throw notFound('Attendee');
      const changedOrderId = input.orderId !== undefined && input.orderId !== current.orderId;
      if (changedOrderId) await claimOrderId(tx, eventId, input.orderId!);
      const fields = await tx.select().from(attendeeFieldDefinitions)
        .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));
      const customInput = legacyValues({
        orderId: input.orderId ?? current.orderId,
        name: input.name ?? current.name,
        company: input.company === undefined ? current.company : input.company,
        contactNo: input.contactNo === undefined ? current.contactNo : input.contactNo,
        registrationType: input.registrationType === undefined ? current.registrationType : input.registrationType,
        email: input.email === undefined ? current.email : input.email,
        mealPreference: input.mealPreference === undefined ? current.mealPreference as 'VEG' | 'NON_VEG' | null : input.mealPreference,
        customValues: input.customValues,
      });
      const allowedKeys = allowLegacyFields
        ? new Set([...fields.map((field) => field.fieldKey), ...legacyFieldKeys])
        : new Set(fields.map((field) => field.fieldKey));
      const values = validateAttendeeValues(fields,
        Object.fromEntries(Object.entries(customInput).filter(([key]) => allowedKeys.has(key))),
        current.customValues,
        allowLegacyFields ? legacyFieldKeys : new Set());
      const [a] = await tx.update(attendees).set({
        ...(input.orderId !== undefined ? { orderId: input.orderId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        customValues: values,
        company: staticValue(values, 'company'),
        contactNo: staticValue(values, 'contact_no', 'phone', 'phone_number'),
        registrationType: staticValue(values, 'registration_type'),
        email: staticValue(values, 'email'),
        mealPreference: staticValue(values, 'meal_preference'),
      }).where(eq(attendees.id, id)).returning();
      if (actor) await recordEventAudit(tx, eventId, actor, 'attendee.updated', 'attendee', id,
        { orderId: current.orderId }, { orderId: a.orderId });
      return toAttendeeDto(a);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(`Order ID "${input.orderId}" already exists`, 'DUPLICATE_ORDER_ID');
    throw err;
  }
}

export async function updateAttendee(id: string, input: Partial<EventAttendeeInput>) {
  const eventId = (await getEvent()).id;
  return updateEventAttendee(eventId, id, input, undefined, true);
}

export async function archiveEventAttendee(eventId: string, id: string, actor?: AdminActor) {
  return db.transaction(async (tx) => {
    const [a] = await tx.select().from(attendees)
      .where(and(eq(attendees.id, id), eq(attendees.eventId, eventId), activeOnly)).for('update');
    if (!a) throw notFound('Attendee');
    await tx.update(attendees).set({ archivedAt: new Date() })
      .where(and(eq(attendees.id, id), eq(attendees.eventId, eventId), activeOnly));
    if (actor) await recordEventAudit(tx, eventId, actor, 'attendee.archived', 'attendee', id,
      { orderId: a.orderId }, { archived: true });
    return { deleted: true, archived: true };
  });
}

export async function restoreEventAttendee(eventId: string, id: string, actor: AdminActor) {
  return db.transaction(async (tx) => {
    const [event] = await tx.select({ id: events.id }).from(events)
      .where(eq(events.id, eventId)).for('share');
    if (!event) throw notFound('Event');
    const [current] = await tx.select().from(attendees)
      .where(and(eq(attendees.id, id), eq(attendees.eventId, eventId))).for('update');
    if (!current) throw notFound('Attendee');
    if (current.archivedAt === null) {
      return { attendee: toAttendeeDto(current), restored: false };
    }

    const fields = await tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));
    const customValues = validateAttendeeValues(fields, {}, current.customValues);
    const [restored] = await tx.update(attendees).set({ archivedAt: null, customValues })
      .where(and(eq(attendees.id, id), eq(attendees.eventId, eventId))).returning();
    await recordEventAudit(tx, eventId, actor, 'attendee.restored', 'attendee', id,
      { orderId: current.orderId, archived: true }, { orderId: restored.orderId, archived: false });
    return { attendee: toAttendeeDto(restored), restored: true };
  });
}

export async function deleteAttendee(id: string, actor?: AdminActor) {
  return archiveEventAttendee((await getEvent()).id, id, actor);
}

export async function attendeeActivity(id: string, q: { page: number; pageSize: number }, eventId?: string) {
  const a = await getOr404(id, eventId);
  const tz = (await getEventById(a.eventId)).timezone;
  const [rows, [{ total }], rejected] = await Promise.all([
    db.select().from(entries).where(eq(entries.attendeeId, id)).orderBy(desc(entries.scannedAt)).limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(entries).where(eq(entries.attendeeId, id)),
    // Rejections never carry an attendee_id, so match their submitted identifiers.
    db.select().from(checkinAttempts)
      .where(and(eq(checkinAttempts.eventId, a.eventId),
        or(eq(checkinAttempts.submittedOrderId, a.orderId), eq(checkinAttempts.submittedScanId, a.scanId)),
        ne(checkinAttempts.status, 'ACCEPTED')))
      .orderBy(desc(checkinAttempts.attemptedAt)).limit(200),
  ]);
  return {
    attendee: toAttendeeDto(a),
    entries: pageResult(rows.map((e) => entryDto(e, tz)), total, q.page, q.pageSize),
    rejectedAttempts: rejected.map((r) => attemptDto(r, tz)),
  };
}
