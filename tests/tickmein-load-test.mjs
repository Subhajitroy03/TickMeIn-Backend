#!/usr/bin/env node
/**
 * Tickmein backend — LOAD, SATURATION & CONSISTENCY TEST  (Node.js >= 18, zero dependencies)
 *
 * Exercises realistic door-opening rushes through huge/extreme saturation load while verifying
 * strict check-in correctness (no lost scans, no duplicate idempotent entries, no scan or order ID
 * lookup permitted while the event is inactive, exact DB vs client audit totals).
 *
 * !!  THIS TEST WRITES DATA (attendees, counters, entries, audit rows) AND TEMPORARILY CHANGES
 * !!  EVENT STATUS (restored at the end). Run ONLY against a STAGING / DISPOSABLE DATABASE or Neon
 * !!  branch — never against live event data. Non-localhost targets require --confirm.
 *
 * QUICK EXAMPLES
 *   # Local quick sanity check
 *   node tests/tickmein-load-test.mjs --profile smoke --admin-email admin@example.com --admin-password '...'
 *
 *   # Default event-day simulation (250 attendees, 20 counters)
 *   node tests/tickmein-load-test.mjs --profile standard --base-url https://staging.example.com \
 *        --admin-email admin@example.com --admin-password '...' --confirm
 *
 *   # Huge load test (2,500 attendees, 60 counters, saturation ramp up to 150 concurrent)
 *   node tests/tickmein-load-test.mjs --profile huge --base-url https://staging.example.com \
 *        --admin-email admin@example.com --admin-password '...' --confirm --cleanup
 *
 *   # Extreme stress test + 60s sustained soak
 *   node tests/tickmein-load-test.mjs --profile extreme --soak-sec 60 --base-url https://staging.example.com \
 *        --admin-email admin@example.com --admin-password '...' --confirm
 *
 * PROFILES (any individual CLI flag or env var overrides the profile)
 *   smoke     attendees=20    counters=4    herd=20    mixed=100@10    pollers=1   ramp=4,8
 *   standard  attendees=250   counters=20   herd=250   mixed=600@40    pollers=3   ramp=10,20,40
 *   large     attendees=1000  counters=40   herd=500   mixed=2000@80   pollers=5   ramp=10,25,50,80
 *   huge      attendees=2500  counters=60   herd=1000  mixed=5000@120  pollers=8   ramp=10,25,50,100,150
 *   extreme   attendees=5000  counters=100  herd=1500  mixed=10000@200 pollers=10  ramp=20,50,100,150,200
 *
 * OPTIONS
 *   --profile standard         preset above
 *   --base-url URL             target server (default http://localhost:3000)
 *   --event-id UUID            target a specific event (default: currently active event, else first event)
 *   --admin-email EMAIL        admin login email (or env ADMIN_EMAIL)
 *   --admin-password PASS      admin login password (or env ADMIN_PASSWORD)
 *   --attendees N              test attendees to create for this run (unique prefix per run)
 *   --counters N               test counters (LT_COUNTER_01.. created/reused & assigned to target event)
 *   --setup-concurrency N      parallel requests when creating attendees/counters (default 15)
 *   --herd N                   scans fired simultaneously in phase B
 *   --retry-groups N           groups of 5 identical concurrent requests in phase C (default min(100, attendees))
 *   --mixed N                  total actions in mixed chaos phase D
 *   --mixed-concurrency N      parallel workers in phase D
 *   --pollers N                concurrent admin dashboard pollers during phase D
 *   --lookup-max N             max GET /checkins/attendees calls during phase D (default 50; prevents bandwidth skew on huge lists)
 *   --ramp 10,25,50,100        comma-separated concurrency levels for saturation ramp phase R
 *   --ramp-requests N          valid scans executed at each ramp concurrency step (default 120)
 *   --soak-sec N               optional sustained steady-state soak phase duration in seconds (default 0 = off)
 *   --soak-concurrency N       parallel scanning workers during soak (default min(counters, 25))
 *   --think-ms N               per-counter pause between scans in phase A (0 = worst case)
 *   --p95-ms N                 FAIL if steady-state scan p95 exceeds this (phases A, D, E; overload phases reported, not gated)
 *   --allow-errors N           tolerated hard errors (5xx / timeout / network; default 0)
 *   --timeout-ms N             per-request timeout in ms (default 30000)
 *   --no-manage-event          do NOT activate/deactivate the event (event must already be ACTIVE)
 *   --skip-ramp                skip phase R (saturation ramp)
 *   --skip-deactivation        skip phase E (deactivation race)
 *   --cleanup                  archive test attendees (soft delete) and disable test counters at the end
 *   --report-file PATH         custom JSON report path (default load-test-report-<runId>.json)
 *   --confirm                  required for non-localhost targets
 *
 * PHASES
 *   warm-up  3 health checks (cold-start visibility)
 *   setup    admin login, event prep, schema discovery, counter prep, attendee creation, login storm
 *   A        GATE RUSH          every attendee scanned once across all counters back-to-back
 *   R        SATURATION RAMP    stepped concurrency (e.g. 10 -> 25 -> 50 -> 100 -> 150) to find the breaking point
 *   B        THUNDERING HERD    --herd scans fired at the exact same instant (legit repeat scans)
 *   C        RETRY STORM        --retry-groups x 5 identical concurrent requests -> exactly 1 entry each
 *   D        MIXED CHAOS        valid / manual / wrong-event manual / invalid (10-char & short) / double-fire /
 *                               retry replay / history+last-accepted / GET /checkins/attendees + admin polling
 *   S        SOAK (optional)    sustained load for --soak-sec seconds to check drift / pool exhaustion
 *   E        DEACTIVATION RACE  continuous per-counter scanning while event is deactivated; verifies neither
 *                               scans nor GET /checkins/attendees are permitted while inactive, then reactivates
 *   audit    compares event-scoped DB totals (summary + consolidated report) against client observations
 *
 * Exit code 0 = all checks passed, 1 = a check failed, 2 = invalid CLI config.
 * Note: latencies include network RTT from this machine; run from the same region as the server for true backend numbers.
 */
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

