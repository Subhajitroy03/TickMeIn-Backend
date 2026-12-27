import { attendeeFieldDefinitions, type AttendeeFieldDefinition, type AttendeeFieldDataType } from '../../db/schema';
import { unprocessable } from '../../utils/app-error';

const isRealDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

export function isFieldValueValid(type: AttendeeFieldDataType, value: unknown, options: string[] | null): boolean {
  if (value === null || value === undefined) return true;
  switch (type) {
    case 'STRING': return typeof value === 'string';
    case 'NUMBER': return typeof value === 'number' && Number.isFinite(value);
    case 'EMAIL': return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'DATE': return typeof value === 'string' && isRealDate(value);
    case 'BOOLEAN': return typeof value === 'boolean';
    case 'SELECT': return typeof value === 'string' && Boolean(options?.includes(value));
    case 'MULTI_SELECT': return Array.isArray(value) && value.every((item) => typeof item === 'string' && options?.includes(item));
  }
}

export function isRequiredFieldValueMissing(value: unknown): boolean {
  return value === undefined || value === null || value === ''
    || (Array.isArray(value) && value.length === 0);
}

export function validateAttendeeValues(
  fields: AttendeeFieldDefinition[],
  submitted: Record<string, unknown>,
  existing: Record<string, unknown> = {},
  allowedLegacyKeys: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const activeKeys = new Set(fields.filter((field) => field.isActive).map((field) => field.fieldKey));
  const errors: string[] = [];
  for (const key of Object.keys(submitted)) {
    if (!activeKeys.has(key) && !allowedLegacyKeys.has(key)) errors.push(`Unknown or archived field "${key}"`);
  }

  const values = { ...existing };
  const handledFieldKeys = new Set<string>();
  for (const field of fields) {
    if (!field.isActive) continue;
    handledFieldKeys.add(field.fieldKey);
    if (Object.prototype.hasOwnProperty.call(submitted, field.fieldKey)) {
      values[field.fieldKey] = submitted[field.fieldKey];
    } else if (values[field.fieldKey] === undefined && field.defaultValue !== null) {
      values[field.fieldKey] = field.defaultValue;
    }
    const value = values[field.fieldKey];
    if (field.isRequired && isRequiredFieldValueMissing(value)) {
      errors.push(`${field.fieldName} is required`);
    } else if (!isFieldValueValid(field.dataType, value, field.options)) {
      errors.push(`${field.fieldName} has an invalid ${field.dataType.toLowerCase()} value`);
    }
  }
  for (const key of allowedLegacyKeys) {
    if (!handledFieldKeys.has(key) && Object.prototype.hasOwnProperty.call(submitted, key)) {
      values[key] = submitted[key];
    }
  }

  if (errors.length) {
    throw unprocessable('Attendee fields are invalid', 'INVALID_ATTENDEE_FIELDS', { errors });
  }
  return values;
}

export { attendeeFieldDefinitions };
