#!/usr/bin/env node
/**
 * KRATU backend - WORST-CASE LOAD / CONSISTENCY TEST      (Node.js >= 18, zero dependencies)
 *
 * Simulates the door-opening rush: ~250 attendees, 20 counters, everyone scanned, then hammered harder than
 * any real event would, while admins poll the dashboard. After the load it AUDITS the database through the
 * admin API and proves no scan was lost, duplicated or accepted after the event was deactivated.
 *
 * !!  THIS TEST WRITES DATA (attendees, counters, entries, audit rows) and TEMPORARILY CHANGES THE EVENT
 * !!  CONFIG (dates/status, restored at the end). Run it against a STAGING DATABASE / NEON BRANCH, never
 * !!  against the real event data. Non-localhost targets require --confirm.
 *
 * USAGE
 *   node kratu-load-test.mjs --base-url https://your-app.vercel.app \
 *        --admin-email admin@example.com --admin-password '...' --confirm
 *   (or env vars BASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD)
 *
 * OPTIONS (defaults)
 *   --attendees 250        test attendees created for this run (unique prefix per run)
 *   --counters 20          test counters (LT_COUNTER_01.. created/reused, password reset by the script)
 *   --herd 250             scans fired in ONE simultaneous burst (phase B)
 *   --mixed 600            actions in the mixed chaos phase (phase D)
 *   --mixed-concurrency 40 parallel actions in phase D
 *   --pollers 3            concurrent admin dashboard pollers during phase D
 *   --think-ms 0           per-counter pause between scans in phase A (0 = absolute worst case)
 *   --p95-ms 2000          FAIL if scan p95 latency exceeds this (judged on phases A, D, E; B and C are overload: reported, not gated)
 *   --allow-errors 0       tolerated unexpected responses (5xx / timeouts / network errors)
 *   --timeout-ms 30000     per-request timeout
 *   --no-manage-event      do NOT touch event dates/status (event must already be ACTIVE on a valid day)
 *   --skip-deactivation    skip phase E
 *   --cleanup              delete test attendees at the end and disable test counters
 *   --confirm              required for non-localhost targets
 *
 * PHASES
 *   setup  admin login, event prep, create counters + attendees, 20 simultaneous counter logins (login storm)
 *   A      GATE RUSH      every attendee scanned once; all counters scan back-to-back, zero think time
 *   B      THUNDERING HERD   --herd scans released at the same instant, random counters (legit repeat scans)
 *   C      RETRY STORM    5 identical requests (same idempotency key) fired concurrently per scan -> exactly 1 entry
 *   D      MIXED CHAOS    valid / invalid code / double-fire / retry / history reads + admin dashboard polling
 *   E      DEACTIVATION RACE  continuous scanning while the admin deactivates the event; nothing may be
 *                          accepted by a request that STARTED after the deactivation response arrived
 *   audit  compares DB totals (summary + per-attendee consolidated report) with what the client observed
 *
 * Writes load-test-report-<runId>.json. Exit code 0 = all checks passed, 1 = a check failed.
 * Note: latency includes the network distance between THIS machine and the server; run it from a machine
 * (or cloud shell) in the same region as the deployment for server-side numbers.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

// ------------------------------------------------------------------ CLI / config
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, def) => {
  const i = argv.indexOf(`--${n}`);
  if (i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return process.env[n.toUpperCase().replace(/-/g, '_')] ?? def;
};
const CFG = {
  baseUrl: String(opt('base-url', 'http://localhost:3000')).replace(/\/+$/, ''),
  adminEmail: opt('admin-email'), adminPassword: opt('admin-password'),
  attendees: +opt('attendees', 250), counters: +opt('counters', 20),
  mixed: +opt('mixed', 600), mixedConcurrency: +opt('mixed-concurrency', 40), pollers: +opt('pollers', 3),
  thinkMs: +opt('think-ms', 0), p95Ms: +opt('p95-ms', 2000), allowErrors: +opt('allow-errors', 0),
  timeoutMs: +opt('timeout-ms', 30000),
  manageEvent: !flag('no-manage-event'), skipDeactivation: flag('skip-deactivation'), cleanup: flag('cleanup'), confirm: flag('confirm'),
};
CFG.herd = +opt('herd', CFG.attendees);
const COUNTER_PASSWORD = 'LoadTest#Pass123';

if (!CFG.adminEmail || !CFG.adminPassword) { console.error('Missing --admin-email / --admin-password'); process.exit(2); }
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(CFG.baseUrl);
if (!isLocal && !CFG.confirm) {
  console.error(`Refusing to run against ${CFG.baseUrl} without --confirm (this test writes data and temporarily changes the event).`);
  process.exit(2);
}

// ------------------------------------------------------------------ editable payload builders
// If your attendee create endpoint changed, adjust here. The script tries `name` first, then first/last name.
function attendeeBody(orderId, i, variant) {
  const base = {
    orderId, company: 'LoadTest Co', contactNo: `90000${String(i).padStart(5, '0')}`,
    registrationType: i % 10 === 0 ? 'VIP' : 'Delegate', email: `lt${i}@example.com`,
  };
  return variant === 'split'
    ? { ...base, firstName: `Load${i}`, lastName: 'Tester', mealPreference: i % 2 ? 'Veg' : 'Non-Veg' }
    : { ...base, name: `Load Tester ${i}` };
}

// ------------------------------------------------------------------ instrumentation
const RUN_ID = Date.now().toString(36).toUpperCase().slice(-5);
const records = [];
const phases = [];
let curPhase = null, inflight = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rand(a.length)];
const log = (...a) => console.log(...a);

function startPhase(name) {
  endPhase();
  curPhase = { name, t0: performance.now(), maxInflight: 0 };
  log(`\n>>> ${name}`);
}
function endPhase() {
  if (!curPhase) return;
  curPhase.sec = (performance.now() - curPhase.t0) / 1000;
  phases.push(curPhase); curPhase = null;
}

async function http(method, path, { token, body, label, expect = [200] } = {}) {
  const start = performance.now(), startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CFG.timeoutMs);
  let status = 0, json = null, code = null, headers = null;
  inflight++; if (curPhase) curPhase.maxInflight = Math.max(curPhase.maxInflight, inflight);
  try {
    const res = await fetch(CFG.baseUrl + path, {
      method, signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    status = res.status; headers = res.headers;
    const text = await res.text();
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    code = json?.error?.code ?? null;
  } catch (e) {
    code = e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
  } finally { clearTimeout(timer); inflight--; }
  const endedAt = Date.now(), ms = performance.now() - start;
  const ok = expect.includes(status);
  if (label !== 'probe') records.push({ phase: curPhase?.name ?? 'n/a', label: label ?? `${method} ${path.split('?')[0]}`, status, code, ms, ok, startedAt, endedAt });
  return { status, json, code, ms, ok, startedAt, endedAt, headers };
}

async function pool(items, concurrency, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) { const idx = i++; if (idx >= items.length) return; await fn(items[idx], idx); }
  }));
}

// ------------------------------------------------------------------ run state
const S = {
  adminToken: null, origEvent: null, counters: [], attendees: [], variant: 'name', hasLastAccepted: true,
  created201: 0, perAttendee: new Map(), obsInvalid: 0, obsInactive: 0,
  idemFailures: [], deactViolations: [], deactInfo: null, baseline: null,
};
const checks = [];
const check = (name, pass, detail = '') => { checks.push({ name, pass, detail }); log(`${pass === null ? 'SKIP' : pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  - ' + detail : ''}`); };
const admin = (method, path, body, opts = {}) => http(method, path, { token: S.adminToken, body, ...opts });
const P = '/api/v1';

/** One scan. Accounts every 201 as one real entry for that attendee. */
async function scan(counter, orderId, { key = randomUUID(), expect = [201], label = 'POST /checkins' } = {}) {
  const r = await http('POST', `${P}/checkins`, { token: counter.token, body: { orderId, idempotencyKey: key }, label, expect });
  r.orderId = orderId; r.key = key;
  if (r.status === 201) { S.created201++; S.perAttendee.set(orderId, (S.perAttendee.get(orderId) ?? 0) + 1); }
  else if (r.status === 404 && r.code === 'INVALID_CODE') S.obsInvalid++;
  else if (r.status === 403 && r.code === 'EVENT_INACTIVE') S.obsInactive++;
  return r;
}