// ------------------------------------------------------------------ profiles & CLI config
const PROFILES = {
  smoke:    { attendees: 20,   counters: 4,   herd: 20,   mixed: 100,   mixedConcurrency: 10,  pollers: 1,  ramp: '4,8',                 rampRequests: 40,  lookupMax: 15 },
  standard: { attendees: 250,  counters: 20,  herd: 250,  mixed: 600,   mixedConcurrency: 40,  pollers: 3,  ramp: '10,20,40',            rampRequests: 100, lookupMax: 30 },
  large:    { attendees: 1000, counters: 40,  herd: 500,  mixed: 2000,  mixedConcurrency: 80,  pollers: 5,  ramp: '10,25,50,80',         rampRequests: 150, lookupMax: 40 },
  huge:     { attendees: 2500, counters: 60,  herd: 1000, mixed: 5000,  mixedConcurrency: 120, pollers: 8,  ramp: '10,25,50,100,150',    rampRequests: 200, lookupMax: 50 },
  extreme:  { attendees: 5000, counters: 100, herd: 1500, mixed: 10000, mixedConcurrency: 200, pollers: 10, ramp: '20,50,100,150,200',   rampRequests: 250, lookupMax: 60 },
};

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, def) => {
  const i = argv.indexOf(`--${n}`);
  if (i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const envVal = process.env[n.toUpperCase().replace(/-/g, '_')];
  return envVal !== undefined && envVal !== '' ? envVal : def;
};
const parsePosInt = (name, raw, { min = 0 } = {}) => {
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min) {
    console.error(`Invalid --${name}: expected integer >= ${min}, got "${raw}"`);
    process.exit(2);
  }
  return v;
};

const profileName = String(opt('profile', 'standard')).toLowerCase();
const profile = PROFILES[profileName];
if (!profile) {
  console.error(`Unknown --profile "${profileName}". Valid profiles: ${Object.keys(PROFILES).join(', ')}`);
  process.exit(2);
}

const rawRetryGroups = opt('retry-groups', null);
const rawSoakConcurrency = opt('soak-concurrency', null);
const RUN_ID = Date.now().toString(36).toUpperCase().slice(-5);
const CFG = {
  profile: profileName,
  baseUrl: String(opt('base-url', 'http://localhost:3000')).replace(/\/+$/, ''),
  eventId: opt('event-id', null),
  adminEmail: opt('admin-email', null),
  adminPassword: opt('admin-password', null),
  attendees: parsePosInt('attendees', opt('attendees', profile.attendees), { min: 1 }),
  counters: parsePosInt('counters', opt('counters', profile.counters), { min: 1 }),
  setupConcurrency: parsePosInt('setup-concurrency', opt('setup-concurrency', 15), { min: 1 }),
  herd: parsePosInt('herd', opt('herd', profile.herd), { min: 1 }),
  retryGroups: rawRetryGroups !== null ? parsePosInt('retry-groups', rawRetryGroups, { min: 0 }) : null,
  mixed: parsePosInt('mixed', opt('mixed', profile.mixed), { min: 0 }),
  mixedConcurrency: parsePosInt('mixed-concurrency', opt('mixed-concurrency', profile.mixedConcurrency), { min: 1 }),
  pollers: parsePosInt('pollers', opt('pollers', profile.pollers), { min: 0 }),
  lookupMax: parsePosInt('lookup-max', opt('lookup-max', profile.lookupMax), { min: 0 }),
  ramp: String(opt('ramp', profile.ramp)).split(',').map((s) => s.trim()).filter(Boolean).map((s) => parsePosInt('ramp', s, { min: 1 })),
  rampRequests: parsePosInt('ramp-requests', opt('ramp-requests', profile.rampRequests), { min: 1 }),
  soakSec: parsePosInt('soak-sec', opt('soak-sec', 0), { min: 0 }),
  soakConcurrency: rawSoakConcurrency !== null ? parsePosInt('soak-concurrency', rawSoakConcurrency, { min: 1 }) : null,
  thinkMs: parsePosInt('think-ms', opt('think-ms', 0), { min: 0 }),
  p95Ms: parsePosInt('p95-ms', opt('p95-ms', 2000), { min: 1 }),
  allowErrors: parsePosInt('allow-errors', opt('allow-errors', 0), { min: 0 }),
  timeoutMs: parsePosInt('timeout-ms', opt('timeout-ms', 30000), { min: 1000 }),
  manageEvent: !flag('no-manage-event'),
  skipRamp: flag('skip-ramp'),
  skipDeactivation: flag('skip-deactivation'),
  cleanup: flag('cleanup'),
  confirm: flag('confirm'),
  reportFile: opt('report-file', `load-test-report-${RUN_ID}.json`),
};
if (CFG.retryGroups === null) CFG.retryGroups = Math.min(100, CFG.attendees);
if (CFG.soakConcurrency === null) CFG.soakConcurrency = Math.min(CFG.counters, 25);

const COUNTER_PASSWORD = 'LoadTest#Pass123';
const SCAN_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

if (!CFG.adminEmail || !CFG.adminPassword) {
  console.error('Missing --admin-email / --admin-password (or ADMIN_EMAIL / ADMIN_PASSWORD env vars)');
  process.exit(2);
}
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(CFG.baseUrl);
if (!isLocal && !CFG.confirm) {
  console.error(`Refusing to run against ${CFG.baseUrl} without --confirm (this test writes data and temporarily changes event status).`);
  process.exit(2);
}

// ------------------------------------------------------------------ helpers
const records = [];
const phases = [];
const rampResults = [];
let curPhase = null;
let inflight = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rand(a.length)];
const log = (...a) => console.log(...a);
const P = '/api/v1';

function fakeScanId10() {
  // Valid 10-char Scan ID alphabet so the server actually executes the DB index lookup on miss.
  let out = '';
  for (let i = 0; i < 10; i++) out += SCAN_ID_ALPHABET[randomInt(SCAN_ID_ALPHABET.length)];
  return out;
}

