import { z } from 'zod';
import { paginationSchema } from '../../utils/pagination';
import { emailCampaignStatuses, emailRecipientStatuses } from '../../db/schema';

export const eventIdParam = z.object({ eventId: z.string().uuid() });
export const campaignIdParam = z.object({
  eventId: z.string().uuid(),
  campaignId: z.string().uuid(),
});

export const recipientIdParam = z.object({
  eventId: z.string().uuid(),
  campaignId: z.string().uuid(),
  recipientId: z.string().uuid(),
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

export const updateCampaignSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  subject: z.string().trim().min(1).max(255).optional(),
  htmlBody: z.string().trim().min(1).max(200_000).optional(),
  textBody: z.string().max(100_000).optional(),
  codeFormat: codeFormatSchema.optional(),
  audience: audienceFilterSchema.optional(),
  confirmExcludeInvalid: z.boolean().default(false),
  saveAsDraft: z.boolean().optional(),
}).refine((v) => Object.keys(v).some((k) => k !== 'confirmExcludeInvalid' && v[k as keyof typeof v] !== undefined), {
  message: 'At least one field must be provided to update the campaign',
});

export const retryCampaignSchema = z.object({
  includePermanent: z.boolean().default(false),
  recipientIds: z.array(z.string().uuid()).min(1).max(500).optional(),
  autoStart: z.boolean().default(false),
}).default({});

export const resolveUnknownRecipientSchema = z.discriminatedUnion('resolution', [
  z.object({
    resolution: z.literal('MARK_SENT'),
    providerMessageId: z.string().trim().max(255).optional(),
    note: z.string().trim().max(500).optional(),
  }),
  z.object({
    resolution: z.literal('MARK_FAILED'),
    releaseQuota: z.boolean().default(false),
    note: z.string().trim().max(500).optional(),
  }),
  z.object({
    resolution: z.literal('MARK_SKIPPED'),
    releaseQuota: z.boolean().default(false),
    note: z.string().trim().max(500).optional(),
  }),
  z.object({
    resolution: z.literal('REQUEUE'),
    confirmNotSent: z.literal(true, {
      errorMap: () => ({ message: 'confirmNotSent must be true to re-queue an UNKNOWN recipient' }),
    }),
    autoStart: z.boolean().default(false),
    note: z.string().trim().max(500).optional(),
  }),
]);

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

export const dispatchOutboxSchema = z.object({
  includeFailed: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(30),
}).default({});
