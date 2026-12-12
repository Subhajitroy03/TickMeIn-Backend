import { and, asc, eq } from 'drizzle-orm';
import { db, type Tx } from '../../config/database';
import {
  attendeeFieldDefinitions, attendees, events,
  type AttendeeFieldDataType, type AttendeeFieldDefinition,
} from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';
import { isUniqueViolation } from '../../utils/db-errors';
import type { AdminActor } from './event-audit.service';
import { recordEventAudit } from './event-audit.service';
import { isFieldValueValid, isRequiredFieldValueMissing } from './attendee-validation.service';

type FieldInput = {
  fieldKey: string;
  fieldName: string;
  dataType: AttendeeFieldDataType;
  isRequired: boolean;
  excelAliases: string[];
  options?: string[] | null;
  defaultValue?: unknown;
  displayOrder: number;
};

async function lockEvent(tx: Tx, eventId: string) {
  const [event] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
  if (!event) throw notFound('Event');
  return event;
}

function fieldDefinitionSnapshot(field: AttendeeFieldDefinition) {
  return {
    id: field.id, fieldKey: field.fieldKey, fieldName: field.fieldName, dataType: field.dataType,
    isRequired: field.isRequired, excelAliases: field.excelAliases, options: field.options,
    defaultValue: field.defaultValue, displayOrder: field.displayOrder, isActive: field.isActive,
  };
}

function fieldAuditSnapshot(field: AttendeeFieldDefinition) {
  return {
    id: field.id, fieldKey: field.fieldKey, fieldName: field.fieldName, dataType: field.dataType,
    isRequired: field.isRequired, excelAliasCount: field.excelAliases.length,
    optionCount: field.options?.length ?? 0, hasDefaultValue: field.defaultValue !== null,
    displayOrder: field.displayOrder, isActive: field.isActive,
  };
}