function buildRequiredCustomValues(fields, i) {
  const values = {};
  for (const f of fields) {
    if (!f.isRequired || !f.isActive || f.defaultValue !== null && f.defaultValue !== undefined) continue;
    switch (f.dataType) {
      case 'STRING': values[f.fieldKey] = `lt-${i}`; break;
      case 'NUMBER': values[f.fieldKey] = i; break;
      case 'EMAIL': values[f.fieldKey] = `lt${i}@example.com`; break;
      case 'DATE': values[f.fieldKey] = '2026-11-20'; break;
      case 'BOOLEAN': values[f.fieldKey] = i % 2 === 0; break;
      case 'SELECT': values[f.fieldKey] = f.options?.[0] ?? 'OPTION'; break;
      case 'MULTI_SELECT': values[f.fieldKey] = f.options?.length ? [f.options[0]] : []; break;
      default: break;
    }
  }
  return values;
}

function startPhase(name) {
  endPhase();
  curPhase = { name, t0: performance.now(), maxInflight: 0 };
  log(`\n>>> ${name}`);
}
function endPhase() {
  if (!curPhase) return;
  curPhase.sec = (performance.now() - curPhase.t0) / 1000;
  phases.push(curPhase);
  curPhase = null;
}

async function http(method, path, { token, body, label, expect = [200] } = {}) {
  const startMono = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CFG.timeoutMs);
  let status = 0;
  let json = null;
  let code = null;
  let bytes = 0;
  inflight++;
  if (curPhase) curPhase.maxInflight = Math.max(curPhase.maxInflight, inflight);
  try {
    const res = await fetch(CFG.baseUrl + path, {
      method,
      signal: ctrl.signal,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    status = res.status;
    const text = await res.text();
    bytes = Buffer.byteLength(text, 'utf8');
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    code = json?.error?.code ?? null;
  } catch (e) {
    code = e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
  } finally {
    clearTimeout(timer);
    inflight--;
  }
  const endMono = performance.now();
  const ms = endMono - startMono;
  const ok = expect.includes(status);
  if (label !== 'probe') {
    records.push({ phase: curPhase?.name ?? 'n/a', label: label ?? `${method} ${path.split('?')[0]}`, status, code, ms, bytes, ok });
  }
  return { status, json, code, ms, bytes, ok, startMono, endMono };
}

async function pool(items, concurrency, fn) {
  let i = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      await fn(items[idx], idx);
    }
  }));
}

// ------------------------------------------------------------------ run state
const S = {
  adminToken: null,
  event: null,
  eventId: null,
  origActiveEventId: null,
  requiredFields: [],
  counters: [],
  attendees: [],
  created201: 0,
  perAttendee: new Map(),
  obsInvalid: 0,
  obsInactive: 0,
  idemFailures: [],
  deactViolations: [],
  deactLookupBlocked: null,
  reactivationWorks: null,
  reactivationLookupWorks: null,
  deactInfo: null,
  baseline: null,
};
const checks = [];
const check = (name, pass, detail = '') => {
  checks.push({ name, pass, detail });
  log(`${pass === null ? 'SKIP' : pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  - ' + detail : ''}`);
};
const admin = (method, path, body, opts = {}) => http(method, path, { token: S.adminToken, body, ...opts });

/** Executes one check-in scan (normal or manual) and keeps exact audit accounting. */
async function scan(counter, scanId, {
  orderId = scanId,
  key = randomUUID(),
  expect = [201],
  endpoint = '/checkins',
  eventId,
  label,
} = {}) {
  const payload = endpoint === '/checkins/manual'
    ? { eventId: eventId ?? S.eventId, scanId, idempotencyKey: key }
    : { scanId, idempotencyKey: key };
  const r = await http('POST', `${P}${endpoint}`, {
    token: counter.token,
    body: payload,
    label: label ?? `POST ${endpoint}`,
    expect,
  });
  r.orderId = orderId;
  r.key = key;
  if (r.status === 201) {
    S.created201++;
    S.perAttendee.set(orderId, (S.perAttendee.get(orderId) ?? 0) + 1);
  } else if (r.status === 404 && r.code === 'INVALID_CODE') {
    S.obsInvalid++;
  } else if (r.status === 403 && r.code === 'EVENT_INACTIVE') {
    S.obsInactive++;
  }
  return r;
}

async function readSummary() {
  const r = await admin('GET', `${P}/reports/summary?eventId=${S.eventId}`, undefined, { label: 'probe' });
  const d = r.json?.data;
  if (!r.ok || !d) return null;
  return {
    entries: d.entries?.total,
    unique: d.entries?.uniqueAttendees,
    accepted: d.attempts?.accepted,
    invalid: d.attempts?.byStatus?.INVALID_CODE ?? 0,
    inactive: d.attempts?.byStatus?.EVENT_INACTIVE ?? 0,
  };
}

async function findCounterByCode(counterId) {
  let page = 1;
  let totalPages = 1;
  do {
    const l = await admin('GET', `${P}/admin/counters?q=${encodeURIComponent(counterId)}&pageSize=100&page=${page}`, undefined, { label: 'probe' });
    if (!l.ok) return null;
    const match = l.json?.data?.items?.find((x) => x.counterId === counterId);
    if (match) return match;
    totalPages = l.json?.data?.pagination?.totalPages ?? 1;
    page++;
  } while (page <= totalPages);
  return null;
}

