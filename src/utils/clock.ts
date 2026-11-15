/**
 * Single source of "now". All business-rule time decisions (session expiry, event day,
 * stored timestamps) go through here so tests can pin the clock to an event day.
 * Production never overrides it, so this is always the server clock.
 */
let override: (() => Date) | null = null;
export const clock = { now: (): Date => (override ? override() : new Date()) };
export function setClock(fn: (() => Date) | null) { override = fn; }