// ------------------------------------------------------------------ setup
function todayIn(tz, plusDays = 0) {
  const d = new Date(Date.now() + plusDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

async function setup() {
  startPhase('setup');
  const login = await http('POST', `${P}/auth/admin/login`, { body: { email: CFG.adminEmail, password: CFG.adminPassword }, label: 'POST /auth/admin/login' });
  if (!login.ok) throw new Error(`Admin login failed: ${login.status} ${login.code} ${login.json?.message ?? ''}`);
  S.adminToken = login.json.data.token;

  const ev = await admin('GET', `${P}/admin/event`);
  if (!ev.ok) throw new Error('Cannot read event');
  S.origEvent = ev.json.data;
  const tz = S.origEvent.timezone, today = todayIn(tz);
  log(`Event "${S.origEvent.eventName}" ${S.origEvent.day1Date}..${S.origEvent.day2Date} ${tz}, status ${S.origEvent.status}; today there = ${today}`);
  if (CFG.manageEvent) {
    if (today !== S.origEvent.day1Date && today !== S.origEvent.day2Date) {
      const r = await admin('PUT', `${P}/admin/event`, { day1Date: today, day2Date: todayIn(tz, 1) });
      if (!r.ok) throw new Error(`Cannot move event dates: ${r.status} ${r.code}`);
      log(`Temporarily set event dates to ${today} / ${todayIn(tz, 1)} (restored at the end)`);
    }
    const a = await admin('PATCH', `${P}/admin/event/status`, { status: 'ACTIVE' });
    if (!a.ok) throw new Error('Cannot activate event');
  } else if (S.origEvent.status !== 'ACTIVE') throw new Error('Event is not ACTIVE and --no-manage-event was given');

  // counters
  await pool(Array.from({ length: CFG.counters }, (_, i) => i + 1), 5, async (n) => {
    const p = String(n).padStart(2, '0');
    const c = { n, counterId: `LT_COUNTER_${p}`, loginId: `LT_LOGIN_${p}`, deviceId: `LT_DEVICE_${p}`, id: null, token: null };
    const body = { counterId: c.counterId, deviceId: c.deviceId, loginId: c.loginId, password: COUNTER_PASSWORD,
      assignedOperator: `LoadTest Operator ${n}`, assignedEventDays: ['DAY_1', 'DAY_2'], isEnabled: true };
    const r = await admin('POST', `${P}/admin/counters`, body, { expect: [201, 409], label: 'POST /admin/counters' });
    if (r.status === 201) c.id = r.json.data.id;
    else {
      const l = await admin('GET', `${P}/admin/counters?q=${c.counterId}&pageSize=100`);
      c.id = l.json?.data?.items?.find((x) => x.counterId === c.counterId)?.id;
      if (!c.id) throw new Error(`Counter ${c.counterId} exists but could not be found`);
      await admin('PATCH', `${P}/admin/counters/${c.id}/status`, { isEnabled: true });
      await admin('POST', `${P}/admin/counters/${c.id}/reset-password`, { password: COUNTER_PASSWORD }, { label: 'POST /admin/counters/:id/reset-password' });
    }
    S.counters.push(c);
  });
  S.counters.sort((a, b) => a.n - b.n);

  // attendees
  const ids = Array.from({ length: CFG.attendees }, (_, i) => `LT${RUN_ID}-${String(i + 1).padStart(5, '0')}`);
  await pool(ids, 10, async (orderId, i) => {
    let r = await admin('POST', `${P}/admin/attendees`, attendeeBody(orderId, i + 1, S.variant), { expect: [201, 422], label: 'POST /admin/attendees' });
    if (r.status === 422 && S.variant === 'name') {
      const r2 = await admin('POST', `${P}/admin/attendees`, attendeeBody(orderId, i + 1, 'split'), { expect: [201, 422], label: 'POST /admin/attendees' });
      if (r2.status === 201) { S.variant = 'split'; r = r2; }
    }
    if (r.status !== 201) throw new Error(`Cannot create attendee ${orderId}: ${r.status} ${JSON.stringify(r.json?.error ?? r.json)} - adjust attendeeBody() at the top of this file`);
    S.attendees.push({ orderId, id: r.json.data.id });
  });
  log(`Created ${S.attendees.length} attendees (prefix LT${RUN_ID}-), ${S.counters.length} counters ready`);

  // login storm: all counters log in at the same instant
  startPhase('setup: login storm (all counters at once)');
  await Promise.all(S.counters.map(async (c) => {
    let r = await http('POST', `${P}/auth/counter/login`, { body: { loginId: c.loginId, password: COUNTER_PASSWORD }, expect: [200, 409], label: 'POST /auth/counter/login' });
    if (r.status === 409) { // a previous run left a live session: resetting the password revokes it
      await admin('POST', `${P}/admin/counters/${c.id}/reset-password`, { password: COUNTER_PASSWORD }, { label: 'POST /admin/counters/:id/reset-password' });
      r = await http('POST', `${P}/auth/counter/login`, { body: { loginId: c.loginId, password: COUNTER_PASSWORD }, label: 'POST /auth/counter/login' });
    }
    if (!r.ok) throw new Error(`Counter login failed for ${c.loginId}: ${r.status} ${r.code}`);
    c.token = r.json.data.token;
  }));

  const probe = await http('GET', `${P}/checkins/last-accepted`, { token: S.counters[0].token, expect: [200, 404], label: 'probe' });
  S.hasLastAccepted = probe.status === 200;
  S.baseline = await readSummary();
  log(`Baseline: entries=${S.baseline?.entries ?? '?'}, accepted attempts=${S.baseline?.accepted ?? '?'}`);
}

async function readSummary() {
  const r = await admin('GET', `${P}/reports/summary`, undefined, { label: 'probe' });
  const d = r.json?.data;
  if (!r.ok || !d) return null;
  return { entries: d.entries?.total, unique: d.entries?.uniqueAttendees, accepted: d.attempts?.accepted,
    invalid: d.attempts?.byStatus?.INVALID_CODE ?? 0, inactive: d.attempts?.byStatus?.EVENT_INACTIVE ?? 0 };
}

// ------------------------------------------------------------------ phases
async function phaseA() {
  startPhase('A: gate rush - every attendee once, all counters back-to-back');
  const shuffled = [...S.attendees].sort(() => Math.random() - 0.5);
  await Promise.all(S.counters.map(async (c, k) => {
    for (const a of shuffled.filter((_, i) => i % S.counters.length === k)) {
      await scan(c, a.orderId, { expect: [201] });
      if (CFG.thinkMs) await sleep(CFG.thinkMs);
    }
  }));
}

async function phaseB() {
  startPhase(`B: thundering herd - ${CFG.herd} scans released simultaneously`);
  await Promise.all(Array.from({ length: CFG.herd }, (_, i) =>
    scan(pick(S.counters), S.attendees[i % S.attendees.length].orderId, { expect: [201] })));
}

async function phaseC() {
  const n = Math.min(100, S.attendees.length);
  startPhase(`C: retry storm - ${n} scans x 5 identical concurrent requests`);
  await Promise.all(S.attendees.slice(0, n).map(async (a) => {
    const c = pick(S.counters), key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 5 }, () => http('POST', `${P}/checkins`, {
      token: c.token, body: { orderId: a.orderId, idempotencyKey: key }, expect: [200, 201], label: 'POST /checkins (same key x5)' })));
    const created = rs.filter((r) => r.status === 201).length;
    const entryIds = new Set(rs.filter((r) => r.ok).map((r) => r.json?.data?.entry?.id));
    if (created) { S.created201 += created; S.perAttendee.set(a.orderId, (S.perAttendee.get(a.orderId) ?? 0) + created); }
    if (created !== 1 || entryIds.size !== 1 || !rs.every((r) => r.ok)) {
      S.idemFailures.push({ orderId: a.orderId, statuses: rs.map((r) => r.status), created, distinctEntryIds: entryIds.size });
    }
  }));
}

