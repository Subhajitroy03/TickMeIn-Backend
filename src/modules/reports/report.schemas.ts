import { z } from 'zod';
import { ATTEMPT_STATUSES } from '../../db/schema';
import { paginationSchema, sortOrderSchema } from '../../utils/pagination';

const dateish = z.string().trim().refine(
  (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) ? !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) : !Number.isNaN(Date.parse(s)),
  'Use YYYY-MM-DD or an ISO-8601 timestamp');

export const filterShape = {
  eventDay: z.enum(['DAY_1', 'DAY_2']).optional(),
  counterId: z.string().trim().max(50).optional(),
  operator: z.string().trim().max(150).optional(),
  orderId: z.string().trim().max(100).optional(),
  from: dateish.optional(),
  to: dateish.optional(),
};
const format = z.enum(['json', 'csv', 'xlsx']).default('json');

export const summaryQuery = z.object({ eventDay: filterShape.eventDay });
export const dayParam = z.object({ day: z.enum(['DAY_1', 'DAY_2']) });
export const attemptIdParam = z.object({ id: z.string().uuid() });
export const updateAttemptStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'NOT_PERMITTED']),
  rejectionReason: z.string().trim().min(1).max(255).optional(),
});

export const entriesQuery = paginationSchema.extend({
  ...filterShape, format,
  sortBy: z.enum(['scannedAt', 'orderId', 'name', 'eventDay', 'counterId', 'operator']).default('scannedAt'),
  sortOrder: sortOrderSchema,
});

export const attemptsQuery = paginationSchema.extend({
  ...filterShape, format,
  result: z.enum(['ACCEPTED', 'REJECTED']).optional(),
  status: z.enum(ATTEMPT_STATUSES).optional(),
  sortBy: z.enum(['attemptedAt', 'status', 'orderId', 'counterId']).default('attemptedAt'),
  sortOrder: sortOrderSchema,
});

export const consolidatedQuery = paginationSchema.extend({
  eventDay: filterShape.eventDay, orderId: filterShape.orderId, from: filterShape.from, to: filterShape.to, format,
  sortBy: z.enum(['orderId', 'name', 'totalEntries', 'lastEntryAt']).default('orderId'),
  sortOrder: sortOrderSchema.default('asc'),
});

export const groupQuery = z.object({ eventDay: filterShape.eventDay, from: filterShape.from, to: filterShape.to, format });
export const recentQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) });

export type Filters = z.infer<z.ZodObject<typeof filterShape>>;
export type EntriesQuery = z.infer<typeof entriesQuery>;
export type AttemptsQuery = z.infer<typeof attemptsQuery>;
export type ConsolidatedQuery = z.infer<typeof consolidatedQuery>;
export type GroupQuery = z.infer<typeof groupQuery>;
