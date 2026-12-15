Tickmein Backend

Express + TypeScript + Drizzle ORM + Neon PostgreSQL, deployed as a Vercel serverless function.
An independent event check-in application. Admins can manage multiple events and activate one at a time; each event has a single informational date. Check-in counters use the attendee's globally unique **Scan ID** in either barcode or QR payloads; Order IDs remain event-scoped.

> A barcode identifies an attendee; it is **not** a one-time ticket. Every legitimate scan creates its own entry. There is no PRESENT/ABSENT status anywhere: attendance is derived only from entry transactions.

---

## 1. Architecture

```
Android counters ──▶ Vercel function (api/index.ts) ──▶ Express app (src/app.ts) ──▶ Neon PostgreSQL
Admin dashboard  ──▶            (stateless, any instance can serve any request)
```

* **Modular monolith**: `src/modules/<module>/{routes,controller,service,schemas}`. Routes only wire middleware, controllers only translate HTTP, services hold all rules and all Drizzle queries.
* **Stateless**: sessions, import previews and idempotency keys all live in PostgreSQL. There is no in-memory shared state and no background job (session expiry is evaluated lazily from `expires_at`).
* **Authentication models**
  * *Owner*: one full-access account from env vars (`ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`), with no database account row.
  * *Admin users*: bcrypt credentials in `admin_users`, each assigned a configurable role. Roles grant section/action permissions which are checked against PostgreSQL on each request.
  * *Counter*: bcrypt credentials in `counters`; login creates a `counter_sessions` row; the JWT carries only the session id and `jti`. **Every protected request re-validates the session in the database** (enabled, not logged out, not expired, `jti` matches). Counter identity is never read from request input.
* **Layered guards**: `authenticateToken` (signature) → `authorize('admin'|'counter')` (identity) → section/action permission checks (admin routes) or `requireCounterSession` (counter routes). Admin tokens cannot reach counter routes and vice versa.
* **Validation / errors**: Zod on every input, one central error handler, uniform `{success, message, data|error}` envelope, no stack traces or SQL in responses.
* **Time**: all business-time decisions use `src/utils/clock.ts`. An event's date is descriptive metadata and never gates check-ins; timestamps are formatted in the event timezone.

### Check-in transaction (`src/modules/checkins/checkin.service.ts`)
```
replay check (same counter + idempotency key?) ──▶ return ORIGINAL result
BEGIN
  SELECT counter  FOR SHARE ┐ re-verify enabled + session valid under lock
  SELECT session  FOR SHARE ┘
  SELECT active event FOR SHARE ← status read under lock, never cached
  no active event?       → audit EVENT_INACTIVE (attendee_id NULL, NO attendee lookup)
  attendee by order_id?  → none: audit INVALID_CODE
  INSERT entry (+ snapshots) ; INSERT attempt ACCEPTED (entry_id)
COMMIT                                ← success is returned only after this
```
**Why event switching is safe.** Activation/deactivation runs in a transaction protected by an advisory lock, while scans hold a shared lock on the active event. Switching waits for in-flight scans, and the partial unique index prevents more than one active event even if another writer bypasses the service.

**Idempotency.** `UNIQUE(counter_id, idempotency_key)` on both `entries` and `checkin_attempts`. A retry returns the original entry (HTTP 200, `data.replayed = true`). Concurrent duplicates race on the unique index; the loser rolls back and returns the winner's result. Only *definitive* outcomes (ACCEPTED, INVALID_CODE, EVENT_INACTIVE) remember the key. Transient failures (auth, server error) never consume it, so a queued scan can be retried after re-login. A *new* scan must use a *new* key.

**Lock ordering.** Everything that mutates sessions locks the counter row first (same order as the check-in transaction) so logout/disable/login can never deadlock with scans.

## 2. Database relationships

```
events (multiple; at most one ACTIVE)
counters 1───* counter_sessions
attendees 1───* entries *───1 counters          entries also → events, counter_sessions
checkin_attempts → attendees? counters? counter_sessions? events? entries?   (all nullable FKs)
import_previews  (support table for persisted import state)
```
* Parent FKs use `ON DELETE CASCADE`: deleting an attendee, counter, session, or event removes dependent entries and scan attempts.
* `entries` and `checkin_attempts` carry **snapshots** (order id, name, operator, device, counter identifier), so later edits never rewrite history.
* **Audit update protection**: migration `0001_audit_immutability.sql` and `0003_cascade_deletes.sql` keep entries immutable and keep scan-attempt fields immutable except for the controlled admin status transitions to `NOT_PERMITTED` and back to `ACCEPTED`; deletes are allowed through cascading parent deletion.
* A partial unique index on active event status guarantees that no more than one event is active. Entry and attempt rows reference the event active when the scan occurred.
* `counters.is_enabled` (admin permission) and `counters.live_status` (is there a valid session right now) are separate and never conflated.