async function phaseD() {
  startPhase(`D: mixed chaos - ${CFG.mixed} actions @ ${CFG.mixedConcurrency} parallel + ${CFG.pollers} admin pollers`);
  let stop = false;
  const adminPollers = Array.from({ length: CFG.pollers }, async () => {
    while (!stop) {
      await Promise.all([
        admin('GET', `${P}/reports/summary`, undefined, { label: 'ADMIN GET /reports/summary' }),
        admin('GET', `${P}/reports/entries?pageSize=100`, undefined, { label: 'ADMIN GET /reports/entries?pageSize=100' }),
        admin('GET', `${P}/reports/attempts?pageSize=50`, undefined, { label: 'ADMIN GET /reports/attempts?pageSize=50' }),
        admin('GET', `${P}/admin/counters`, undefined, { label: 'ADMIN GET /admin/counters' }),
      ]);
      await sleep(250);
    }
  });
  const actions = Array.from({ length: CFG.mixed }, () => {
    const x = rand(100);
    return x < 60 ? 'valid' : x < 70 ? 'invalid' : x < 80 ? 'double' : x < 90 ? 'retry' : 'read';
  });
  await pool(actions, CFG.mixedConcurrency, async (type) => {
    const c = pick(S.counters), a = pick(S.attendees);
    if (type === 'valid') await scan(c, a.orderId, { expect: [201] });
    else if (type === 'invalid') await scan(c, `NOPE-${randomUUID().slice(0, 8)}`, { expect: [404] });
    else if (type === 'double') await Promise.all([scan(c, a.orderId, { expect: [201] }), scan(c, a.orderId, { expect: [201] })]); // scanner double-fire: 2 legit entries
    else if (type === 'retry') {
      const first = await scan(c, a.orderId, { expect: [201] });
      const again = await Promise.all([1, 2].map(() => http('POST', `${P}/checkins`, { token: c.token,
        body: { orderId: a.orderId, idempotencyKey: first.key }, expect: [200], label: 'POST /checkins (replay)' })));
      if (!again.every((r) => r.ok && r.json?.data?.entry?.id === first.json?.data?.entry?.id)) S.idemFailures.push({ orderId: a.orderId, phase: 'D', statuses: again.map((r) => r.status) });
    } else {
      await http('GET', `${P}/checkins/history?pageSize=25`, { token: c.token, label: 'COUNTER GET /checkins/history' });
      if (S.hasLastAccepted) await http('GET', `${P}/checkins/last-accepted`, { token: c.token, label: 'COUNTER GET /checkins/last-accepted' });
    }
  });
  stop = true; await Promise.all(adminPollers);
}

