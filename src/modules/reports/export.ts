import ExcelJS from 'exceljs';
import type { Response } from 'express';

export interface Column { header: string; key: string; width?: number }
export type Row = Record<string, unknown>;

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
};

/** CSV-injection guard: text that a spreadsheet could execute as a formula is prefixed with an apostrophe. */
const guard = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv(columns: Column[], rows: Row[]): string {
  const head = columns.map((c) => esc(c.header)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(guard(cell(r[c.key])))).join(','));
  return '\ufeff' + [head, ...body].join('\r\n') + '\r\n';
}

export async function toXlsx(columns: Column[], rows: Row[], sheetName: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'KRATU Check-in';
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetName.slice(0, 31));
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? Math.max(14, c.header.length + 4) }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of rows) {
    // Everything is written as a plain string/number/Date value (never a formula), so no injection risk in XLSX.
    const out: Row = {};
    for (const c of columns) {
      const v = r[c.key];
      out[c.key] = v instanceof Date || typeof v === 'number' ? v : v === null || v === undefined ? '' : String(v);
    }
    ws.addRow(out);
  }
  ws.autoFilter = {
    from: 'A1',
    to: `${ws.getColumn(columns.length).letter}${Math.max(1, rows.length + 1)}`,
  };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function sendTabular(res: Response, format: 'csv' | 'xlsx', baseName: string, columns: Column[], rows: Row[]) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const file = `${baseName}-${stamp}`;
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file}.csv"`);
    return res.status(200).send(toCsv(columns, rows));
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${file}.xlsx"`);
  return res.status(200).send(await toXlsx(columns, rows, baseName));
}
