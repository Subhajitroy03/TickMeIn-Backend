import { and, asc, eq } from 'drizzle-orm';
import sanitizeHtml from 'sanitize-html';
import { db } from '../../config/database';
import { attendeeFieldDefinitions, events } from '../../db/schema';
import { notFound, unprocessable } from '../../utils/app-error';
import { INLINE_CODE_CID } from './mail-code.service';

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export interface TemplateVariableMeta {
  key: string;
  token: string;
  label: string;
  source: 'standard' | 'custom';
  dataType: string;
  sampleValue: string;
}

export const STANDARD_TEMPLATE_VARIABLES: TemplateVariableMeta[] = [
  { key: 'name', token: '{{name}}', label: 'Attendee Name', source: 'standard', dataType: 'STRING', sampleValue: 'Alex Doe' },
  { key: 'user_name', token: '{{user_name}}', label: 'Attendee Name (alias)', source: 'standard', dataType: 'STRING', sampleValue: 'Alex Doe' },
  { key: 'email', token: '{{email}}', label: 'Email Address', source: 'standard', dataType: 'EMAIL', sampleValue: 'alex@example.com' },
  { key: 'order_id', token: '{{order_id}}', label: 'Order ID', source: 'standard', dataType: 'STRING', sampleValue: 'EVT-000125' },
  { key: 'scan_id', token: '{{scan_id}}', label: 'Scan ID', source: 'standard', dataType: 'STRING', sampleValue: 'ABCD2345EF' },
  { key: 'event_name', token: '{{event_name}}', label: 'Event Name', source: 'standard', dataType: 'STRING', sampleValue: 'Annual Summit' },
  { key: 'event_date', token: '{{event_date}}', label: 'Event Date', source: 'standard', dataType: 'DATE', sampleValue: '2026-11-20' },
  { key: 'company', token: '{{company}}', label: 'Company', source: 'standard', dataType: 'STRING', sampleValue: 'Acme Corp' },
  { key: 'code_image', token: '{{code_image}}', label: 'QR / Barcode Inline Image', source: 'standard', dataType: 'IMAGE', sampleValue: '[QR/Barcode Image]' },
];

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeEmailHtml(rawHtml: string): string {
  return sanitizeHtml(rawHtml, {
    allowedTags: [
      'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'center', 'code', 'col', 'colgroup',
      'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p',
      'pre', 's', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot',
      'th', 'thead', 'tr', 'u', 'ul',
    ],
    allowedAttributes: {
      '*': ['style', 'align', 'valign', 'class', 'dir', 'lang', 'title'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'border'],
      table: ['border', 'cellpadding', 'cellspacing', 'width', 'bgcolor'],
      td: ['colspan', 'rowspan', 'width', 'height', 'bgcolor'],
      th: ['colspan', 'rowspan', 'width', 'height', 'bgcolor'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: {
      img: ['http', 'https', 'cid'],
    },
    disallowedTagsMode: 'discard',
    allowProtocolRelative: false,
  });
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractPlaceholders(input: string): string[] {
  const keys = new Set<string>();
  for (const match of input.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) keys.add(match[1]);
  }
  return [...keys];
}

export async function getEventTemplateVariables(eventId: string) {
  const [event] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
  if (!event) throw notFound('Event');

  const fields = await db.select().from(attendeeFieldDefinitions)
    .where(and(eq(attendeeFieldDefinitions.eventId, eventId), eq(attendeeFieldDefinitions.isActive, true)))
    .orderBy(asc(attendeeFieldDefinitions.displayOrder), asc(attendeeFieldDefinitions.fieldKey));

  const variables = [...STANDARD_TEMPLATE_VARIABLES];
  const seen = new Set(variables.map((v) => v.key));
  for (const field of fields) {
    if (seen.has(field.fieldKey)) continue;
    seen.add(field.fieldKey);
    variables.push({
      key: field.fieldKey,
      token: `{{${field.fieldKey}}}`,
      label: field.fieldName,
      source: 'custom',
      dataType: field.dataType,
      sampleValue: field.options?.[0] ?? (field.defaultValue != null ? String(field.defaultValue) : `Sample ${field.fieldName}`),
    });
  }

  return { event, fields, variables, allowedKeys: seen };
}

export function validateTemplatePlaceholders(
  allowedKeys: ReadonlySet<string>,
  template: { subject: string; htmlBody: string; textBody?: string },
) {
  const subjectVars = extractPlaceholders(template.subject);
  if (subjectVars.includes('code_image')) {
    throw unprocessable('{{code_image}} cannot be used inside the email subject', 'INVALID_TEMPLATE_VARIABLE', {
      field: 'subject',
      invalidVariables: ['code_image'],
    });
  }

  const used = new Set([
    ...subjectVars,
    ...extractPlaceholders(template.htmlBody),
    ...(template.textBody ? extractPlaceholders(template.textBody) : []),
  ]);
  const unknownVariables = [...used].filter((key) => !allowedKeys.has(key));
  if (unknownVariables.length) {
    throw unprocessable(
      `Unsupported template variable(s): ${unknownVariables.map((k) => `{{${k}}}`).join(', ')}`,
      'UNKNOWN_TEMPLATE_VARIABLE',
      { unknownVariables },
    );
  }
  return { usedVariables: [...used], hasInlineCodePlaceholder: extractPlaceholders(template.htmlBody).includes('code_image') };
}

export interface RecipientTemplateContext {
  name: string;
  email: string;
  orderId: string;
  scanId: string;
  company: string | null;
  customValues: Record<string, unknown>;
  eventName: string;
  eventDate: string;
}

function stringifyFieldValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

export function buildVariableMap(ctx: RecipientTemplateContext): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(ctx.customValues ?? {})) {
    map[key] = stringifyFieldValue(value);
  }
  map.name = ctx.name;
  map.user_name = ctx.name;
  map.email = ctx.email;
  map.order_id = ctx.orderId;
  map.scan_id = ctx.scanId;
  map.event_name = ctx.eventName;
  map.event_date = ctx.eventDate;
  if (!map.company) {
    map.company = ctx.company ?? stringifyFieldValue(ctx.customValues?.company);
  }
  return map;
}

export function renderPersonalizedEmail(
  template: { subject: string; htmlBody: string; textBody?: string },
  ctx: RecipientTemplateContext,
  options: { previewImageSrc?: string; attachmentFilename?: string } = {},
) {
  const vars = buildVariableMap(ctx);
  const sanitizedHtml = sanitizeEmailHtml(template.htmlBody);
  const imageSrc = options.previewImageSrc ?? `cid:${INLINE_CODE_CID}`;
  const inlineCodeHtml = `<img src="${escapeHtml(imageSrc)}" alt="Check-in Code" style="display:block;max-width:240px;height:auto;border:0;" />`;

  const subject = template.subject.replace(PLACEHOLDER_RE, (_m, key: string) =>
    key === 'code_image' ? '' : (vars[key] ?? '')).replace(/[\r\n]+/g, ' ').trim();

  const html = sanitizedHtml.replace(PLACEHOLDER_RE, (_m, key: string) => {
    if (key === 'code_image') return inlineCodeHtml;
    return escapeHtml(vars[key] ?? '');
  });

  const baseText = template.textBody?.trim() ? template.textBody : htmlToPlainText(sanitizedHtml);
  const attachmentLabel = options.attachmentFilename ?? `${ctx.orderId}-code.png`;
  const text = baseText.replace(PLACEHOLDER_RE, (_m, key: string) => {
    if (key === 'code_image') return `[Check-in Code attached: ${attachmentLabel}]`;
    return vars[key] ?? '';
  });

  return { subject, html, text };
}