async function phaseE() {
  startPhase('E: deactivation race - scanning continues while the event is deactivated');
  let stop = false;
  const scans = [];
  const workers = S.counters.map(async () => {
    while (!stop) scans.push(await scan(pick(S.counters), pick(S.attendees).orderId, { expect: [201, 403] }));
  });
  await sleep(2000);
  const d = await admin('PATCH', `${P}/admin/event/status`, { status: 'INACTIVE' }, { label: 'ADMIN PATCH /admin/event/status (deactivate)' });
  if (!d.ok) throw new Error('Deactivation request failed');
  await sleep(2000);
  stop = true; await Promise.all(workers);
  S.deactViolations = scans.filter((s) => s.startedAt > d.endedAt && s.status === 201);
  S.deactInfo = {
    total: scans.length, deactivatedAtMs: d.endedAt, deactivateLatencyMs: Math.round(d.ms),
    acceptedBefore: scans.filter((s) => s.status === 201 && s.startedAt <= d.endedAt).length,
    inFlightAcceptedWhileDeactivating: scans.filter((s) => s.status === 201 && s.startedAt <= d.endedAt && s.endedAt > d.endedAt).length,
    rejectedInactive: scans.filter((s) => s.code === 'EVENT_INACTIVE').length,
  };
  const re = await admin('PATCH', `${P}/admin/event/status`, { status: 'ACTIVE' });
  if (!re.ok) throw new Error('Re-activation failed');
  const after = await scan(S.counters[0], S.attendees[0].orderId, { expect: [201] });
  S.reactivationWorks = after.status === 201;
}

