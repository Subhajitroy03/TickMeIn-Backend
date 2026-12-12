import { z } from 'zod';
import { paginationSchema, sortOrderSchema } from '../../utils/pagination';

export const checkinSchema = z.object({
  scanId: z.string().trim().min(1, 'scanId is required').max(255),
  idempotencyKey: z.string().trim().min(8, 'idempotencyKey must be at least 8 characters').max(128),
});

export const manualCheckinSchema = checkinSchema.extend({
  eventId: z.string().uuid(),
});

export const historyQuery = paginationSchema.extend({
  sortOrder: sortOrderSchema,
});
