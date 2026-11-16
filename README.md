# KRATU Event Check-in Backend

Express + TypeScript + Drizzle ORM + Neon PostgreSQL, deployed as a Vercel serverless function.
Two event days (20 and 21 Nov 2026, `Asia/Kolkata`), about 250 attendees, 20 Android check-in counters scanning Code 128 barcodes whose value is the attendee's **Order ID**.

> A barcode identifies an attendee; it is **not** a one-time ticket. Every legitimate scan creates its own entry. There is no PRESENT/ABSENT status anywhere: attendance is derived only from entry transactions.

---

## 1. Architecture

```
Android counters ──▶ Vercel function (api/index.ts) ──▶ Express app (src/app.ts) ──▶ Neon PostgreSQL
Admin dashboard  ──▶            (stateless, any instance can serve any request)
```

* **Modular monolith**: `src/modules/<module>/{routes,controller,service,schemas}`. Routes only wire middleware, controllers only translate HTTP, services hold all rules and all Drizzle queries.
* **Stateless**: sessions, import previews, idempotency keys and rate-limit counters all live in PostgreSQL. There is no in-memory shared state and no background job (session expiry is evaluated lazily from `expires_at`).
* **Authentication models**
  * *Admin*: one account from env vars (`ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`), HS256 JWT, no table. The same login route also accepts moderator emails.
  * *Moderator*: bcrypt credentials in `moderators`, stored with `role = moderator`, and HS256 JWTs with access to the same admin routes.
  * *Counter*: bcrypt credentials in `counters`; login creates a `counter_sessions` row; the JWT carries only the session id and `jti`. **Every protected request re-validates the session in the database** (enabled, not logged out, not expired, `jti` matches). Counter identity is never read from request input.
* **Layered guards**: `authenticateToken` (signature) → `authorize('admin'|'counter')` (role) → `requireCounterSession` (DB session). Admin tokens cannot reach counter routes and vice versa.
* **Validation / errors**: Zod on every input, one central error handler, uniform `{success, message, data|error}` envelope, no stack traces or SQL in responses.
* **Time**: all business-time decisions use `src/utils/clock.ts` (server clock; tests pin it to event days). Event day is computed in the event timezone, never in UTC.

### Check-in transaction (`src/modules/checkins/checkin.service.ts`)
```
replay check (same counter + idempotency key?) ──▶ return ORIGINAL result
BEGIN
  SELECT counter  FOR SHARE ┐ re-verify enabled + session valid under lock
  SELECT session  FOR SHARE ┘
  SELECT event    FOR SHARE   ← status read under lock, never cached
  event INACTIVE?        → audit EVENT_INACTIVE (attendee_id NULL, NO attendee lookup)
  today ∉ {day1, day2}?  → audit EVENT_NOT_ACTIVE_DATE
  counter not on today?  → audit COUNTER_NOT_ASSIGNED_TO_EVENT_DAY
  attendee by order_id?  → none: audit INVALID_CODE
  INSERT entry (+ snapshots) ; INSERT attempt ACCEPTED (entry_id)
COMMIT                                ← success is returned only after this
```
**Why deactivation is safe.** Admin activation/deactivation is a plain `UPDATE events`, which needs the row's exclusive lock. Scans hold a shared lock for their whole transaction, so the UPDATE waits for in-flight scans, and any scan that starts after it re-reads the committed status. A scan therefore can never be accepted after deactivation has taken effect (verified by a test that holds an uncommitted deactivation and proves a concurrent scan blocks, then is rejected).

**Idempotency.** `UNIQUE(counter_id, idempotency_key)` on both `entries` and `checkin_attempts`. A retry returns the original entry (HTTP 200, `data.replayed = true`). Concurrent duplicates race on the unique index; the loser rolls back and returns the winner's result. Only *definitive* outcomes (ACCEPTED, INVALID_CODE, EVENT_INACTIVE, EVENT_NOT_ACTIVE_DATE, COUNTER_NOT_ASSIGNED_TO_EVENT_DAY) remember the key. Transient failures (auth, rate limit, server error) never consume it, so a queued scan can be retried after re-login. A *new* scan must use a *new* key.