// ------------------------------------------------------------------ audit
async function audit() {
  startPhase('audit: compare database with what the client observed');
  const now = await readSummary();
  const b = S.baseline;
  if (!now || !b || b.entries === undefined || now.entries === undefined) {
    check('DB totals vs client observations', null, 'could not read /reports/summary in the expected shape');
  } else {
    check('Entries in DB == scans accepted (HTTP 201) by the client', now.entries - b.entries === S.created201,
      `db +${now.entries - b.entries}, client ${S.created201}`);
    check('ACCEPTED audit attempts == entries', now.accepted - b.accepted === now.entries - b.entries,
      `attempts +${now.accepted - b.accepted}, entries +${now.entries - b.entries}`);
    check('INVALID_CODE attempts in DB == invalid scans observed', now.invalid - b.invalid === S.obsInvalid, `db +${now.invalid - b.invalid}, client ${S.obsInvalid}`);
    check('EVENT_INACTIVE attempts in DB == inactive rejections observed', now.inactive - b.inactive === S.obsInactive, `db +${now.inactive - b.inactive}, client ${S.obsInactive}`);
  }
  // per-attendee exact counts
  const dbCounts = new Map();
  let page = 1, pages = 1, readOk = true;
  do {
    const r = await admin('GET', `${P}/reports/consolidated?pageSize=100&page=${page}&sortBy=orderId`, undefined, { label: 'ADMIN GET /reports/consolidated' });
    if (!r.ok) { readOk = false; break; }
    for (const it of r.json.data.items) dbCounts.set(it.orderId, it.totalEntries);
    pages = r.json.data.pagination?.totalPages ?? 1; page++;
  } while (page <= pages);
  if (!readOk) check('Per-attendee entry counts', null, 'consolidated report not readable');
  else {
    const bad = S.attendees.filter((a) => (dbCounts.get(a.orderId) ?? 0) !== (S.perAttendee.get(a.orderId) ?? 0));
    check(`Per-attendee entry counts match for all ${S.attendees.length} test attendees`, bad.length === 0,
      bad.slice(0, 5).map((a) => `${a.orderId}: db ${dbCounts.get(a.orderId) ?? 0} vs client ${S.perAttendee.get(a.orderId) ?? 0}`).join('; '));
  }
  check('Retry storms / replays: same key never created a 2nd entry, all replays identical', S.idemFailures.length === 0,
    S.idemFailures.slice(0, 3).map((f) => JSON.stringify(f)).join(' '));
  if (CFG.skipDeactivation) check('No scan accepted after deactivation', null, 'phase E skipped');
  else {
    check('No scan accepted by a request that started after deactivation returned', S.deactViolations.length === 0, `violations: ${S.deactViolations.length}, ${JSON.stringify(S.deactInfo)}`);
    check('Event re-activation restores scanning', S.reactivationWorks === true);
  }
}