function isRestorableDefinition(field: AttendeeFieldDefinition): boolean {
  const selectable = field.dataType === 'SELECT' || field.dataType === 'MULTI_SELECT';
  const validAliases = Array.isArray(field.excelAliases) && field.excelAliases.length <= 30
    && field.excelAliases.every((alias) => typeof alias === 'string' && alias.length > 0
      && alias === alias.trim() && alias.length <= 120);
  const validOptions = selectable
    ? Array.isArray(field.options) && field.options.length > 0 && field.options.length <= 100
      && field.options.every((option) => typeof option === 'string' && option.length > 0
        && option === option.trim() && option.length <= 120)
      && new Set(field.options).size === field.options.length
    : field.options === null;
  return /^[a-z][a-z0-9_]{0,79}$/.test(field.fieldKey)
    && typeof field.fieldName === 'string' && field.fieldName.length > 0
    && field.fieldName === field.fieldName.trim() && field.fieldName.length <= 120
    && ['STRING', 'NUMBER', 'EMAIL', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT'].includes(field.dataType)
    && typeof field.isRequired === 'boolean'
    && validAliases
    && validOptions
    && Number.isInteger(field.displayOrder) && field.displayOrder >= 0 && field.displayOrder <= 10000
    && (field.defaultValue === null || isFieldValueValid(field.dataType, field.defaultValue, field.options));
}

function configAuditSnapshot(config: {
  orderIdConfig: Record<string, unknown>;
  codeFormat: 'BARCODE' | 'QR';
  orderIdExcelAliases: string[];
  nameExcelAliases: string[];
  attendeeSchemaVersion: number;
}) {
  return {
    orderIdConfig: config.orderIdConfig,
    codeFormat: config.codeFormat,
    orderIdExcelAliasCount: config.orderIdExcelAliases.length,
    nameExcelAliasCount: config.nameExcelAliases.length,
    attendeeSchemaVersion: config.attendeeSchemaVersion,
  };
}

export async function getAttendeeConfig(eventId: string) {
  const [event] = await db.select({
    id: events.id, orderIdConfig: events.orderIdConfig, codeFormat: events.codeFormat,
    attendeeSchemaVersion: events.attendeeSchemaVersion, orderIdExcelAliases: events.orderIdExcelAliases,
    nameExcelAliases: events.nameExcelAliases,
  }).from(events).where(eq(events.id, eventId));
  if (!event) throw notFound('Event');
  return event;
}

export async function updateAttendeeConfig(
  eventId: string,
  input: {
    orderIdConfig?: Record<string, unknown>;
    codeFormat?: 'BARCODE' | 'QR';
    orderIdExcelAliases?: string[];
    nameExcelAliases?: string[];
  },
  actor: AdminActor,
) {
  return db.transaction(async (tx) => {
    const event = await lockEvent(tx, eventId);
    const orderIdConfig = input.orderIdConfig ?? event.orderIdConfig;
    const codeFormat = input.codeFormat ?? event.codeFormat;
    const aliasesChanged = (input.orderIdExcelAliases !== undefined
      && JSON.stringify(input.orderIdExcelAliases) !== JSON.stringify(event.orderIdExcelAliases))
      || (input.nameExcelAliases !== undefined
        && JSON.stringify(input.nameExcelAliases) !== JSON.stringify(event.nameExcelAliases));
    const [updated] = await tx.update(events).set({
      orderIdConfig, codeFormat,
      ...(input.orderIdExcelAliases !== undefined ? { orderIdExcelAliases: input.orderIdExcelAliases } : {}),
      ...(input.nameExcelAliases !== undefined ? { nameExcelAliases: input.nameExcelAliases } : {}),
      ...(aliasesChanged ? { attendeeSchemaVersion: event.attendeeSchemaVersion + 1 } : {}),
    })
      .where(eq(events.id, eventId)).returning({
        id: events.id, orderIdConfig: events.orderIdConfig, codeFormat: events.codeFormat,
        attendeeSchemaVersion: events.attendeeSchemaVersion, orderIdExcelAliases: events.orderIdExcelAliases,
        nameExcelAliases: events.nameExcelAliases,
      });
    await recordEventAudit(tx, eventId, actor, 'attendee_config.updated', 'attendee_config', eventId,
      configAuditSnapshot(event),
      configAuditSnapshot({
        orderIdConfig: updated.orderIdConfig, codeFormat: updated.codeFormat,
        orderIdExcelAliases: updated.orderIdExcelAliases, nameExcelAliases: updated.nameExcelAliases,
        attendeeSchemaVersion: updated.attendeeSchemaVersion,
      }));
    return updated;
  });
}

export async function listAttendeeFields(eventId: string, includeArchived = false) {
  const conds = [eq(attendeeFieldDefinitions.eventId, eventId)];
  if (!includeArchived) conds.push(eq(attendeeFieldDefinitions.isActive, true));
  return db.select().from(attendeeFieldDefinitions).where(and(...conds))
    .orderBy(asc(attendeeFieldDefinitions.displayOrder), asc(attendeeFieldDefinitions.fieldKey));
}

export async function createAttendeeField(eventId: string, input: FieldInput, actor: AdminActor) {
  if (input.options && new Set(input.options).size !== input.options.length) {
    throw unprocessable('Select options must be unique', 'INVALID_FIELD_OPTIONS');
  }
  if (input.defaultValue !== undefined && !isFieldValueValid(input.dataType, input.defaultValue, input.options ?? null)) {
    throw unprocessable('Default value does not match the field definition', 'INVALID_FIELD_DEFAULT');
  }
  try {
    return await db.transaction(async (tx) => {
      const event = await lockEvent(tx, eventId);
      const [existing] = await tx.select({ id: attendeeFieldDefinitions.id }).from(attendeeFieldDefinitions)
        .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.fieldKey, input.fieldKey)));
      if (existing) throw conflict('Field key is already in use for this event', 'DUPLICATE_FIELD_KEY');
      const [field] = await tx.insert(attendeeFieldDefinitions).values({
        eventId, ...input, options: input.options ?? null, defaultValue: input.defaultValue ?? null,
      }).returning();
      await tx.update(events).set({ attendeeSchemaVersion: event.attendeeSchemaVersion + 1 }).where(eq(events.id, eventId));
      await recordEventAudit(tx, eventId, actor, 'attendee_field.created', 'attendee_field', field.id,
        null, fieldAuditSnapshot(field));
      return field;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict('Field key is already in use for this event', 'DUPLICATE_FIELD_KEY');
    throw error;
  }
}

export async function updateAttendeeField(
  eventId: string,
  fieldId: string,
  input: Partial<Omit<FieldInput, 'fieldKey'>>,
  actor: AdminActor,
) {
  return db.transaction(async (tx) => {
    const event = await lockEvent(tx, eventId);
    const [current] = await tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.id, fieldId)));
    if (!current) throw notFound('Attendee field');
    if (input.options && new Set(input.options).size !== input.options.length) {
      throw unprocessable('Select options must be unique', 'INVALID_FIELD_OPTIONS');
    }
    const next = { ...current, ...input };
    if (next.dataType !== 'SELECT' && next.dataType !== 'MULTI_SELECT') next.options = null;
    if (next.defaultValue !== null && !isFieldValueValid(next.dataType, next.defaultValue, next.options)) {
      throw conflict('Default value is incompatible with the updated field definition', 'FIELD_CHANGE_INCOMPATIBLE');
    }
    const attendeesWithValues = await tx.select({ customValues: attendees.customValues })
      .from(attendees).where(eq(attendees.eventId, eventId));
    for (const attendee of attendeesWithValues) {
      const value = attendee.customValues[current.fieldKey];
      const requiredValue = value === undefined ? next.defaultValue : value;
      if (next.isRequired && isRequiredFieldValueMissing(requiredValue)) {
        throw conflict('Existing attendees do not satisfy the required field', 'FIELD_CHANGE_INCOMPATIBLE');
      }
      if (!isFieldValueValid(next.dataType, value, next.options)) {
        throw conflict('Existing attendee values are incompatible with this field change', 'FIELD_CHANGE_INCOMPATIBLE');
      }
    }
    if (input.dataType !== undefined && input.dataType !== 'SELECT' && input.dataType !== 'MULTI_SELECT') {
      input = { ...input, options: null };
    }
    const [updated] = await tx.update(attendeeFieldDefinitions).set(input)
      .where(eq(attendeeFieldDefinitions.id, fieldId)).returning();
    if (JSON.stringify(fieldDefinitionSnapshot(current)) !== JSON.stringify(fieldDefinitionSnapshot(updated))) {
      await tx.update(events).set({ attendeeSchemaVersion: event.attendeeSchemaVersion + 1 }).where(eq(events.id, eventId));
      await recordEventAudit(tx, eventId, actor, 'attendee_field.updated', 'attendee_field', fieldId,
        fieldAuditSnapshot(current), fieldAuditSnapshot(updated));
    }
    return updated;
  });
}