## 3. Local development

Requirements: Node 20+, a PostgreSQL database (a free Neon project, or local Postgres).

```bash
npm install
cp .env.example .env          # fill in values (see below)
npm run hash-password         # prompts (hidden) -> prints ADMIN_PASSWORD_HASH='...'  paste into .env
npm run db:migrate            # apply SQL migrations (never automatic)
npm run db:seed               # 20 counters (create events from the admin UI/API)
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
| `FRONTEND_URL` | yes | comma-separated frontend URLs for the CORS allowlist (trailing slashes and paths are normalized to the origin); native requests with no `Origin` are allowed |
| `NODE_ENV` | yes | `production` on Vercel |
| `DB_DRIVER` | no | `neon` (default) or `pg` |
| `DB_POOL_MAX` | no | maximum database connections per process; defaults to 5 for Neon and 10 for `pg` |
| `ADMIN_JWT_EXPIRES_IN` | no | default `8h` |
| `COUNTER_SESSION_TTL_HOURS` | no | default `14` |
| `DUPLICATE_LOGIN_POLICY` | no | `reject` (default: 409 if a session is live) or `replace` (new login revokes the old session) |
| `MAX_UPLOAD_MB`, `MAX_IMPORT_ROWS`, `IMPORT_PREVIEW_TTL_MINUTES` | no | 5 / 5000 / 60 |
| `BCRYPT_ROUNDS`, `LOG_LEVEL` | no | 10 / info |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` / `SMTP_FROM_EMAIL` | for bulk mail | Gmail SMTP configuration (`SMTP_PORT=587`, `SMTP_SECURE=false`) |
| `MAIL_DAILY_LIMIT`, `MAIL_RATE_LIMIT_PER_MINUTE`, `MAIL_TIMEZONE` | no | `500` / `60` / `Asia/Kolkata` |
| `MAIL_BATCH_SIZE`, `MAIL_MAX_RETRIES`, `MAIL_LEASE_SECONDS`, `MAIL_STALE_CAMPAIGN_SECONDS` | no | `10` / `3` / `45` / `180` |
| `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY` | yes in prod | Required by the Inngest SDK on Vercel for event publishing and `/api/inngest` signature verification |
| `INNGEST_SIGNING_KEY_FALLBACK`, `INNGEST_ENV`, `INNGEST_BASE_URL`, `INNGEST_DEV` | no | Optional Inngest key rotation, branch environments, or local Dev Server (`INNGEST_DEV=1`) |

Environment is validated with Zod at cold start; the process fails fast with a readable message (never printing secrets).

### Local development with Inngest Dev Server
```bash
# Terminal 1: Start Express backend
npm run dev

# Terminal 2: Start Inngest Dev Server and point it at /api/inngest
npx inngest-cli@latest dev -u http://localhost:5000/api/inngest
```
When `NODE_ENV=development` and `INNGEST_DEV=1` (or no `INNGEST_EVENT_KEY` is set), the Inngest SDK automatically sends events to the local Dev Server UI (`http://localhost:8288`).

## 4. Tests

```bash
# needs a throw-away Postgres DB: TEST_DATABASE_URL (default postgres://postgres:postgres@localhost:5432/checkmein_test)
npm run typecheck
npm test
```
The suite rebuilds the test schema from the real migration files and runs against real PostgreSQL (no mocks): tests covering auth/sessions, Excel import, check-in rules, idempotency, concurrency and event-deactivation races, audit trail and immutability, reports/exports, security headers/CORS, structural guarantees (no attendance-status column, no banned tables, Vercel entry shape) and an **execution of the entire Postman collection** against the app.

## 5. API summary (`/api/v1`)