// ------------------------------------------------------------------ cleanup / restore
async function restoreAndCleanup() {
  startPhase('cleanup');
  try {
    await Promise.all(S.counters.filter((c) => c.token).map((c) => http('POST', `${P}/auth/counter/logout`, { token: c.token, expect: [200, 401], label: 'POST /auth/counter/logout' })));
    if (CFG.cleanup) {
      await pool(S.attendees, 10, (a) => admin('DELETE', `${P}/admin/attendees/${a.id}`, undefined, { expect: [200, 409], label: 'DELETE /admin/attendees/:id' }));
      await Promise.all(S.counters.map((c) => admin('PATCH', `${P}/admin/counters/${c.id}/status`, { isEnabled: false }, { label: 'PATCH /admin/counters/:id/status' })));
    }
    if (CFG.manageEvent && S.origEvent && S.adminToken) {
      await admin('PUT', `${P}/admin/event`, { day1Date: S.origEvent.day1Date, day2Date: S.origEvent.day2Date });
      await admin('PATCH', `${P}/admin/event/status`, { status: S.origEvent.status });
      log(`Event restored: ${S.origEvent.day1Date}..${S.origEvent.day2Date}, ${S.origEvent.status}`);
    }
  } catch (e) { console.error('Cleanup problem:', e.message); }
  endPhase();
}

// ------------------------------------------------------------------ reporting
const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;
function stats(rs, sec) {
  const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
  const byStatus = {};
  for (const r of rs) { const k = r.status === 0 ? r.code : `${r.status}${r.code ? ':' + r.code : ''}`; byStatus[k] = (byStatus[k] ?? 0) + 1; }
  return { n: rs.length, rps: sec ? +(rs.length / sec).toFixed(1) : 0, unexpected: rs.filter((r) => !r.ok).length,
    avg: +(ms.reduce((a, b) => a + b, 0) / (ms.length || 1)).toFixed(0), p50: +pct(ms, 50).toFixed(0), p90: +pct(ms, 90).toFixed(0),
    p95: +pct(ms, 95).toFixed(0), p99: +pct(ms, 99).toFixed(0), max: +(ms[ms.length - 1] ?? 0).toFixed(0), byStatus };
}
const col = (v, w) => String(v).padEnd(w).slice(0, w);