// ------------------------------------------------------------------ setup
async function setup() {
  startPhase('setup');
  const login = await http('POST', `${P}/auth/admin/login`, {
    body: { email: CFG.adminEmail, password: CFG.adminPassword },
    label: 'POST /auth/admin/login',
  });
  if (!login.ok) throw new Error(`Admin login failed: ${login.status} ${login.code} ${login.json?.message ?? ''}`);
  S.adminToken = login.json.data.token;

  const ev = await admin('GET', `${P}/admin/events`);
  if (!ev.ok || !Array.isArray(ev.json?.data) || ev.json.data.length === 0) {
    throw new Error('No events exist; create an event before running this test');
  }
  S.origActiveEventId = ev.json.data.find((e) => e.status === 'ACTIVE')?.id ?? null;
  if (CFG.eventId) {
    S.event = ev.json.data.find((e) => e.id === CFG.eventId);
    if (!S.event) throw new Error(`Event --event-id ${CFG.eventId} not found`);
  } else {
    S.event = ev.json.data.find((e) => e.id === S.origActiveEventId) ?? ev.json.data[0];
  }
  S.eventId = S.event.id;
  log(`Target event: "${S.event.eventName}" (${S.event.id}), date=${S.event.eventDate}, status=${S.event.status}`);

  if (CFG.manageEvent) {
    const a = await admin('PATCH', `${P}/admin/events/${S.eventId}/status`, { status: 'ACTIVE' }, { label: 'ADMIN PATCH /admin/events/:id/status (activate)' });
    if (!a.ok) throw new Error(`Cannot activate event: ${a.status} ${a.code}`);
  } else if (S.event.status !== 'ACTIVE') {
    throw new Error(`Event ${S.eventId} is not ACTIVE and --no-manage-event was given`);
  }

  // Fetch event dynamic fields so attendee creation satisfies any required fields automatically.
  const fieldsRes = await admin('GET', `${P}/admin/events/${S.eventId}/attendee-fields`, undefined, { label: 'probe' });
  if (fieldsRes.ok && Array.isArray(fieldsRes.json?.data)) {
    S.requiredFields = fieldsRes.json.data.filter((f) => f.isRequired && f.isActive);
  }

  // Counters: create or reuse, ensure enabled + password reset (revokes stale session) + assigned to target event.
  const counterNums = Array.from({ length: CFG.counters }, (_, i) => i + 1);
  await pool(counterNums, Math.min(CFG.setupConcurrency, 10), async (n) => {
    const p = String(n).padStart(2, '0');
    const c = { n, counterId: `LT_COUNTER_${p}`, loginId: `LT_LOGIN_${p}`, id: null, token: null };
    const createBody = {
      eventId: S.eventId,
      counterId: c.counterId,
      loginId: c.loginId,
      password: COUNTER_PASSWORD,
      assignedOperator: `LoadTest Operator ${n}`,
      isEnabled: true,
    };
    const r = await admin('POST', `${P}/admin/counters`, createBody, { expect: [201, 409], label: 'POST /admin/counters' });
    if (r.status === 201) {
      c.id = r.json.data.id;
    } else {
      const existing = await findCounterByCode(c.counterId);
      if (!existing) throw new Error(`Counter ${c.counterId} returned 409 but could not be located`);
      c.id = existing.id;
      await admin('PATCH', `${P}/admin/counters/${c.id}/status`, { isEnabled: true }, { label: 'PATCH /admin/counters/:id/status' });
      // Reset password first to revoke any active session so event reassignment succeeds if needed.
      await admin('POST', `${P}/admin/counters/${c.id}/reset-password`, { password: COUNTER_PASSWORD }, { label: 'POST /admin/counters/:id/reset-password' });
      if (existing.eventId !== S.eventId) {
        const moved = await admin('PUT', `${P}/admin/counters/${c.id}`, { eventId: S.eventId }, { label: 'PUT /admin/counters/:id' });
        if (!moved.ok) throw new Error(`Failed to reassign ${c.counterId} to event ${S.eventId}: ${moved.status} ${moved.code}`);
      }
    }
    S.counters.push(c);
  });
  S.counters.sort((a, b) => a.n - b.n);

  // Attendees via event-scoped endpoint (always returns immutable scanId).
  const ids = Array.from({ length: CFG.attendees }, (_, i) => `LT${RUN_ID}-${String(i + 1).padStart(5, '0')}`);
  let createdCount = 0;
  const progressStep = CFG.attendees >= 500 ? 250 : 100;
  await pool(ids, CFG.setupConcurrency, async (orderId, i) => {
    const customValues = buildRequiredCustomValues(S.requiredFields, i + 1);
    const body = { orderId, name: `Load Tester ${i + 1}`, customValues };
    const r = await admin('POST', `${P}/admin/events/${S.eventId}/attendees`, body, {
      expect: [201],
      label: 'POST /admin/events/:eventId/attendees',
    });
    if (r.status !== 201) {
      throw new Error(`Cannot create attendee ${orderId}: ${r.status} ${JSON.stringify(r.json?.error ?? r.json)}`);
    }
    const scanId = r.json?.data?.scanId;
    if (typeof scanId !== 'string' || scanId.length !== 10) {
      throw new Error(`Attendee ${orderId} response missing valid 10-char scanId: ${JSON.stringify(r.json?.data)}`);
    }
    S.attendees.push({ orderId, scanId, id: r.json.data.id });
    createdCount++;
    if (createdCount % progressStep === 0 || createdCount === CFG.attendees) {
      log(`  attendees created: ${createdCount}/${CFG.attendees}`);
    }
  });
  log(`Ready: ${S.attendees.length} attendees (prefix LT${RUN_ID}-), ${S.counters.length} counters`);

  // Login storm: all counters authenticate simultaneously.
  startPhase('setup: login storm (all counters at once)');
  await Promise.all(S.counters.map(async (c) => {
    let r = await http('POST', `${P}/auth/counter/login`, {
      body: { loginId: c.loginId, password: COUNTER_PASSWORD },
      expect: [200, 409],
      label: 'POST /auth/counter/login',
    });
    if (r.status === 409) {
      await admin('POST', `${P}/admin/counters/${c.id}/reset-password`, { password: COUNTER_PASSWORD }, { label: 'POST /admin/counters/:id/reset-password' });
      r = await http('POST', `${P}/auth/counter/login`, {
        body: { loginId: c.loginId, password: COUNTER_PASSWORD },
        label: 'POST /auth/counter/login',
      });
    }
    if (!r.ok) throw new Error(`Counter login failed for ${c.loginId}: ${r.status} ${r.code}`);
    c.token = r.json.data.token;
  }));

  // Verify order ID lookup works while active and returns all created test attendees.
  const lookupProbe = await http('GET', `${P}/checkins/attendees`, { token: S.counters[0].token, label: 'GET /checkins/attendees (setup)' });
  if (lookupProbe.ok && Array.isArray(lookupProbe.json?.data)) {
    log(`Active lookup list size: ${lookupProbe.json.data.length} attendees (${(lookupProbe.bytes / 1024).toFixed(1)} KB, ${Math.round(lookupProbe.ms)} ms)`);
  }

  S.baseline = await readSummary();
  log(`Baseline (event ${S.eventId}): entries=${S.baseline?.entries ?? '?'}, accepted=${S.baseline?.accepted ?? '?'}, invalid=${S.baseline?.invalid ?? '?'}, inactive=${S.baseline?.inactive ?? '?'}`);
}

