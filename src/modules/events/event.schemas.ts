import { z } from 'zod';
import { isValidTimezone } from '../../utils/time';

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}, 'Not a valid calendar date');

export const createEventSchema = z.object({
  eventName: z.string().trim().min(1).max(200),
  eventDate: dateStr,
  timezone: z.string().trim().refine(isValidTimezone, 'Unknown IANA timezone').default('Asia/Kolkata'),
});

export const updateEventSchema = z.object({
  eventName: z.string().trim().min(1).max(200).optional(),
  eventDate: dateStr.optional(),
  timezone: z.string().trim().refine(isValidTimezone, 'Unknown IANA timezone').optional(),
}).refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

export const eventIdParam = z.object({ id: z.string().uuid() });
export const eventStatusSchema = z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) });
