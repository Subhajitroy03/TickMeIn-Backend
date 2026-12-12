/**
 * Single source of "now". Session expiry and stored timestamps go through here,
 * so tests can pin the clock to an instant.
 * Production never overrides it, so this is always the server clock.
 */
let override: (() => Date) | null = null;
export const clock = { now: (): Date => (override ? override() : new Date()) };
export function setClock(fn: (() => Date) | null) { override = fn; }