// ------------------------------------------------------------------ phases
async function phaseA() {
  startPhase('A: gate rush - every attendee once, all counters back-to-back');
  const shuffled = [...S.attendees].sort(() => Math.random() - 0.5);
  await Promise.all(S.counters.map(async (c, k) => {
    for (const a of shuffled.filter((_, i) => i % S.counters.length === k)) {
      await scan(c, a.scanId, { orderId: a.orderId, expect: [201] });
      if (CFG.thinkMs) await sleep(CFG.thinkMs);
    }
  }));
}

async function phaseR() {
  for (const concurrency of CFG.ramp) {
    startPhase(`R: saturation ramp @ concurrency=${concurrency} (${CFG.rampRequests} scans)`);
    const t0 = performance.now();
    const items = Array.from({ length: CFG.rampRequests }, (_, i) => i);
    const stepRecs = [];
    await pool(items, concurrency, async (idx) => {
      const c = S.counters[idx % S.counters.length];
      const a = S.attendees[idx % S.attendees.length];
      const r = await scan(c, a.scanId, { orderId: a.orderId, expect: [201], label: `POST /checkins (ramp c=${concurrency})` });
      stepRecs.push(r);
    });
    const sec = (performance.now() - t0) / 1000;
    const s = stats(stepRecs, sec);
    const errPct = s.n ? +((s.unexpected / s.n) * 100).toFixed(1) : 0;
    rampResults.push({ concurrency, requests: s.n, sec: +sec.toFixed(2), rps: s.rps, p50: s.p50, p95: s.p95, p99: s.p99, max: s.max, unexpected: s.unexpected, errPct, byStatus: s.byStatus });
    log(`  c=${concurrency}: rps=${s.rps}  p50=${s.p50}ms  p95=${s.p95}ms  p99=${s.p99}ms  max=${s.max}ms  err=${s.unexpected}/${s.n} (${errPct}%)`);
  }
}

async function phaseB() {
  startPhase(`B: thundering herd - ${CFG.herd} scans released simultaneously`);
  await Promise.all(Array.from({ length: CFG.herd }, (_, i) => {
    const a = S.attendees[i % S.attendees.length];
    return scan(pick(S.counters), a.scanId, { orderId: a.orderId, expect: [201] });
  }));
}

async function phaseC() {
  const n = Math.min(CFG.retryGroups, S.attendees.length);
  if (n === 0) return;
  startPhase(`C: retry storm - ${n} scans x 5 identical concurrent requests`);
  await Promise.all(S.attendees.slice(0, n).map(async (a) => {
    const c = pick(S.counters);
    const key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 5 }, () => http('POST', `${P}/checkins`, {
      token: c.token,
      body: { scanId: a.scanId, idempotencyKey: key },
      expect: [200, 201],
      label: 'POST /checkins (same key x5)',
    })));
    const created = rs.filter((r) => r.status === 201).length;
    const entryIds = new Set(rs.filter((r) => r.ok && r.json?.data?.entry?.id).map((r) => r.json.data.entry.id));
    if (created) {
      S.created201 += created;
      S.perAttendee.set(a.orderId, (S.perAttendee.get(a.orderId) ?? 0) + created);
    }
    if (created !== 1 || entryIds.size !== 1 || !rs.every((r) => r.ok)) {
      S.idemFailures.push({ phase: 'C', orderId: a.orderId, statuses: rs.map((r) => r.status), codes: rs.map((r) => r.code), created, distinctEntryIds: entryIds.size });
    }
  }));
}

async function phaseD() {
  if (CFG.mixed === 0) return;
  startPhase(`D: mixed chaos - ${CFG.mixed} actions @ ${CFG.mixedConcurrency} parallel + ${CFG.pollers} admin pollers`);
  let stop = false;
  let lookupCount = 0;

  const adminPollers = Array.from({ length: CFG.pollers }, async () => {
    while (!stop) {
      await Promise.all([
        admin('GET', `${P}/reports/summary?eventId=${S.eventId}`, undefined, { label: 'ADMIN GET /reports/summary' }),
        admin('GET', `${P}/reports/entries?eventId=${S.eventId}&pageSize=100`, undefined, { label: 'ADMIN GET /reports/entries?pageSize=100' }),
        admin('GET', `${P}/reports/attempts?eventId=${S.eventId}&pageSize=50`, undefined, { label: 'ADMIN GET /reports/attempts?pageSize=50' }),
        admin('GET', `${P}/admin/counters`, undefined, { label: 'ADMIN GET /admin/counters' }),
      ]);
      await sleep(250);
    }
  });

  const actions = Array.from({ length: CFG.mixed }, () => {
    const x = rand(100);
    if (x < 55) return 'valid';
    if (x < 61) return 'manual';
    if (x < 70) return 'invalid';
    if (x < 78) return 'double';
    if (x < 86) return 'retry';
    if (x < 96) return 'read';
    return 'lookup';
  });

  let done = 0;
  const progressStep = CFG.mixed >= 1000 ? Math.floor(CFG.mixed / 5) : 0;

  await pool(actions, CFG.mixedConcurrency, async (type) => {
    const c = pick(S.counters);
    const a = pick(S.attendees);
    if (type === 'valid') {
      await scan(c, a.scanId, { orderId: a.orderId, expect: [201] });
    } else if (type === 'manual') {
      if (rand(2) === 0) {
        await scan(c, a.scanId, { orderId: a.orderId, endpoint: '/checkins/manual', eventId: S.eventId, expect: [201] });
      } else {
        await scan(c, a.scanId, { endpoint: '/checkins/manual', eventId: randomUUID(), expect: [404], label: 'POST /checkins/manual (wrong event)' });
      }
    } else if (type === 'invalid') {
      // Half realistic 10-char misses (hit DB index), half malformed lengths (short-circuit).
      const badCode = rand(2) === 0 ? fakeScanId10() : `NOPE-${randomUUID().slice(0, 8)}`;
      await scan(c, badCode, { expect: [404], label: 'POST /checkins (invalid)' });
    } else if (type === 'double') {
      await Promise.all([
        scan(c, a.scanId, { orderId: a.orderId, expect: [201] }),
        scan(c, a.scanId, { orderId: a.orderId, expect: [201] }),
      ]);
    } else if (type === 'retry') {
      const first = await scan(c, a.scanId, { orderId: a.orderId, expect: [201] });
      if (first.status === 201 && first.json?.data?.entry?.id) {
        const again = await Promise.all([1, 2].map(() => http('POST', `${P}/checkins`, {
          token: c.token,
          body: { scanId: a.scanId, idempotencyKey: first.key },
          expect: [200],
          label: 'POST /checkins (replay)',
        })));
        for (const r of again) {
          if (r.status === 201) {
            S.created201++;
            S.perAttendee.set(a.orderId, (S.perAttendee.get(a.orderId) ?? 0) + 1);
          }
        }
        if (!again.every((r) => r.ok && r.json?.data?.entry?.id === first.json.data.entry.id && r.json?.data?.replayed === true)) {
          S.idemFailures.push({ phase: 'D', orderId: a.orderId, statuses: again.map((r) => r.status), codes: again.map((r) => r.code) });
        }
      }
    } else if (type === 'lookup' && lookupCount < CFG.lookupMax) {
      lookupCount++;
      await http('GET', `${P}/checkins/attendees`, { token: c.token, label: 'COUNTER GET /checkins/attendees' });
    } else {
      await http('GET', `${P}/checkins/history?pageSize=25`, { token: c.token, label: 'COUNTER GET /checkins/history' });
      await http('GET', `${P}/checkins/last-accepted`, { token: c.token, label: 'COUNTER GET /checkins/last-accepted' });
    }
    done++;
    if (progressStep && done % progressStep === 0) log(`  mixed chaos progress: ${done}/${CFG.mixed}`);
  });

  stop = true;
  await Promise.all(adminPollers);
}

