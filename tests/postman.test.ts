import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chai, afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/app';
import { COUNTER_PW, SCAN_EARLY, HEADER, makeAttendee, makeCounter, makeXlsx, pinClock, resetDb, seedEvent, unpinClock } from './helpers';

interface PItem { name: string; event?: { listen: string; script: { exec: string[] } }[]; request: {
  method: string; auth: { type: string; bearer?: { value: string }[] };
  url: { path: string[]; query?: { key: string; value: string; disabled?: boolean }[] };
  body?: { mode: string; raw?: string } } }
const collection = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../postman/Tickmein-Backend.postman_collection.json'), 'utf8'));
const items: PItem[] = collection.item.flatMap((f: { item: PItem[] }) => f.item);

const vars: Record<string, string> = Object.fromEntries(collection.variable.map((v: { key: string; value: string }) => [v.key, v.value]));
Object.assign(vars, { baseUrl: '', adminEmail: 'admin@checkmein.test', adminPassword: 'AdminPass#12345', counterLoginId: 'COUNTER_LOGIN_01', counterPassword: COUNTER_PW });
const sub = (s: string) => s.replace(/\{\{([^}]+)\}\}/g, (_m, k: string) => (k === '$guid' ? crypto.randomUUID() : (vars[k] ?? '')));

beforeAll(async () => {
  await resetDb(); pinClock(SCAN_EARLY); await seedEvent('INACTIVE');
  await makeCounter(1);
  for (let i = 1; i <= 3; i++) await makeAttendee(`EVENT-0000${i}`);
});
afterAll(() => unpinClock());

describe('Postman collection', () => {
  it('executes end-to-end against the real app: every request returns its expected status and passes its own test script', async () => {
    const results: string[] = [];
    for (const it of items) {
      const r = it.request;
      const q = (r.url.query ?? []).filter((x) => !x.disabled).map((x) => `${x.key}=${encodeURIComponent(sub(x.value))}`).join('&');
      const url = '/' + r.url.path.map(sub).join('/') + (q ? `?${q}` : '');
      let req = (request(app) as unknown as Record<string, (u: string) => request.Test>)[r.method.toLowerCase()](url);
      if (r.auth.type === 'bearer') req = req.set('Authorization', `Bearer ${sub(r.auth.bearer![0].value)}`);
      if (r.body?.mode === 'raw') req = req.set('Content-Type', 'application/json').send(sub(r.body.raw!));
      if (r.body?.mode === 'formdata') req = req.attach('file', await makeXlsx([HEADER, ['EVENT-70001', 'Import One', 'Co', '0001', 'VIP', 'one@example.com'], ['EVENT-70002', 'Import Two']]),
        { filename: 'a.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      if (/csv|xlsx/.test(q)) req = req.buffer(true).parse((res, cb) => { const ch: Buffer[] = []; res.on('data', (c: Buffer) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });

      const run = (kind: string, pm: unknown) => {
        const script = it.event?.find((e) => e.listen === kind)?.script.exec.join('\n');
        if (script) new Function('pm', script)(pm);
      };
      const store = { get: (k: string) => vars[k], set: (k: string, v: string) => { vars[k] = v; } };
      const shim = (res?: request.Response) => ({
        collectionVariables: store,
        variables: { replaceIn: (s: string) => sub(s) },
        expect: chai.expect,
        test: (name: string, fn: () => void) => { try { fn(); } catch (e) { throw new Error(`[${it.name}] "${name}" failed: ${(e as Error).message}`); } },
        response: res && { code: res.status, json: () => res.body },
      });
      run('prerequest', shim());
      // pre-request scripts run before the request body is built in Postman; our substitution happens at send time, so rebuild bodies that reference generated keys
      if (it.event?.some((e) => e.listen === 'prerequest') && r.body?.mode === 'raw') req = (request(app) as never as Record<string, (u: string) => request.Test>)[r.method.toLowerCase()](url)
        .set('Authorization', `Bearer ${sub(r.auth.bearer![0].value)}`).set('Content-Type', 'application/json').send(sub(r.body.raw!));
      const res = await req;
      run('test', shim(res));
      results.push(`${r.method} ${url.split('?')[0]} -> ${res.status}`);
    }
    expect(results).toHaveLength(items.length);
    expect(results.length).toBeGreaterThanOrEqual(45);
  });

  it('covers every route registered in the Express app', () => {
    const routes = new Set<string>();
    const walk = (stack: any[], prefix: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const l of stack) {
        if (l.route) for (const m of Object.keys(l.route.methods)) {
          const full = `${prefix}${l.route.path === '/' ? '' : l.route.path}` || '/';
          routes.add(`${m.toUpperCase()} ${full}`);
        } else if (l.name === 'router') {
          const mount = l.regexp.source
            .replace('\\/?(?=\\/|$)', '')
            .replace(/^\^/, '')
            .replace(/\\\//g, '/')
            .replace(/\(\?:\/\(\[\^\/]\+\?\)\)/g, '/:p');
          walk(l.handle.stack, prefix + (mount === '(?:)' ? '' : mount));
        }
      }
    };
    walk((app as any)._router.stack, ''); // eslint-disable-line @typescript-eslint/no-explicit-any
    const norm = (p: string) => {
      const n = p.replace(/:[A-Za-z]+/g, ':p').replace(/\{\{[^}]+\}\}/g, ':p').replace(/\/DAY_[12](?=\/|$)/, '/:p');
      return n === '' ? '/' : n;
    };
    const covered = new Set(items.map((i) => `${i.request.method} ${norm('/' + i.request.url.path.join('/'))}`));
    const missing = [...routes].filter((r) => { const [m, p] = r.split(' '); return !covered.has(`${m} ${norm(p)}`); });
    expect(routes.size).toBeGreaterThanOrEqual(35); // sanity: the route walker found the app routes
    expect(missing).toEqual([]);
  });
});