export async function reorderAttendeeFields(eventId: string, fieldKeys: string[], actor: AdminActor) {
  return db.transaction(async (tx) => {
    const event = await lockEvent(tx, eventId);
    const fields = await tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)));
    if (fields.length !== fieldKeys.length || new Set(fieldKeys).size !== fieldKeys.length
      || fields.some((field) => !fieldKeys.includes(field.fieldKey))) {
      throw unprocessable('Provide each active field key exactly once', 'INVALID_FIELD_ORDER');
    }
    for (const [displayOrder, fieldKey] of fieldKeys.entries()) {
      await tx.update(attendeeFieldDefinitions).set({ displayOrder })
        .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.fieldKey, fieldKey)));
    }
    if (fields.some((field) => field.displayOrder !== fieldKeys.indexOf(field.fieldKey))) {
      await tx.update(events).set({ attendeeSchemaVersion: event.attendeeSchemaVersion + 1 }).where(eq(events.id, eventId));
      await recordEventAudit(tx, eventId, actor, 'attendee_fields.reordered', 'attendee_field', null,
        fields.map(fieldAuditSnapshot), fieldKeys);
    }
    return tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)))
      .orderBy(asc(attendeeFieldDefinitions.displayOrder), asc(attendeeFieldDefinitions.fieldKey));
  });
}

export async function archiveAttendeeField(eventId: string, fieldId: string, actor: AdminActor) {
  return db.transaction(async (tx) => {
    const event = await lockEvent(tx, eventId);
    const [current] = await tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.id, fieldId)));
    if (!current) throw notFound('Attendee field');
    if (!current.isActive) return current;
    const [updated] = await tx.update(attendeeFieldDefinitions).set({ isActive: false })
      .where(eq(attendeeFieldDefinitions.id, fieldId)).returning();
    await tx.update(events).set({ attendeeSchemaVersion: event.attendeeSchemaVersion + 1 }).where(eq(events.id, eventId));
    await recordEventAudit(tx, eventId, actor, 'attendee_field.archived', 'attendee_field', fieldId,
      fieldAuditSnapshot(current), fieldAuditSnapshot(updated));
    return updated;
  });
}

export async function restoreAttendeeField(eventId: string, fieldId: string, actor: AdminActor) {
  return db.transaction(async (tx) => {
    const event = await lockEvent(tx, eventId);
    const [current] = await tx.select().from(attendeeFieldDefinitions)
      .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.id, fieldId)))
      .for('update');
    if (!current) throw notFound('Attendee field');
    if (current.isActive) return current;

    if (!isRestorableDefinition(current)) {
      throw conflict('Archived field definition is invalid and cannot be restored', 'INVALID_FIELD_DEFINITION');
    }

    const options = current.options;
    const existing = await tx.select({ customValues: attendees.customValues })
      .from(attendees).where(eq(attendees.eventId, eventId));
    for (const attendee of existing) {
      const value = attendee.customValues[current.fieldKey];
      const effectiveValue = value === undefined ? current.defaultValue : value;
      if ((current.isRequired && isRequiredFieldValueMissing(effectiveValue))
        || !isFieldValueValid(current.dataType, effectiveValue, options)) {
        throw conflict('Existing attendees do not satisfy the restored field definition', 'FIELD_CHANGE_INCOMPATIBLE');
      }
    }

    const [restored] = await tx.update(attendeeFieldDefinitions).set({ isActive: true })
      .where(eq(attendeeFieldDefinitions.id, fieldId)).returning();
    await tx.update(events).set({ attendeeSchemaVersion: event.attendeeSchemaVersion + 1 })
      .where(eq(events.id, eventId));
    await recordEventAudit(tx, eventId, actor, 'attendee_field.restored', 'attendee_field', fieldId,
      fieldAuditSnapshot(current), fieldAuditSnapshot(restored));
    return restored;
  });
}