async function phaseSoak() {
  if (CFG.soakSec <= 0) return;
  startPhase(`S: sustained soak - ${CFG.soakSec}s @ ${CFG.soakConcurrency} workers`);
  const endAt = performance.now() + CFG.soakSec * 1000;
  let count = 0;
  await Promise.all(Array.from({ length: CFG.soakConcurrency }, async (_, k) => {
    const c = S.counters[k % S.counters.length];
    while (performance.now() < endAt) {
      const a = pick(S.attendees);
      await scan(c, a.scanId, { orderId: a.orderId, expect: [201], label: 'POST /checkins (soak)' });
      count++;
    }
  }));
  log(`  soak completed: ${count} scans`);
}

async function phaseE() {
  startPhase('E: deactivation race - per-counter scanning & lookup while event is deactivated');
  let stop = false;
  const scans = [];
  const workers = S.counters.map(async (c) => {
    while (!stop) {
      const attendee = pick(S.attendees);
      scans.push(await scan(c, attendee.scanId, { orderId: attendee.orderId, expect: [201, 403] }));
    }
  });

  await sleep(2000);
  const d = await admin('PATCH', `${P}/admin/events/${S.eventId}/status`, { status: 'INACTIVE' }, {
    label: 'ADMIN PATCH /events/:id/status (deactivate)',
  });
  if (!d.ok) {
    stop = true;
    await Promise.all(workers);
    throw new Error(`Deactivation request failed: ${d.status} ${d.code}`);
  }

  // While inactive, order ID lookup MUST also be blocked with 403 EVENT_INACTIVE.
  const inactiveLookup = await http('GET', `${P}/checkins/attendees`, {
    token: S.counters[0].token,
    expect: [403],
    label: 'COUNTER GET /checkins/attendees (inactive)',
  });
  S.deactLookupBlocked = inactiveLookup.status === 403 && inactiveLookup.code === 'EVENT_INACTIVE';

  await sleep(2000);
  stop = true;
  await Promise.all(workers);

  // Compare monotonic timestamps so NTP/clock jitter never causes false positives/negatives.
  S.deactViolations = scans.filter((s) => s.startMono > d.endMono && s.status === 201);
  S.deactInfo = {
    total: scans.length,
    deactivateLatencyMs: Math.round(d.ms),
    acceptedBefore: scans.filter((s) => s.status === 201 && s.startMono <= d.endMono).length,
    inFlightAcceptedWhileDeactivating: scans.filter((s) => s.status === 201 && s.startMono <= d.endMono && s.endMono > d.endMono).length,
    rejectedInactive: scans.filter((s) => s.code === 'EVENT_INACTIVE').length,
    inactiveLookupStatus: inactiveLookup.status,
    inactiveLookupCode: inactiveLookup.code,
  };

  const re = await admin('PATCH', `${P}/admin/events/${S.eventId}/status`, { status: 'ACTIVE' }, {
    label: 'ADMIN PATCH /events/:id/status (reactivate)',
  });
  if (!re.ok) throw new Error(`Re-activation failed: ${re.status} ${re.code}`);

  const afterScan = await scan(S.counters[0], S.attendees[0].scanId, { orderId: S.attendees[0].orderId, expect: [201] });
  S.reactivationWorks = afterScan.status === 201;

  const afterLookup = await http('GET', `${P}/checkins/attendees`, {
    token: S.counters[0].token,
    expect: [200],
    label: 'COUNTER GET /checkins/attendees (reactivated)',
  });
  S.reactivationLookupWorks = afterLookup.status === 200;
}

