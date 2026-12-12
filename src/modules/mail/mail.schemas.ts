import { z } from 'zod';
import { paginationSchema } from '../../utils/pagination';
import { emailCampaignStatuses, emailRecipientStatuses } from '../../db/schema';

export const eventIdParam = z.object({ eventId: z.string().uuid() });
export const campaignIdParam = z.object({
  eventId: z.string().uuid(),
  campaignId: z.string().uuid(),
});

export const audienceFilterSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('ALL'),
  }),
  z.object({
    mode: z.literal('SELECTED'),
    attendeeIds: z.array(z.string().uuid()).min(1).max(5000),
  }),
  z.object({
    mode: z.literal('FILTER'),
    q: z.string().trim().max(100).optional(),
    fieldFilters: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export type AudienceFilter = z.infer<typeof audienceFilterSchema>;

const codeFormatSchema = z.enum(['BARCODE', 'QR']);

export const previewMailSchema = z.object({
  subject: z.string().trim().min(1).max(255),
  htmlBody: z.string().trim().min(1).max(200_000),
  textBody: z.string().max(100_000).optional(),
  codeFormat: codeFormatSchema.optional(),
  attendeeId: z.string().uuid().optional(),
});

export const testMailSchema = previewMailSchema.extend({
  toEmail: z.string().trim().email().max(255),
});

export const createCampaignSchema = z.object({
  name: z.string().trim().min(1).max(160),
  subject: z.string().trim().min(1).max(255),
  htmlBody: z.string().trim().min(1).max(200_000),
  textBody: z.string().max(100_000).optional(),
  codeFormat: codeFormatSchema.optional(),
  audience: audienceFilterSchema.default({ mode: 'ALL' }),
  confirmExcludeInvalid: z.boolean().default(false),
  saveAsDraft: z.boolean().default(false),
});

export const listCampaignsQuery = paginationSchema.extend({
  status: z.enum(emailCampaignStatuses).optional(),
});

export const listRecipientsQuery = paginationSchema.extend({
  status: z.enum(emailRecipientStatuses).optional(),
  q: z.string().trim().max(100).optional(),
});

export const processCampaignSchema = z.object({
  batchSize: z.number().int().min(1).max(25).optional(),
}).default({});