**Lock ordering.** Everything that mutates sessions locks the counter row first (same order as the check-in transaction) so logout/disable/login can never deadlock with scans.

## 2. Database relationships

```
events (1 row: KRATU)
counters 1───* counter_sessions
attendees 1───* entries *───1 counters          entries also → events, counter_sessions
checkin_attempts → attendees? counters? counter_sessions? events? entries?   (all nullable FKs)
import_previews, rate_limits  (support tables: persisted import state + shared rate limiting)
```
* Parent FKs use `ON DELETE CASCADE`: deleting an attendee, counter, session, or event removes dependent entries and scan attempts.
* `entries` and `checkin_attempts` carry **snapshots** (order id, name, operator, device, counter identifier), so later edits never rewrite history.
* **Audit update protection**: migration `0001_audit_immutability.sql` and `0003_cascade_deletes.sql` keep entries and scan attempts immutable for updates; deletes are allowed through cascading parent deletion.
* No unique constraint on `(attendee_id, event_day)`: repeat entries are the point.
* `counters.is_enabled` (admin permission) and `counters.live_status` (is there a valid session right now) are separate and never conflated.

## 3. Local development

Requirements: Node 20+, a PostgreSQL database (a free Neon project, or local Postgres).

```bash
npm install
cp .env.example .env          # fill in values (see below)
npm run hash-password         # prompts (hidden) -> prints ADMIN_PASSWORD_HASH='...'  paste into .env
npm run db:migrate            # apply SQL migrations (never automatic)
npm run db:seed               # KRATU event (INACTIVE) + 20 counters
npm run db:seed:dev           # OPTIONAL, development only: 25 demo attendees (refuses in production)
npm run dev                   # http://localhost:3000   (health: /api/v1/health)
```
Against a plain local Postgres set `DB_DRIVER=pg` in `.env` (Neon's WebSocket driver needs Neon). Production uses the default `DB_DRIVER=neon`.

Generate `JWT_SECRET`: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`

### Counter credentials
`npm run db:seed` generates a random 16-character password per counter, stores only the bcrypt hash, and writes the plaintext **once** to `seed-output/counter-credentials-<timestamp>.csv` (mode 0600, git-ignored). Hand each operator their login ID + password over a secure channel, then delete the file. Rotate any time with `POST /api/v1/admin/counters/:id/reset-password` (returns a generated password once and revokes the counter's sessions). The seed is idempotent and never overwrites existing counters.

### Environment variables
| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon **pooled** connection string |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH` | yes | bcrypt hash from `npm run hash-password` |
| `JWT_SECRET` | yes | ≥ 32 chars |
| `FRONTEND_URL` | yes | comma-separated CORS allowlist; native requests with no `Origin` are allowed |
| `NODE_ENV` | yes | `production` on Vercel |
| `DB_DRIVER` | no | `neon` (default) or `pg` |
| `ADMIN_JWT_EXPIRES_IN` | no | default `8h` |
| `COUNTER_SESSION_TTL_HOURS` | no | default `14` |
| `DUPLICATE_LOGIN_POLICY` | no | `reject` (default: 409 if a session is live) or `replace` (new login revokes the old session) |
| `MAX_UPLOAD_MB`, `MAX_IMPORT_ROWS`, `IMPORT_PREVIEW_TTL_MINUTES` | no | 5 / 5000 / 60 |
| `RATE_LIMIT_GLOBAL_PER_MIN`, `RATE_LIMIT_LOGIN_MAX`, `RATE_LIMIT_LOGIN_WINDOW_MIN`, `RATE_LIMIT_CHECKIN_PER_MIN` | no | 3000 / 10 / 15 / 120 |
| `BCRYPT_ROUNDS`, `LOG_LEVEL` | no | 10 / info |

Environment is validated with Zod at cold start; the process fails fast with a readable message (never printing secrets).

## 4. Tests

```bash
# needs a throw-away Postgres DB: TEST_DATABASE_URL (default postgres://postgres:postgres@localhost:5432/kratu_test)
npm run typecheck
npm test
```
The suite rebuilds the test schema from the real migration files and runs against real PostgreSQL (no mocks): 103 tests covering auth/sessions, Excel import, check-in rules, idempotency, concurrency and event-deactivation races, audit trail and immutability, reports/exports, security headers/CORS, rate limiting, structural guarantees (no attendance-status column, no banned tables, Vercel entry shape) and an **execution of the entire Postman collection** against the app.

## 5. API summary (`/api/v1`)

| Area | Endpoints |
|---|---|
| Health | `GET /health`, `GET /api/v1/health` |
| Auth | `POST /auth/admin/login` (admin or moderator email and password), `GET /auth/admin/me`, `POST /auth/counter/login`, `POST /auth/counter/logout`, `GET /auth/counter/me` |
| Counter ops | `GET /counters/me`, `POST /checkins`, `GET /checkins/history`, `GET /checkins/last-accepted` |
| Attendees (admin) | `GET/POST /admin/attendees`, `GET/PUT/DELETE /admin/attendees/:id`, `GET /admin/attendees/:id/activity`, `POST /admin/attendees/import/preview`, `POST /admin/attendees/import/confirm` |
| Counters (admin) | `GET/POST /admin/counters`, `GET/PUT /admin/counters/:id`, `PATCH /:id/status`, `POST /:id/reset-password`, `GET /:id/activity` |
| Moderators (admin) | `GET/POST /admin/moderators`, `PUT/DELETE /admin/moderators/:id` |
| Event (admin) | `POST/GET/PUT /admin/event`, `PATCH /admin/event/status` |
| Reports (admin) | `GET /reports/summary` (dashboard; `?eventDay=`), `/reports/day/:day`, `/reports/entries`, `/reports/attempts`, `/reports/consolidated`, `/reports/counters`, `/reports/operators`, `/reports/recent` |

List endpoints take `page`, `pageSize` (≤100), `sortBy`, `sortOrder`. Report endpoints accept `eventDay`, `counterId`, `operator`, `orderId`, `from`, `to` (`YYYY-MM-DD` is interpreted in the event timezone, or a full ISO timestamp), attempts also `result=ACCEPTED|REJECTED` and `status=<code>`, and `format=json|csv|xlsx` (exports ignore pagination, capped at 50 000 rows). CSV cells that could be interpreted as formulas are prefixed with `'`.

Spec §11 mapping: overall = `summary`; Day 1/2 = `day/:day`; consolidated = `consolidated`; counter-wise = `counters`; operator-wise = `operators`; attendee entry history = `entries?orderId=` or `/admin/attendees/:id/activity`; rejected attempts = `attempts?result=REJECTED`; recent = `recent`.

### Check-in responses
Success `201` (replay `200`):
```json
{ "success": true, "message": "Check-in successful",
  "data": { "attendee": { "orderId": "KRATU-00125", "name": "John Doe", "company": "…", "contactNo": "…", "registrationType": "VIP", "email": "…" },
            "entry": { "id": "…", "eventDay": "DAY_1", "counterId": "COUNTER_01", "deviceId": "DEVICE_01", "operator": "Operator 1", "scannedAt": "2026-11-20T10:30:00+05:30" },
            "replayed": false } }
```

`GET /checkins/history` returns every scan attempt for the authenticated counter,
including rejected scans. Each item includes `result` (`ACCEPTED` or `REJECTED`),
`accepted`, `status`, and `rejectionReason`; rejected scans may have a null
`attendeeName` and `attendeeId`.
`GET /checkins/last-accepted` returns the most recent committed entry for the
authenticated counter. It returns `{ "attendee": null, "entry": null }` when
that counter has no accepted entries.
Rejections use `{ "success": false, "message": "…", "error": { "code": "<CODE>" } }`. The error code equals the audit status:

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_CODE` | 404 | Order ID not found (only evaluated when the event is active, on a valid day, for an assigned counter) |
| `EVENT_INACTIVE` | 403 | Event not activated (no attendee lookup is performed) |
| `EVENT_NOT_ACTIVE_DATE` | 403 | Today (Asia/Kolkata) is neither Day 1 nor Day 2 |
| `COUNTER_NOT_ASSIGNED_TO_EVENT_DAY` | 403 | Counter not assigned to today |
| `COUNTER_DISABLED` | 403 | Admin disabled the counter |
| `COUNTER_INACTIVE` / `UNAUTHORIZED` | 401 | Session logged out / expired / revoked, or no valid token: the app should send the operator to the login screen |
| `RATE_LIMITED` | 429 | Per-counter scan limit exceeded (`Retry-After` header) |
| `SERVER_ERROR` | 500 | Transaction failed; nothing was committed, retry with the **same** idempotency key |
| `VALIDATION_ERROR` | 422 | Bad input (no audit row: there is no identifiable scan) |

### Excel import (two steps)
Columns (exact, case-insensitive, extra columns ignored): `Order ID | First Name | Last Name | Company | Contact No. | Registration Type | Email Id | Meal Preference`. `Order ID`, `First Name`, and `Last Name` are required; the two name columns are combined with a space and stored as `name`. The legacy `Name` column is also accepted. Meal Preference accepts `Veg` or `Non-Veg`.
1. `POST …/import/preview` (multipart field `file`, `.xlsx`, ≤ 5 MB, ≤ 5000 rows). Nothing is inserted; the parsed result is persisted in `import_previews` and an `importId` is returned with valid rows, rows that already exist (skipped), and invalid rows with row numbers and messages. Rows duplicated inside the file are all marked invalid (the system does not guess which is right).
2. `POST …/import/confirm` with `{ "importId": "…", "confirm": true }`. Inserts valid rows in one transaction with `ON CONFLICT DO NOTHING` (never overwrites). Repeating the call returns the stored result with `alreadyConfirmed: true`.

Order IDs and phone numbers are read as text, so `000123` stays `000123`. Numeric cells formatted like `00000` are reconstructed (`125` → `00125`). If the sheet stores a bare number with the General format, the zeros were already lost in Excel and cannot be recovered: ask the client to export the Order ID column as text.

## 6. Neon setup (exact)

1. Create a project at https://console.neon.tech (choose a region close to your Vercel region; for India, Singapore is typically the nearest).
2. In **Connection Details**, enable **Connection pooling** and copy the **pooled** string (`…-pooler….neon.tech/…?sslmode=require`). This is `DATABASE_URL`.
3. Run migrations and seed from your machine (the Neon WebSocket driver works from Node 20+):
   ```bash
   DATABASE_URL='postgres://…-pooler…?sslmode=require' npm run db:migrate
   DATABASE_URL='postgres://…' ADMIN_EMAIL=… ADMIN_PASSWORD_HASH='…' JWT_SECRET=… npm run db:seed
   ```
   (`db:migrate` only needs `DATABASE_URL`; `db:seed` loads the full validated environment, so keep a filled `.env` handy.)
4. Optional: create a Neon branch for staging and run the test suite against a *separate* database (the tests TRUNCATE tables).
5. Enable point-in-time recovery / keep the default history window; take a branch snapshot before the event.

## 7. Vercel deployment (exact)

1. Push the repo to GitHub (the `.gitignore` already excludes `.env*`, `seed-output/`, `node_modules/`).
2. Vercel → **Add New Project** → import the repo. Framework preset: **Other**. Leave build/output settings empty (Vercel compiles `api/index.ts` itself).
3. **Settings → Environment Variables** (Production): `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `JWT_SECRET`, `FRONTEND_URL`, `NODE_ENV=production`, plus any optional overrides. Paste the bcrypt hash as-is (no quotes needed in the Vercel UI).
4. **Settings → Functions → Region**: pick the region closest to your Neon region to minimise database round-trips.
5. Deploy. `vercel.json` rewrites `/api/*` and `/health` to the single function `api/index.ts`, which exports the Express app (no `listen()`).
6. Verify: `curl https://<project>.vercel.app/api/v1/health` → `{"data":{"database":"up"}}`; log in as admin; run the Postman collection with `baseUrl` set to the deployment.
7. Migrations are **not** run by deployments. Run `npm run db:migrate` manually whenever the schema changes.

## 8. Postman

`postman/KRATU-Backend.postman_collection.json` (47 requests across 7 folders: every route in the app) and `postman/KRATU-Local.postman_environment.json`. Import both, select the environment, set `adminEmail`, `adminPassword`, `counterLoginId`, `counterPassword`.
Run in order: **Auth → Admin login**, **Auth → Counter login**, **Admin / Event → Activate event**, **Counter operations → Create check-in**. Test scripts store tokens/ids automatically; *Create check-in* generates a fresh idempotency key each send and *Retry last check-in* resends the previous one to demonstrate replay. Regenerate with `npm run postman`.

## 9. Event-day runbook

* Day before: deploy, migrate, seed, import attendees (preview → confirm), distribute counter credentials, set operator names, confirm event dates in **Admin / Event**.
* Each day: **Activate event** when doors open; counters log in; **Deactivate** at close. Sessions last 14 h by default.
* Lost or stolen device: disable the counter (takes effect on its next request, and any scan already past that point finishes first).
* Operator cannot log in with `409 SESSION_ALREADY_ACTIVE`: they are logged in elsewhere; log out there. Set `DUPLICATE_LOGIN_POLICY=replace` if you prefer "latest login wins".
* Rehearsal before 20 Nov: scans are rejected `EVENT_NOT_ACTIVE_DATE`. Temporarily `PUT /admin/event` with today's date as `day1Date` (and tomorrow as `day2Date`), then set the real dates back and **review the audit data**: rehearsal entries stay in the database. Use a separate Neon branch for rehearsals if you want clean data.

## 10. Verification status (spec §21)

| Check | Status |
|---|---|
| TypeScript compilation | Done (`npm run typecheck`) |
| Migrations against a real PostgreSQL 16 | Done (tests rebuild the schema from the migration files; also applied via `npm run db:migrate`) |
| All automated tests | 103 / 103 pass |
| Activation restrictions, login/logout, expiry, revocation, counter disabling | Done (automated) |
| Repeated scans, idempotency, concurrent scans, deactivation race | Done (automated, real concurrent connections) |
| Excel preview/confirm, seven columns, leading zeros | Done (automated) |
| Audit trail, histories, reports, CSV/XLSX exports | Done (automated) |
| No PRESENT/ABSENT anywhere | Done (schema + source scan + response scan) |
| Vercel compatibility | Structure verified (exported app, no `listen`, stateless, rewrites). **A real Vercel deployment was not performed** from the build environment |
| Neon connectivity | **Not verified against a live Neon project** (no network access from the build environment). Tests ran on PostgreSQL 16 through `node-postgres`; the Neon driver path (`DB_DRIVER=neon`, WebSocket Pool + `drizzle-orm/neon-serverless`) uses the same Drizzle API but must be smoke-tested once on your Neon project (steps 6–7 above) |

## 11. Known limitations and assumptions

* **Neon/Vercel not exercised live** (see above). Do a full Postman run against the deployed URL before the event.
* **Device ID is an assigned label, not proof of physical identity.** It is recorded and snapshotted but a stolen password works from any device. Real device binding would need a pairing mechanism (out of scope per the spec). Per-counter passwords, session revocation and one-session-per-counter are the mitigations.
* `bcryptjs` (pure-JS bcrypt, same hash format) is used instead of the native `bcrypt` package to avoid native-addon build problems on Vercel. Admin hashes from either library verify.
* Rate limiting is a fixed-window counter in PostgreSQL and **fails open** if that table is unreachable, so a limiter fault can never block the gate. The per-IP limit is deliberately generous (20 devices may share a venue NAT IP); scans are limited per counter instead.
* Excel parsing happens in memory: the 5 MB / 5000-row limits are the zip-bomb guard. Only the first worksheet is read.
* Dates before/after the event are rejected `EVENT_NOT_ACTIVE_DATE` even if the event is ACTIVE; the day boundary is midnight in the event timezone.
* The check-in transaction adds a rate-limit upsert, a session read and the transaction itself per scan (about 4 to 6 round-trips). With Neon and Vercel in the same region this is typically well under a second; 20 counters at human scan speed is a very light load.
* The first request after idle may include a Neon compute wake-up and a Vercel cold start. Consider disabling Neon scale-to-zero (paid) or hitting `/api/v1/health` shortly before doors open.
* Admin password change = change `ADMIN_PASSWORD_HASH` and redeploy; existing admin tokens remain valid until they expire (≤ 8 h) or `JWT_SECRET` is rotated.