// ------------------------------------------------------------------ audit
async function audit() {
  startPhase('audit: compare event-scoped database totals with client observations');
  const now = await readSummary();
  const b = S.baseline;
  if (!now || !b || b.entries === undefined || now.entries === undefined) {
    check('DB totals vs client observations', null, 'could not read /reports/summary in expected shape');
  } else {
    check('Entries in DB == scans accepted (HTTP 201) by client', now.entries - b.entries === S.created201,
      `db +${now.entries - b.entries}, client ${S.created201}`);
    check('ACCEPTED audit attempts == entries', now.accepted - b.accepted === now.entries - b.entries,
      `attempts +${now.accepted - b.accepted}, entries +${now.entries - b.entries}`);
    check('INVALID_CODE attempts in DB == invalid scans observed', now.invalid - b.invalid === S.obsInvalid,
      `db +${now.invalid - b.invalid}, client ${S.obsInvalid}`);
    check('EVENT_INACTIVE attempts in DB == inactive rejections observed', now.inactive - b.inactive === S.obsInactive,
      `db +${now.inactive - b.inactive}, client ${S.obsInactive}`);
  }

  const dbCounts = new Map();
  let page = 1;
  let pages = 1;
  let readOk = true;
  do {
    const r = await admin('GET', `${P}/reports/consolidated?eventId=${S.eventId}&pageSize=100&page=${page}&sortBy=orderId`, undefined, {
      label: 'ADMIN GET /reports/consolidated',
    });
    if (!r.ok || !Array.isArray(r.json?.data?.items)) { readOk = false; break; }
    for (const it of r.json.data.items) dbCounts.set(it.orderId, it.totalEntries);
    pages = r.json.data.pagination?.totalPages ?? 1;
    page++;
  } while (page <= pages);

  if (!readOk) {
    check('Per-attendee entry counts', null, 'consolidated report not readable');
  } else {
    const bad = S.attendees.filter((a) => (dbCounts.get(a.orderId) ?? 0) !== (S.perAttendee.get(a.orderId) ?? 0));
    check(`Per-attendee entry counts match for all ${S.attendees.length} test attendees`, bad.length === 0,
      bad.slice(0, 5).map((a) => `${a.orderId}: db ${dbCounts.get(a.orderId) ?? 0} vs client ${S.perAttendee.get(a.orderId) ?? 0}`).join('; '));
  }

  check('Retry storms / replays: same key never created a 2nd entry, all replays identical', S.idemFailures.length === 0,
    S.idemFailures.slice(0, 3).map((f) => JSON.stringify(f)).join(' '));

  if (CFG.skipDeactivation) {
    check('No scan accepted after deactivation', null, 'phase E skipped');
  } else {
    check('No scan accepted by a request started after deactivation returned', S.deactViolations.length === 0,
      `violations: ${S.deactViolations.length}, ${JSON.stringify(S.deactInfo)}`);
    check('GET /checkins/attendees blocked with 403 EVENT_INACTIVE while inactive', S.deactLookupBlocked === true,
      `status=${S.deactInfo?.inactiveLookupStatus} code=${S.deactInfo?.inactiveLookupCode}`);
    check('Event re-activation restores scanning & order ID lookup', S.reactivationWorks === true && S.reactivationLookupWorks === true,
      `scan=${S.reactivationWorks}, lookup=${S.reactivationLookupWorks}`);
  }
}

// ------------------------------------------------------------------ cleanup / restore
async function restoreAndCleanup() {
  startPhase('cleanup');
  try {
    await Promise.all(S.counters.filter((c) => c.token).map((c) =>
      http('POST', `${P}/auth/counter/logout`, { token: c.token, expect: [200, 401], label: 'POST /auth/counter/logout' })));

    if (CFG.cleanup && S.adminToken && S.eventId) {
      await pool(S.attendees, Math.min(CFG.setupConcurrency, 15), (a) =>
        admin('DELETE', `${P}/admin/events/${S.eventId}/attendees/${a.id}`, undefined, {
          expect: [200, 404],
          label: 'DELETE /admin/events/:eventId/attendees/:id',
        }));
      await pool(S.counters.filter((c) => c.id), 10, (c) =>
        admin('PATCH', `${P}/admin/counters/${c.id}/status`, { isEnabled: false }, {
          label: 'PATCH /admin/counters/:id/status',
        }));
      log(`Archived ${S.attendees.length} test attendees (soft-delete) and disabled ${S.counters.length} test counters.`);
    }

    if (CFG.manageEvent && S.event && S.adminToken) {
      if (S.origActiveEventId) {
        await admin('PATCH', `${P}/admin/events/${S.origActiveEventId}/status`, { status: 'ACTIVE' }, { label: 'ADMIN PATCH /events/:id/status (restore)' });
        log(`Restored previously active event: ${S.origActiveEventId}`);
      } else {
        await admin('PATCH', `${P}/admin/events/${S.eventId}/status`, { status: 'INACTIVE' }, { label: 'ADMIN PATCH /events/:id/status (restore)' });
        log('No event was active before the load test; target event deactivated again.');
      }
    }
  } catch (e) {
    console.error('Cleanup problem:', e.message);
  }
  endPhase();
}

// ------------------------------------------------------------------ reporting
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0);
function stats(rs, sec) {
  const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
  const bytes = rs.map((r) => r.bytes ?? 0).sort((a, b) => a - b);
  const byStatus = {};
  for (const r of rs) {
    const k = r.status === 0 ? r.code : `${r.status}${r.code ? ':' + r.code : ''}`;
    byStatus[k] = (byStatus[k] ?? 0) + 1;
  }
  const unexpected = rs.filter((r) => !r.ok).length;
  return {
    n: rs.length,
    rps: sec ? +(rs.length / sec).toFixed(1) : 0,
    unexpected,
    errPct: rs.length ? +((unexpected / rs.length) * 100).toFixed(1) : 0,
    avg: +(ms.reduce((a, b) => a + b, 0) / (ms.length || 1)).toFixed(0),
    p50: +pct(ms, 50).toFixed(0),
    p90: +pct(ms, 90).toFixed(0),
    p95: +pct(ms, 95).toFixed(0),
    p99: +pct(ms, 99).toFixed(0),
    max: +(ms[ms.length - 1] ?? 0).toFixed(0),
    avgKB: +((bytes.reduce((a, b) => a + b, 0) / (bytes.length || 1)) / 1024).toFixed(1),
    maxKB: +((bytes[bytes.length - 1] ?? 0) / 1024).toFixed(1),
    byStatus,
  };
}
const col = (v, w) => String(v).padEnd(w).slice(0, w);