| Area | Endpoints |
|---|---|
| Health | `GET /health`, `GET /api/v1/health` |
| Auth | `POST /auth/admin/login` (owner or admin-user email and password), `GET /auth/admin/me`, `POST /auth/counter/login`, `POST /auth/counter/logout`, `GET /auth/counter/me` |
| Counter ops | `GET /counters/me`, `POST /checkins`, `GET /checkins/attendees`, `GET /checkins/history`, `GET /checkins/last-accepted` |
| Attendees (event-scoped admin) | `GET/PUT /admin/events/:eventId/attendee-config`, `/attendee-fields/*`, `/order-ids/*`, `/attendees/*`, `GET /admin/events/:eventId/audit` (see [frontend integration guide](./api-docs/attendee-frontend-integration.md)) |
| Attendees (legacy admin) | `GET/POST /admin/attendees`, `GET/PUT/DELETE /admin/attendees/:id`, import endpoints; responses include `Deprecation: true` |
| Attendee export (admin) | `GET /admin/events/:eventId/attendees/export` (dynamic, event-scoped); legacy `GET /admin/export/attendees` is deprecated |
| Counters (admin) | `GET/POST /admin/counters`, `GET/PUT /admin/counters/:id`, `PATCH /:id/status`, `POST /:id/reset-password`, `GET /:id/activity` |
| Access control (admin) | `GET /admin/permissions`, `GET/POST /admin/roles`, `GET/PUT/DELETE /admin/roles/:id`, `GET/POST /admin/users`, `PUT/DELETE /admin/users/:id` |
| Events (admin) | `GET/POST /admin/events`, `GET/PUT /admin/events/:id`, `GET /admin/events/active`, `PATCH /admin/events/:id/status` |
| Reports (admin) | `GET /reports/summary`, `/reports/entries`, `/reports/attempts`, `PATCH /reports/attempts/:id/status`, `/reports/consolidated`, `/reports/counters`, `/reports/operators`, `/reports/recent` |

Admin users' access is controlled by their assigned role. The owner account bypasses role permissions; see [role and permission API documentation](./api-docs/roles-permissions.md) for role setup and frontend integration.

For the event-scoped attendee system, see the [attendee system overview](./api-docs/attendee-system-overview.md) and [frontend integration guide](./api-docs/attendee-frontend-integration.md). For the counter/operator mobile app (login, QR scanning, typed Order ID lookup, idempotent check-in, history), see the [counter mobile integration guide](./api-docs/counter-mobile-integration.md).

List endpoints take `page`, `pageSize` (≤100), `sortBy`, `sortOrder`. Report endpoints accept `eventId`, `counterId`, `operator`, `orderId`, `from`, `to` (`YYYY-MM-DD` is interpreted in the selected event timezone, or a full ISO timestamp), attempts also `result=ACCEPTED|REJECTED` and `status=<code>`, and `format=json|csv|xlsx` (exports ignore pagination, capped at 50 000 rows). CSV cells that could be interpreted as formulas are prefixed with `'`.

Reports can be scoped to an event with `eventId`; there are no Day 1/Day 2 reports. Consolidated = `consolidated`; counter-wise = `counters`; operator-wise = `operators`; attendee entry history = `entries?orderId=` or `/admin/attendees/:id/activity`; rejected attempts = `attempts?result=REJECTED`; recent = `recent`.

Administrators can use `PATCH /reports/attempts/:id/status` to mark an attempt `NOT_PERMITTED` (with an optional `rejectionReason`) or restore a `NOT_PERMITTED` attempt to `ACCEPTED`. Other audit fields cannot be changed.

