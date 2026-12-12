import { z } from 'zod';
import { paginationSchema } from '../../utils/pagination';

const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/, 'Use a lowercase key with letters, numbers, and underscores');
const aliases = z.array(z.string().trim().min(1).max(120)).max(30);
const options = z.array(z.string().trim().min(1).max(120)).max(100).optional();
const booleanQuery = z.union([z.boolean(), z.enum(['true', 'false'])])
  .transform((value) => value === true || value === 'true')
  .default(false);

export const eventIdParam = z.object({ eventId: z.string().uuid() });
export const orderIdParam = z.object({
  eventId: z.string().uuid(),
  orderId: z.string().trim().min(1).max(100),
});

export const orderIdConfigSchema = z.object({
  preset: z.enum(['numeric', 'alphanumeric', 'prefix_sequential', 'random_alphanumeric', 'custom']).default('random_alphanumeric'),
  method: z.enum(['random', 'sequential']).default('random'),
  length: z.number().int().min(1).max(100).default(8),
  uppercase: z.boolean().default(true),
  lowercase: z.boolean().default(false),
  numbers: z.boolean().default(true),
  specialCharacters: z.boolean().default(false),
  specialCharacterSet: z.string().max(8).default('-_'),
  prefix: z.string().max(50).default(''),
  separator: z.string().max(3).default(''),
}).superRefine((value, ctx) => {
  if (!value.uppercase && !value.lowercase && !value.numbers && !value.specialCharacters) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['uppercase'], message: 'Select at least one character group' });
  }
  if (value.specialCharacters && (!value.specialCharacterSet || /[^-_]/.test(value.specialCharacterSet))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['specialCharacterSet'], message: 'Only hyphen and underscore are allowed' });
  }
  if (value.length <= value.prefix.length + value.separator.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['length'], message: 'Length must leave room for the generated portion' });
  }
});

export const updateAttendeeConfigSchema = z.object({
  orderIdConfig: orderIdConfigSchema.optional(),
  codeFormat: z.enum(['BARCODE', 'QR']).optional(),
  orderIdExcelAliases: aliases.optional(),
  nameExcelAliases: aliases.optional(),
}).refine((value) => Object.keys(value).length > 0, 'Provide at least one setting to update');

const fieldShape = z.object({
  fieldKey,
  fieldName: z.string().trim().min(1).max(120),
  dataType: z.enum(['STRING', 'NUMBER', 'EMAIL', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT']),
  isRequired: z.boolean().default(false),
  excelAliases: aliases.default([]),
  options,
  defaultValue: z.unknown().optional(),
  displayOrder: z.number().int().min(0).max(10000).default(0),
});

const validateSelectOptions = (
  field: { dataType?: string; options?: string[] },
  ctx: z.RefinementCtx,
) => {
  const selectable = field.dataType === 'SELECT' || field.dataType === 'MULTI_SELECT';
  if (selectable && (!field.options || field.options.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Select fields require at least one option' });
  }
  if (!selectable && field.options !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Only select fields may define options' });
  }
};

export const createFieldSchema = fieldShape.superRefine(validateSelectOptions);

export const updateFieldSchema = fieldShape.omit({ fieldKey: true }).partial()
  .superRefine((value, ctx) => {
    if (value.dataType !== undefined) validateSelectOptions(value, ctx);
    if (value.options !== undefined && new Set(value.options).size !== value.options.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['options'], message: 'Select options must be unique' });
    }
  })
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');
export const fieldIdParam = z.object({ fieldId: z.string().uuid() });
export const listFieldsQuery = z.object({ includeArchived: booleanQuery });
export const attendeeExportQuery = z.object({
  includeArchivedAttendees: booleanQuery,
  includeArchivedFields: booleanQuery,
}).strict();
export const auditHistoryQuery = paginationSchema.extend({
  action: z.string().trim().min(1).max(80).optional(),
  entityType: z.string().trim().min(1).max(80).optional(),
  entityId: z.string().trim().min(1).max(100).optional(),
});
export const reorderFieldsSchema = z.object({ fieldKeys: z.array(fieldKey).max(100) });
export const generateOrderIdsSchema = z.object({ count: z.number().int().min(1).max(500) });