function report() {
  log('\n' + '='.repeat(126));
  log('LATENCY (ms) PER PHASE / ENDPOINT   (unexp = responses outside expected status set)');
  log('='.repeat(126));
  const out = [];
  for (const ph of phases) {
    const rs = records.filter((r) => r.phase === ph.name);
    if (!rs.length) continue;
    log(`\n[${ph.name}]  ${ph.sec.toFixed(1)}s, peak in-flight ${ph.maxInflight}`);
    log(col('endpoint', 48) + col('n', 6) + col('rps', 7) + col('unexp', 6) + col('avg', 6) + col('p50', 6) + col('p90', 6) + col('p95', 6) + col('p99', 6) + col('max', 7) + col('avgKB', 7) + 'statuses');
    for (const l of [...new Set(rs.map((r) => r.label))]) {
      const s = stats(rs.filter((r) => r.label === l), ph.sec);
      out.push({ phase: ph.name, label: l, ...s });
      log(col(l, 48) + col(s.n, 6) + col(s.rps, 7) + col(s.unexpected, 6) + col(s.avg, 6) + col(s.p50, 6) + col(s.p90, 6) + col(s.p95, 6) + col(s.p99, 6) + col(s.max, 7) + col(s.avgKB, 7) + JSON.stringify(s.byStatus));
    }
  }
  if (rampResults.length) {
    log('\n' + '='.repeat(126));
    log('SATURATION RAMP CURVE (find where RPS plateaus or p95/errors spike)');
    log('='.repeat(126));
    log(col('concurrency', 14) + col('n', 7) + col('sec', 8) + col('rps', 8) + col('p50', 8) + col('p95', 8) + col('p99', 8) + col('max', 8) + col('err%', 8) + 'statuses');
    for (const r of rampResults) {
      log(col(r.concurrency, 14) + col(r.requests, 7) + col(r.sec, 8) + col(r.rps, 8) + col(r.p50, 8) + col(r.p95, 8) + col(r.p99, 8) + col(r.max, 8) + col(`${r.errPct}%`, 8) + JSON.stringify(r.byStatus));
    }
  }
  return out;
}

// ------------------------------------------------------------------ main
(async () => {
  log(`Tickmein load test  run=${RUN_ID}  profile=${CFG.profile}  target=${CFG.baseUrl}`);
  log(`attendees=${CFG.attendees} counters=${CFG.counters} herd=${CFG.herd} retryGroups=${CFG.retryGroups} mixed=${CFG.mixed}@${CFG.mixedConcurrency} pollers=${CFG.pollers} ramp=[${CFG.skipRamp ? 'skipped' : CFG.ramp.join(',')}] soak=${CFG.soakSec}s think=${CFG.thinkMs}ms`);
  let fatal = null;
  try {
    startPhase('warm-up');
    for (let i = 0; i < 3; i++) await http('GET', `${P}/health`, { label: 'GET /health (warm-up)' });
    await setup();
    await phaseA();
    if (!CFG.skipRamp) await phaseR();
    await phaseB();
    await phaseC();
    await phaseD();
    await phaseSoak();
    if (!CFG.skipDeactivation) await phaseE();
    await audit();
  } catch (e) {
    fatal = e;
    console.error('\nFATAL:', e.message);
  }
  await restoreAndCleanup();
  const table = report();

  const scanRecs = records.filter((r) => r.label.startsWith('POST /checkins'));
  const activePhaseSec = phases.filter((p) => /^[ABCDERS]:/.test(p.name)).reduce((a, p) => a + p.sec, 0);
  const scanStats = stats(scanRecs, activePhaseSec);
  const unexpected = records.filter((r) => !r.ok);
  const hard = unexpected.filter((r) => r.status === 0 || r.status >= 500);
  check(`No server errors / timeouts (5xx, network): ${hard.length} (allowed ${CFG.allowErrors})`, hard.length <= CFG.allowErrors,
    hard.length ? Object.entries(hard.reduce((m, r) => ((m[`${r.label} -> ${r.status || r.code}`] = (m[`${r.label} -> ${r.status || r.code}`] ?? 0) + 1), m), {})).slice(0, 5).map(([k, v]) => `${k} x${v}`).join('; ') : '');
  const other = unexpected.filter((r) => r.status !== 0 && r.status < 500);
  check(`No other unexpected responses (4xx incl. 429): ${other.length}`, other.length === 0,
    other.length ? [...new Set(other.map((r) => `${r.label} -> ${r.status}:${r.code}`))].slice(0, 5).join('; ') : '');

  // Latency gate covers steady-state / realistic phases (A gate rush, D mixed, E deactivation race).
  // Deliberate overload phases (R ramp, B herd, C retry storm) are reported, not gated.
  const gated = stats(records.filter((r) => r.label === 'POST /checkins' && /^[ADE]:/.test(r.phase)), 1);
  check(`Scan p95 latency in phases A/D/E ${gated.p95} ms <= ${CFG.p95Ms} ms`, gated.p95 <= CFG.p95Ms,
    `p50 ${gated.p50}, p99 ${gated.p99}, max ${gated.max} (n=${gated.n})`);

  log('\n' + '='.repeat(126));
  log(`OVERALL: ${records.length} requests | scans: ${scanStats.n} | scan rps: ${scanStats.rps} | entries created: ${S.created201} | scan p50/p95/p99/max = ${scanStats.p50}/${scanStats.p95}/${scanStats.p99}/${scanStats.max} ms`);
  const failed = checks.filter((c) => c.pass === false);
  log(failed.length || fatal ? `RESULT: FAIL (${failed.length} failed check${failed.length === 1 ? '' : 's'}${fatal ? ', fatal error' : ''})` : 'RESULT: PASS');

  const safeConfig = { ...CFG, adminPassword: undefined };
  fs.writeFileSync(CFG.reportFile, JSON.stringify({
    runId: RUN_ID,
    config: safeConfig,
    eventId: S.eventId,
    phases,
    rampResults,
    table,
    checks,
    deactivation: S.deactInfo,
    idempotencyFailures: S.idemFailures,
    fatal: fatal?.message ?? null,
  }, null, 2));
  log(`Report written to ${CFG.reportFile}`);
  process.exit(failed.length || fatal ? 1 : 0);
})();
