import { z } from 'zod';
import { paginationSchema, sortOrderSchema } from '../../utils/pagination';

/** undefined = leave unchanged; '' or null = clear to NULL; otherwise trimmed value. */
const optional = (max: number) =>
  z.string().trim().max(max).nullable().optional().transform((v) => (v === undefined ? undefined : v === null || v === '' ? null : v));
const optionalEmail = z.string().trim().max(255).nullable().optional()
  .refine((v) => v == null || v === '' || z.string().email().safeParse(v).success, 'Invalid email address')
  .transform((v) => (v === undefined ? undefined : v === null || v === '' ? null : v));
const mealPreference = z.preprocess((v) => {
  if (v === undefined || v === null || v === '') return v;
  return typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]+/g, '_') : v;
}, z.enum(['VEG', 'NON_VEG']).nullable().optional());
const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/);
const attendeeSortBy = z.enum(['orderId', 'name', 'company', 'registrationType', 'createdAt']);
const booleanQuery = z.union([z.boolean(), z.enum(['true', 'false'])])
  .transform((value) => value === true || value === 'true')
  .default(false);
const attendeeListFilters = paginationSchema.extend({
  q: z.string().trim().max(100).optional(),
  orderId: z.string().trim().max(100).optional(),
  scanId: z.string().trim().max(20).optional(),
  name: z.string().trim().max(255).optional(),
  contactNo: z.string().trim().max(50).optional(),
  registrationType: z.string().trim().max(100).optional(),
});

export const idParam = z.object({ id: z.string().uuid() });

export const createAttendeeSchema = z.object({
  orderId: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(255),
  company: optional(255),
  contactNo: optional(50),
  registrationType: optional(100),
  email: optionalEmail,
  mealPreference,
});

export const createEventAttendeeSchema = z.object({
  orderId: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(255),
  customValues: z.record(z.string(), z.unknown()).default({}),
});

export const updateEventAttendeeSchema = z.object({
  orderId: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(255).optional(),
  customValues: z.record(z.string(), z.unknown()).optional(),
}).refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');

export const updateAttendeeSchema = z.object({
  orderId: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(255).optional(),
  company: optional(255),
  contactNo: optional(50),
  registrationType: optional(100),
  email: optionalEmail,
  mealPreference,
}).refine((v) => Object.values(v).some((x) => x !== undefined), 'Provide at least one field to update');

export const listAttendeesQuery = attendeeListFilters.extend({
  sortBy: attendeeSortBy.default('createdAt'),
  sortOrder: sortOrderSchema,
});

export const eventAttendeeListQuery = attendeeListFilters.extend({
  sortBy: attendeeSortBy.optional(),
  sortField: fieldKey.optional(),
  sortOrder: sortOrderSchema,
  fieldFilters: z.string().trim().min(2).max(2048).optional(),
  includeArchived: booleanQuery,
}).refine((value) => !(value.sortBy && value.sortField), {
  message: 'Use either sortBy or sortField, not both',
  path: ['sortField'],
});

export const activityQuery = paginationSchema;

export const confirmImportSchema = z.object({
  importId: z.string().uuid(),
  confirm: z.literal(true, { errorMap: () => ({ message: 'confirm must be true to proceed with the import' }) }),
});
