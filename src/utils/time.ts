export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parts(date: Date, tz: string): Record<string, string> {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(date)) out[p.type] = p.value;
  return out;
}

export function tzOffsetMs(date: Date, tz: string): number {
  const p = parts(date, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Calendar date (YYYY-MM-DD) of `date` as seen in `tz`. */
export function localDateString(date: Date, tz: string): string {
  const p = parts(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** ISO-8601 with numeric offset in `tz`, e.g. 2026-11-20T10:30:00+05:30 */
export function formatInTimeZone(date: Date, tz: string): string {
  const p = parts(date, tz);
  const off = Math.round(tzOffsetMs(date, tz) / 60000);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${hh}:${mm}`;
}

/** Start (or end) of the local calendar day `YYYY-MM-DD` in `tz`, as a UTC instant. */
export function zonedDayBoundary(dateStr: string, tz: string, endOfDay = false): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = endOfDay ? Date.UTC(y, m - 1, d, 23, 59, 59, 999) : Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  return new Date(guess - tzOffsetMs(new Date(guess), tz));
}

/** Accepts a full ISO timestamp or a bare YYYY-MM-DD (interpreted in the event timezone). */
export function parseRangeBoundary(value: string, tz: string, endOfDay: boolean): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return zonedDayBoundary(value, tz, endOfDay);
  return new Date(value);
}

/** "8h" | "30m" | "1d" | "90s" -> milliseconds. */
export function parseDurationMs(v: string): number {
  const m = /^(\d+)([smhd])$/.exec(v);
  if (!m) throw new Error(`Invalid duration: ${v}`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd'];
}