### Check-in responses
Success `201` (replay `200`):
```json
{ "success": true, "message": "Check-in successful",
  "data": { "attendee": { "orderId": "EVENT-00125", "name": "Alex Doe", "company": "…", "contactNo": "…", "registrationType": "VIP", "email": "…" },
            "entry": { "id": "…", "eventId": "…", "counterId": "COUNTER_01", "deviceId": "DEVICE_01", "operator": "Operator 1", "scannedAt": "2026-11-20T10:30:00+05:30" },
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
| `INVALID_CODE` | 404 | Order ID not found (only evaluated when an event is active) |
| `EVENT_INACTIVE` | 403 | Event not activated (no scan or attendee/order ID lookup is permitted) |
| `COUNTER_DISABLED` | 403 | Admin disabled the counter |
| `COUNTER_INACTIVE` / `UNAUTHORIZED` | 401 | Session logged out / expired / revoked, or no valid token: the app should send the operator to the login screen |
| `SERVER_ERROR` | 500 | Transaction failed; nothing was committed, retry with the **same** idempotency key |
| `VALIDATION_ERROR` | 422 | Bad input (no audit row: there is no identifiable scan) |

### Excel import (two steps)
Columns (exact, case-insensitive, extra columns ignored): `Order ID | First Name | Last Name | Company | Contact No. | Registration Type | Email Id | Meal Preference`. `Order ID` is optional and is generated during confirmation when omitted. Provide either `First Name` and `Last Name` or the legacy `Name` column; the two name columns are combined with a space and stored as `name`. Meal Preference accepts `Veg` or `Non-Veg`.
1. `POST …/import/preview` (multipart field `file`, `.xlsx`, ≤ 5 MB, ≤ 5000 rows). Nothing is inserted; the parsed result is persisted in `import_previews` and an `importId` is returned with valid rows, rows that already exist (skipped), and invalid rows with row numbers and messages. Rows duplicated inside the file are all marked invalid (the system does not guess which is right).
2. `POST …/import/confirm` with `{ "importId": "…", "confirm": true }`. Inserts valid rows in one transaction with `ON CONFLICT DO NOTHING` (never overwrites). Repeating the call returns the stored result with `alreadyConfirmed: true`.

Supplied Order IDs and phone numbers are read as text, so `000123` stays `000123`. Numeric cells formatted like `00000` are reconstructed (`125` → `00125`). If the sheet stores a bare number with the General format, the zeros were already lost in Excel and cannot be recovered: ask the client to export supplied Order IDs as text.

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
3. **Settings → Environment Variables** (Production): `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`, `JWT_SECRET`, `FRONTEND_URL`, `NODE_ENV=production`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, and SMTP variables (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` or `SMTP_FROM_EMAIL`). Paste the bcrypt hash as-is (no quotes needed in the Vercel UI).
4. **Settings → Functions → Region**: pick the region closest to your Neon region to minimise database round-trips.
5. Deploy. `vercel.json` rewrites `/api/*` and `/health` to the single function `api/index.ts`, which exports the Express app (no `listen()`).
6. **Connect Inngest Cloud**: in the Inngest Cloud dashboard, sync your app at `https://<project>.vercel.app/api/inngest` (or enable the official Vercel Inngest integration so `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` are provisioned and synced automatically on every deployment).
7. Verify: `curl https://<project>.vercel.app/api/v1/health` → `{"data":{"database":"up"}}` and `curl https://<project>.vercel.app/api/inngest` → `function_count: 8`; log in as admin; run the Postman collection with `baseUrl` set to the deployment.
8. Migrations are **not** run by deployments. Run `npm run db:migrate` manually whenever the schema changes.

## 8. Postman

`postman/Tickmein-Backend.postman_collection.json` and `postman/Tickmein-Local.postman_environment.json`. Import both, select the environment, set `adminEmail`, `adminPassword`, `counterLoginId`, `counterPassword`.
Run in order: **Auth → Admin login**, **Admin / Events → Create event / Activate event**, **Auth → Counter login**, **Counter operations → Create check-in**. Test scripts store tokens/ids automatically; *Create check-in* generates a fresh idempotency key each send and *Retry last check-in* resends the previous one to demonstrate replay. Regenerate with `npm run postman`.

See [api-docs/events.md](./api-docs/events.md) for the complete event-management contract.

## 9. Event operations

* Before opening: deploy, migrate, seed, import attendees (preview → confirm), distribute counter credentials, and create/update the event with its descriptive date.
* **Activate** the event when check-in should begin; **Deactivate** it when check-in should stop. Event dates do not automatically activate or deactivate events, and scans are accepted regardless of the configured date. Sessions last 14 h by default.
* To switch events, activate the intended event; the previous active event is deactivated atomically.
* Lost or stolen device: disable the counter (takes effect on its next request, and any scan already past that point finishes first).
* Operator cannot log in with `409 SESSION_ALREADY_ACTIVE`: they are logged in elsewhere; log out there. Set `DUPLICATE_LOGIN_POLICY=replace` if you prefer "latest login wins".

## 10. Verification status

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
* **Device ID is an assigned label, not proof of physical identity.** It is recorded and snapshotted but a stolen password works from any device. Real device binding would need a pairing mechanism. Per-counter passwords, session revocation and one-session-per-counter are the mitigations.
* `bcryptjs` (pure-JS bcrypt, same hash format) is used instead of the native `bcrypt` package to avoid native-addon build problems on Vercel. Admin hashes from either library verify.
* Excel parsing happens in memory: the 5 MB / 5000-row limits are the zip-bomb guard. Only the first worksheet is read.
* Event dates are informational. Administrators control availability by activating or deactivating an event.
* The check-in transaction performs a session read and the transaction itself per scan. With Neon and Vercel in the same region this is typically well under a second.
* The first request after idle may include a Neon compute wake-up and a Vercel cold start. Consider disabling Neon scale-to-zero (paid) or hitting `/api/v1/health` shortly before doors open.
* Admin password change = change `ADMIN_PASSWORD_HASH` and redeploy; existing admin tokens remain valid until they expire (≤ 8 h) or `JWT_SECRET` is rotated.
