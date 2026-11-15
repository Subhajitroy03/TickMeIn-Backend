import { z } from 'zod';
import { paginationSchema, sortOrderSchema } from '../../utils/pagination';

export const checkinSchema = z.object({
  orderId: z.string().trim().min(1, 'orderId is required').max(100),
  idempotencyKey: z.string().trim().min(8, 'idempotencyKey must be at least 8 characters').max(128),
});

export const historyQuery = paginationSchema.extend({
  eventDay: z.enum(['DAY_1', 'DAY_2']).optional(),
  sortOrder: sortOrderSchema,
});
