import type { Request, Response } from 'express';
import { asyncHandler } from '../../utils/async-handler';
import { pageResult } from '../../utils/pagination';
import { sendSuccess } from '../../utils/response';
import { sendTabular, type Column } from './export';
import * as svc from './report.service';
import type { AttemptsQuery, ConsolidatedQuery, EntriesQuery, GroupQuery } from './report.schemas';

type Format = 'json' | 'csv' | 'xlsx';

async function paged<Q extends { page: number; pageSize: number; format: Format }>(
  req: Request, res: Response, name: string, columns: Column[],
  fetch: (q: Q, all: boolean) => Promise<{ items: Record<string, unknown>[]; total: number }>,
) {
  const q = req.query as unknown as Q;
  if (q.format !== 'json') {
    const { items } = await fetch(q, true); // exports ignore pagination (capped at EXPORT_ROW_LIMIT)
    return sendTabular(res, q.format, name, columns, items);
  }
  const { items, total } = await fetch(q, false);
  return sendSuccess(res, pageResult(items, total, q.page, q.pageSize), `${name} report retrieved`);
}

export const summary = asyncHandler(async (req, res) => sendSuccess(res, await svc.summary(req.query as never), 'Summary retrieved'));
export const dayReport = asyncHandler(async (req, res) => sendSuccess(res, await svc.summary({ eventDay: req.params.day as 'DAY_1' | 'DAY_2' }), 'Day report retrieved'));

export const entries = asyncHandler((req, res) => paged<EntriesQuery>(req, res, 'entries', svc.entryColumns, svc.entriesReport));
export const attempts = asyncHandler((req, res) => paged<AttemptsQuery>(req, res, 'attempts', svc.attemptColumns, svc.attemptsReport));
export const updateAttemptStatus = asyncHandler(async (req, res) => {
  const attempt = await svc.updateAttemptStatus(req.params.id, req.body.status, req.body.rejectionReason);
  return sendSuccess(res, attempt, 'Attempt status updated');
});
export const consolidated = asyncHandler((req, res) => paged<ConsolidatedQuery>(req, res, 'consolidated', svc.consolidatedColumns, svc.consolidatedReport));

async function grouped(req: Request, res: Response, name: string, columns: Column[], rowsFn: (q: GroupQuery) => Promise<Record<string, unknown>[]>) {
  const q = req.query as unknown as GroupQuery;
  const rows = await rowsFn(q);
  if (q.format !== 'json') return sendTabular(res, q.format, name, columns, rows);
  return sendSuccess(res, { items: rows }, `${name} report retrieved`);
}
export const counterWise = asyncHandler((req, res) => grouped(req, res, 'counter-wise', svc.counterColumns, (q) => svc.counterReportRows(q)));
export const operatorWise = asyncHandler((req, res) => grouped(req, res, 'operator-wise', svc.operatorColumns, (q) => svc.operatorReportRows(q)));
export const recent = asyncHandler(async (req, res) => sendSuccess(res, { items: await svc.recentActivity((req.query as unknown as { limit: number }).limit) }, 'Recent activity retrieved'));
