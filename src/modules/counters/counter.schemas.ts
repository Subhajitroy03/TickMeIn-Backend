import { z } from 'zod';
import { paginationSchema, sortOrderSchema } from '../../utils/pagination';
const ident = (max: number) => z.string().trim().min(1).max(max);
const password = z.string().min(8, 'Password must be at least 8 characters').max(128);

export const idParam = z.object({ id: z.string().uuid() });

export const createCounterSchema = z.object({
  eventId: z.string().uuid(),
  counterId: ident(50),
  deviceId: ident(100),
  loginId: ident(100),
  password,
  assignedOperator: ident(150),
  isEnabled: z.boolean().default(true),
  allowMultipleSessions: z.boolean().default(false),
});

export const updateCounterSchema = z.object({
  eventId: z.string().uuid().optional(),
  counterId: ident(50).optional(),
  deviceId: ident(100).optional(),
  loginId: ident(100).optional(),
  assignedOperator: ident(150).optional(),
  allowMultipleSessions: z.boolean().optional(),
}).refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

export const counterStatusSchema = z.object({ isEnabled: z.boolean() });
export const resetPasswordSchema = z.object({ password });

export const listCountersQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  q: z.string().trim().max(100).optional(),
  isEnabled: z.enum(['true', 'false']).optional(),
  liveStatus: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  sortBy: z.enum(['counterId', 'deviceId', 'assignedOperator', 'createdAt']).default('counterId'),
  sortOrder: sortOrderSchema.default('asc'),
});

export const counterActivityQuery = paginationSchema.extend({
  type: z.enum(['all', 'sessions', 'entries', 'attempts']).default('all'),
});