function report() {
  log('\n' + '='.repeat(118));
  log('LATENCY (ms) PER PHASE / ENDPOINT   (unexp = responses outside the expected status set)');
  log('='.repeat(118));
  const out = [];
  for (const ph of phases) {
    const rs = records.filter((r) => r.phase === ph.name);
    if (!rs.length) continue;
    log(`\n[${ph.name}]  ${ph.sec.toFixed(1)}s, peak in-flight ${ph.maxInflight}`);
    log(col('endpoint', 46) + col('n', 6) + col('rps', 7) + col('unexp', 6) + col('avg', 6) + col('p50', 6) + col('p90', 6) + col('p95', 6) + col('p99', 6) + col('max', 7) + 'statuses');
    const labels = [...new Set(rs.map((r) => r.label))];
    for (const l of labels) {
      const s = stats(rs.filter((r) => r.label === l), ph.sec);
      out.push({ phase: ph.name, label: l, ...s });
      log(col(l, 46) + col(s.n, 6) + col(s.rps, 7) + col(s.unexpected, 6) + col(s.avg, 6) + col(s.p50, 6) + col(s.p90, 6) + col(s.p95, 6) + col(s.p99, 6) + col(s.max, 7) + JSON.stringify(s.byStatus));
    }
  }
  return out;
}

// ------------------------------------------------------------------ main
(async () => {
  log(`KRATU load test  run=${RUN_ID}  target=${CFG.baseUrl}`);
  log(`attendees=${CFG.attendees} counters=${CFG.counters} herd=${CFG.herd} mixed=${CFG.mixed}@${CFG.mixedConcurrency} pollers=${CFG.pollers} think=${CFG.thinkMs}ms`);
  let fatal = null;
  try {
    // warm-up: shows cold-start cost separately from steady state
    startPhase('warm-up');
    for (let i = 0; i < 3; i++) await http('GET', `${P}/health`, { label: 'GET /health (warm-up)' });
    await setup();
    await phaseA(); await phaseB(); await phaseC(); await phaseD();
    if (!CFG.skipDeactivation) await phaseE();
    await audit();
  } catch (e) { fatal = e; console.error('\nFATAL:', e.message); }
  await restoreAndCleanup();
  const table = report();

  const scanRecs = records.filter((r) => r.label.startsWith('POST /checkins'));
  const scanStats = stats(scanRecs, phases.filter((p) => /^[A-E]:/.test(p.name)).reduce((a, p) => a + p.sec, 0));
  const unexpected = records.filter((r) => !r.ok);
  const hard = unexpected.filter((r) => r.status === 0 || r.status >= 500);
  check(`No server errors / timeouts (5xx, network): ${hard.length} (allowed ${CFG.allowErrors})`, hard.length <= CFG.allowErrors,
    hard.length ? Object.entries(hard.reduce((m, r) => ((m[`${r.label} -> ${r.status || r.code}`] = (m[`${r.label} -> ${r.status || r.code}`] ?? 0) + 1), m), {})).slice(0, 4).map(([k, v]) => `${k} x${v}`).join('; ') : '');
  const other = unexpected.filter((r) => r.status !== 0 && r.status < 500);
  check(`No other unexpected responses (4xx incl. 429): ${other.length}`, other.length === 0,
    other.length ? [...new Set(other.map((r) => `${r.label} -> ${r.status}:${r.code}`))].slice(0, 4).join('; ') : '');
  // The latency gate covers the realistic phases only (A gate rush, D mixed, E deactivation race).
  // B (herd) and C (500 concurrent retries) are deliberate overload: their latency is reported, not gated.
  const gated = stats(records.filter((r) => r.label === 'POST /checkins' && /^[ADE]:/.test(r.phase)), 1);
  check(`Scan p95 latency in phases A/D/E ${gated.p95} ms <= ${CFG.p95Ms} ms`, gated.p95 <= CFG.p95Ms, `p50 ${gated.p50}, p99 ${gated.p99}, max ${gated.max} (n=${gated.n})`);

  log('\n' + '='.repeat(118));
  log(`OVERALL: ${records.length} requests | scans: ${scanStats.n} | entries created: ${S.created201} | scan p50/p95/p99/max = ${scanStats.p50}/${scanStats.p95}/${scanStats.p99}/${scanStats.max} ms`);
  const failed = checks.filter((c) => c.pass === false);
  log(failed.length || fatal ? `RESULT: FAIL (${failed.length} failed check${failed.length === 1 ? '' : 's'}${fatal ? ', fatal error' : ''})` : 'RESULT: PASS');

  const file = `load-test-report-${RUN_ID}.json`;
  fs.writeFileSync(file, JSON.stringify({ runId: RUN_ID, config: { ...CFG, adminPassword: undefined }, phases, table, checks, deactivation: S.deactInfo,
    idempotencyFailures: S.idemFailures, fatal: fatal?.message ?? null }, null, 2));
  log(`Report written to ${file}`);
  process.exit(failed.length || fatal ? 1 : 0);
})();
