# Counter mobile app: complete API integration guide

This document is the API contract for the **counter/operator mobile app**. It covers login, session
handling, QR scanning, typed Order ID check-in, idempotent retries, history, and every error the app
must handle.

The flow is:

1. Counter logs in with `loginId` + `password`.
2. App scans a QR (which contains a **Scan ID**) or lets the operator type an **Order ID**.
3. App sends the Scan ID + a unique **idempotency key** to the check-in endpoint.
4. `201` / `200 success` means the attendee is checked in. `4xx` means the scan was rejected.
5. The app can show the counter's own history and the last accepted entry.

All paths below are under `/api/v1`.

> **Important:** the check-in endpoint takes a **Scan ID** (10 characters), not an Order ID.
> To check in by typed Order ID, the app must resolve it to a Scan ID first using
> `GET /checkins/attendees`. See [Section 5](#5-order-id-vs-scan-id-and-qr-content).

---

## 1. Connection details

| Item | Value |
|---|---|
| Base URL (production) | `https://<your-deployment-host>/api/v1` |
| Base URL (local) | `http://localhost:3000/api/v1` |
| API version | `v1` (part of the path) |
| Transport | HTTPS in production. Plain HTTP only on localhost. |
| Request body format | JSON (`Content-Type: application/json`), max 100 KB |
| Response format | JSON |
| Auth scheme | Bearer token in the `Authorization` header |
| CORS | Native mobile requests (no `Origin` header) are allowed. Do not rely on browser CORS. |

### Required headers

Every authenticated request:

```http
Authorization: Bearer <token>
Content-Type: application/json
Accept: application/json
```

Optional tracing header:

```http
X-Request-Id: <uuid>
```

The server echoes `X-Request-Id` back in the response and includes it in server logs. Send one per
request (or let the server generate it). It is the fastest way to correlate a failed scan with backend
logs.

### Standard success envelope

```json
{
  "success": true,
  "message": "Check-in successful",
  "data": { }
}
```

### Standard error envelope

```json
{
  "success": false,
  "message": "Invalid barcode",
  "error": { "code": "INVALID_CODE" }
}
```

Validation errors add details:

```json
{
  "success": false,
  "message": "Validation failed",
  "error": {
    "code": "VALIDATION_ERROR",
    "details": [
      { "location": "body", "path": "idempotencyKey", "message": "idempotencyKey must be at least 8 characters" }
    ]
  }
}
```

`details[].location` is `body`, `query`, or `params`. `details[].path` is the field path.

---

## 2. Endpoint summary

### Mobile endpoints (the complete set used by the app)

| # | Method | Path | Purpose | Auth |
|---|---|---|---|---|
| 1 | `GET` | `/health` | Connectivity / DB readiness check | No |
| 2 | `POST` | `/auth/counter/login` | Counter login, returns JWT + session info | No |
| 3 | `GET` | `/counters/me` | Current counter profile, session, event | Counter token |
| 4 | `GET` | `/auth/counter/me` | Same profile (identical response; alias) | Counter token |
| 5 | `POST` | `/auth/counter/logout` | Revoke the current session | Counter token |
| 6 | `GET` | `/checkins/attendees` | Order ID → Scan ID lookup list for this event | Counter token |
| 7 | `POST` | `/checkins` | Check in by **Scan ID** (primary scan endpoint) | Counter token |
| 8 | `POST` | `/checkins/manual` | Same workflow, requires `eventId`; fallback | Counter token |
| 9 | `GET` | `/checkins/history` | This counter's accepted + rejected scans | Counter token |
| 10 | `GET` | `/checkins/last-accepted` | Last accepted entry for this counter | Counter token |

There are no other counter-facing endpoints. Admin endpoints (`/admin/...`) must not be called by
the counter app; a counter token is rejected there with `403 FORBIDDEN`.

### Minimal integration set

If you want the smallest correct implementation:

1. `POST /auth/counter/login`
2. `GET /checkins/attendees`
3. `POST /checkins`
4. `POST /auth/counter/logout`

Add `GET /checkins/history` and `GET /checkins/last-accepted` for operator UI, and `GET /counters/me`
for the dashboard / session countdown.

---

## 3. Authentication

### 3.1 How counter auth works

- The counter logs in with a **login ID** and password. This is not an email address.
- Login creates a server-side `counter_sessions` row and returns a JWT signed with HS256.
- The token embeds `role: "counter"`, the counter id (`sub`), the session id (`sid`), a token id
  (`jti`), and the session expiry (`exp`).
- **Every protected request re-validates the session in the database.** The token alone is not
  enough: the session must still be `ACTIVE`, not expired, and its `jti` must match. This means
  admin logout/disable/password-reset/expiry takes effect immediately.
- Counter identity (counter id, device id, operator) is taken **only from the session**. If the app
  sends `counterId`, `deviceId`, or `operator` in a request body, they are ignored.
- There is **no refresh token**. When the session expires or is revoked, log in again.
- The session has a **fixed expiry** (default 14 hours from login). Activity does not extend it.
  Use `session.expiresInSeconds` from the login response or `session.expiresAt` from `/counters/me`
  to show a countdown and prompt for re-login before it lapses.

### 3.2 Token usage

```http
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

- Send it on every endpoint marked "Counter token".
- Never put the token in a query string, URL, logs, analytics, or crash reports.
- Store it in platform secure storage (Android Keystore / `EncryptedSharedPreferences`, iOS
  Keychain). Clear it on logout and on any `401`.
- The token is a bearer credential: anyone who has it can check in attendees until the session
  expires or is revoked. If a device is lost, the administrator should disable the counter or reset
  its password; both revoke active sessions.

### 3.3 Login

```http
POST /api/v1/auth/counter/login
Content-Type: application/json
```

Request:

```json
{
  "loginId": "COUNTER_LOGIN_01",
  "password": "Counter#Pass1"
}
```

Validation:

| Field | Rules |
|---|---|
| `loginId` | Required string, trimmed, 1–100 characters |
| `password` | Required string, 1–256 characters |

Success: `200 OK`

```json
{
  "success": true,
  "message": "Login successful",
  "data": {
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "tokenType": "Bearer",
    "counter": {
      "id": "3f6c1d2e-8a4b-4c5d-9e0f-1a2b3c4d5e6f",
      "counterId": "COUNTER_01",
      "deviceId": "DEVICE_01",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "assignedOperator": "Operator 1"
    },
    "session": {
      "id": "c1a2b3c4-d5e6-4f70-8192-a3b4c5d6e7f8",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "loginAt": "2026-11-20T04:30:00.000Z",
      "lastActivityAt": "2026-11-20T04:30:00.000Z",
      "expiresAt": "2026-11-20T18:30:00.000Z",
      "expiresInSeconds": 50400
    }
  }
}
```

Notes:

- `counter.id` is the internal UUID. The app normally displays `counterId`, `deviceId`, and
  `assignedOperator`.
- Session timestamps (`loginAt`, `lastActivityAt`, `expiresAt`) are **UTC ISO-8601 with `Z`**.
- `expiresInSeconds` is computed at response time and is convenient for a local countdown. Still
  treat the server as authoritative: a `401 COUNTER_INACTIVE` always means "go to login".
- The login response never contains a password or password hash.
- Login succeeds even when the event is `INACTIVE`. Scanning and attendee lookup are blocked until
  an administrator activates the event.

Login errors:

| HTTP | Code | Meaning / app action |
|---|---|---|
| `401` | `INVALID_CREDENTIALS` | Wrong login ID or password. Show "Invalid login ID or password". |
| `403` | `COUNTER_DISABLED` | Admin disabled this counter. Show a blocking message; do not retry. |
| `409` | `SESSION_ALREADY_ACTIVE` | This counter already has an active session on another device and the server policy is "reject". Log out on the other device, or ask the admin to revoke the session. |
| `422` | `VALIDATION_ERROR` | Missing/too-long fields. Fix the payload. |
| `500` | `INTERNAL_ERROR` | Unexpected server failure. Allow retry. |

Duplicate-login policy is a server setting:

- Default (`DUPLICATE_LOGIN_POLICY=reject`): second login returns `409 SESSION_ALREADY_ACTIVE`.
- If set to `replace`: the new login succeeds and the previous session is ended (superseded). The
  previous device will start receiving `401 COUNTER_INACTIVE`.
- If the counter record has `allowMultipleSessions = true`, multiple devices may hold active
  sessions at the same time.

The app cannot detect the server policy in advance. On `409`, show the message and a retry option.

### 3.4 Current profile

Two equivalent endpoints:

```http
GET /api/v1/counters/me
GET /api/v1/auth/counter/me
```

Recommended: `GET /counters/me`. The response is identical. Use it on app start/resume to confirm
the session is still valid and to read event details.

Success: `200 OK`

```json
{
  "success": true,
  "message": "Counter profile",
  "data": {
    "counter": {
      "id": "3f6c1d2e-8a4b-4c5d-9e0f-1a2b3c4d5e6f",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "counterId": "COUNTER_01",
      "deviceId": "DEVICE_01",
      "assignedOperator": "Operator 1",
      "isEnabled": true,
      "liveStatus": "ACTIVE",
      "createdAt": "2026-11-01T09:00:00.000Z",
      "updatedAt": "2026-11-20T04:30:00.000Z"
    },
    "session": {
      "id": "c1a2b3c4-d5e6-4f70-8192-a3b4c5d6e7f8",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "loginAt": "2026-11-20T04:30:00.000Z",
      "lastActivityAt": "2026-11-20T04:30:00.000Z",
      "expiresAt": "2026-11-20T18:30:00.000Z",
      "expiresInSeconds": 49800
    },
    "event": {
      "id": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "eventName": "Tickmein Demo Event",
      "eventDate": "2026-11-20",
      "status": "ACTIVE",
      "timezone": "Asia/Kolkata",
      "codeFormat": "BARCODE"
    }
  }
}
```

Field notes:

- `counter.isEnabled` — administrator permission to operate. `false` means scanning will fail with
  `403 COUNTER_DISABLED`.
- `counter.liveStatus` — informational server-side view (`ACTIVE` / `INACTIVE`). Do not use it as
  the only session check; use HTTP responses.
- `event.status` — `ACTIVE` or `INACTIVE`. Scans are accepted **only when the event is `ACTIVE`**.
  The app should disable the scan button and show a clear banner when this is `INACTIVE`.
- `event.timezone` — the timezone used for all `scannedAt` / `attemptedAt` values.
- `event.codeFormat` — `BARCODE` or `QR`. This describes what the organizer printed. The check-in
  endpoint works with the Scan ID value either way; the app can still scan both formats.
- `event.eventDate` — informational. The backend does **not** block check-ins based on the date; it
  blocks based on `event.status`.
- The profile never includes `loginId`, `allowMultipleSessions`, password hashes, or token data.

### 3.5 Logout

```http
POST /api/v1/auth/counter/logout
Authorization: Bearer <token>
```

No request body.

Success: `200 OK`

```json
{
  "success": true,
  "message": "Logged out",
  "data": { "loggedOut": true }
}
```

After logout, the token is immediately unusable: any further call returns `401 COUNTER_INACTIVE`.
The app should:

1. Best-effort call logout (even if offline, do it later if possible).
2. Clear the local token, cached attendee list, and pending-scan queue.
3. Return to the login screen.

If logout is called with an already-expired/revoked session, the server returns `401`; treat that as
"already logged out" and clear local state anyway.

---

## 4. End-to-end operator flow

```text
APP START
  |
  +-- Do we have a token in secure storage?
        |
        +-- No --> LOGIN screen
        |
        +-- Yes --> GET /counters/me
                     |
                     +-- 200 --> DASHBOARD / SCAN screen
                     |            - show counterId, operator, event name
                     |            - show event status + session countdown
                     |            - GET /checkins/attendees (cache for typed Order ID)
                     |
                     +-- 401 --> clear token --> LOGIN screen

LOGIN screen
  |
  +-- POST /auth/counter/login
        +-- 200 --> store token --> GET /counters/me --> SCAN screen
        +-- 401/403/409 --> show error, stay on login

SCAN screen (event must be ACTIVE)
  |
  +-- QR scan ----------------------------+
  |                                       |
  +-- Type Order ID --> local lookup      |
  |      GET /checkins/attendees cache    |
  |      orderId -> scanId                |
  |      not found -> show "Invalid       |
  |      Order ID" (no API call)          |
  |                                       |
  +---------------------------------------+
  |
  +-- Generate new idempotencyKey (UUID v4), persist it with the scan
  |
  +-- POST /checkins { scanId, idempotencyKey }
        |
        +-- 201 success (or 200 replay) --> SHOW ATTENDEE + "CHECKED IN"
        |                                   update last-accepted / local list
        |
        +-- 404 INVALID_CODE -----------> SHOW "Invalid barcode"
        +-- 403 EVENT_INACTIVE ----------> SHOW "Event is inactive"; stop scanning
        +-- 403 COUNTER_DISABLED --------> SHOW "Counter disabled"; clear token
        +-- 401 COUNTER_INACTIVE --------> LOGIN (preserve pending queue)
        +-- 401 UNAUTHORIZED/INVALID_TOKEN -> LOGIN
        +-- 500 SERVER_ERROR ------------> RETRY same key with backoff
        +-- Network timeout -------------> RETRY same key with backoff

LOGOUT
  |
  +-- POST /auth/counter/logout --> clear local state --> LOGIN screen
```

### Recommended UI states

| State | What the operator sees | Allowed actions |
|---|---|---|
| Logged out | Login form | Login |
| Logged in, event `INACTIVE` | "Event is currently inactive" banner | Refresh, logout |
| Logged in, event `ACTIVE` | Scanner + manual input | Scan, type, view history |
| Submitting | Spinner, scanner paused | Cancel after timeout |
| Accepted | Large green result with name/company/order ID and time | "Scan next" |
| Rejected | Red result with reason | "Scan next" / "Retry" |
| Auth lost | Login screen, queue preserved | Login |
| Offline | "Pending sync: N" indicator | Keep scanning / retry |

---

## 5. Order ID vs Scan ID and QR content

This is the most important integration detail.

### Identifiers

| Identifier | Where it comes from | Format | Used by check-in? |
|---|---|---|---|
| **Order ID** | Organizer's registration/import data | Up to 100 chars, often `EVENT-00001`; case-sensitive | **No** (must be resolved to Scan ID first) |
| **Scan ID** | Generated by the backend per attendee | Exactly 10 chars from `A–H`, `J–N`, `P–Z`, `2–9` (no `I`, `O`, `0`, `1`) | **Yes** |
| QR / barcode payload | Printed/emailed attendee code | The **Scan ID** value | Yes, after extracting the raw value |
| `attendee` UUID | Internal database id | UUID | No |
| `counter.id` | Internal counter UUID | UUID | No |

### Rules

1. The QR/barcode must contain the **raw 10-character Scan ID**. The backend does not parse URLs,
   JSON, or any wrapper around the code.
2. If the organizer's QR encodes a URL (for example
   `https://tickmein.example/scan/K7M2QX9P4R`), the app must extract the last path segment and send
   only `K7M2QX9P4R`.
3. Trim surrounding whitespace. Convert to uppercase before sending (generated Scan IDs are
   uppercase; the database comparison is case-sensitive).
4. If the QR contains an Order ID instead of a Scan ID, scanning will fail with
   `404 INVALID_CODE`. Resolve the Order ID through the attendee lookup first.
5. The app must not send an Order ID in the `scanId` field. The backend requires exactly 10
   characters and looks up only `scan_id`.

### Check-in by typed Order ID

The backend has no "check in by Order ID" endpoint. Use this flow:

1. While logged in (and event is `ACTIVE`), call `GET /checkins/attendees`.
2. Store the returned list and build a map: `orderId -> scanId` (plus `name` for display).
3. When the operator types an Order ID, search the map locally using an **exact, case-sensitive**
   match. Optionally offer a case-insensitive search in the UI, but send the canonical `orderId`
   from the list.
4. If found, call `POST /checkins` with the mapped **Scan ID** and a new idempotency key.
5. If not found, show "Invalid Order ID" immediately. Do not call the check-in API.

Notes:

- The lookup list is **not paginated**. It returns every non-archived attendee of the counter's
  event, sorted by `orderId` ascending. For 10,000 attendees this is roughly a few hundred KB to
  ~1 MB of JSON. Fetch it once per shift and refresh on pull-to-refresh / after admin imports.
- The lookup only works while the event is `ACTIVE`; otherwise it returns `403 EVENT_INACTIVE`.
- The list contains attendee names and Order IDs (PII). Hold it in memory only; clear it on logout.
- If the event is deactivated and later reactivated, refresh the list after reactivation.
- `POST /checkins/manual` **also requires a Scan ID**. The word "manual" does not mean "Order ID";
  it only adds a required `eventId` check. It is not required for the normal typed-ID flow if you
  already resolved the Scan ID.

---

## 6. Endpoint reference

### 6.1 Health check

```http
GET /api/v1/health
```

No auth. Use before login, after reconnect, or to warm the serverless function before doors open.

Success: `200 OK`

```json
{
  "success": true,
  "message": "Healthy",
  "data": {
    "status": "ok",
    "database": "up",
    "time": "2026-11-20T09:00:00.000Z"
  }
}
```

Database unavailable: `503 Service Unavailable`

```json
{
  "success": false,
  "message": "Database unavailable",
  "error": { "code": "DB_UNAVAILABLE" }
}
```

There is also a root `GET /health` that does not check the database. Prefer `/api/v1/health`.

---

### 6.2 Counter login

```http
POST /api/v1/auth/counter/login
```

Request:

```json
{
  "loginId": "COUNTER_LOGIN_01",
  "password": "Counter#Pass1"
}
```

Headers:

```http
Content-Type: application/json
```

Success `200`, errors and response body as documented in [Section 3.3](#33-login).

---

### 6.3 Counter profile

```http
GET /api/v1/counters/me
Authorization: Bearer <token>
```

or the alias:

```http
GET /api/v1/auth/counter/me
Authorization: Bearer <token>
```

No body or query parameters.

Success `200`, response as documented in [Section 3.4](#34-current-profile).

Common errors:

| HTTP | Code | Meaning |
|---|---|---|
| `401` | `UNAUTHORIZED` | Missing/malformed `Authorization` header. |
| `401` | `INVALID_TOKEN` | Invalid signature/claims. Clear token, log in. |
| `401` | `COUNTER_INACTIVE` | Session expired, logged out, revoked, or event/counter mismatch. Log in. |
| `403` | `COUNTER_DISABLED` | Counter disabled by admin. Block scanning. |
| `403` | `FORBIDDEN` | An admin token was used. Use the counter app/token. |

---

### 6.4 Logout

```http
POST /api/v1/auth/counter/logout
Authorization: Bearer <token>
```

No body or query parameters.

Success `200`, response as documented in [Section 3.5](#35-logout).

If the session is already invalid, `401 COUNTER_INACTIVE`; clear local state.

---

### 6.5 Attendee lookup (Order ID → Scan ID)

```http
GET /api/v1/checkins/attendees
Authorization: Bearer <token>
```

No query parameters. Returns **all non-archived attendees** for the authenticated counter's event,
sorted by `orderId` ascending.

Success: `200 OK`

Response header: `Cache-Control: no-store`

```json
{
  "success": true,
  "message": "Attendee lookup list retrieved",
  "data": [
    {
      "orderId": "EVENT-00001",
      "scanId": "K7M2QX9P4R",
      "name": "Alex Doe"
    },
    {
      "orderId": "EVENT-00002",
      "scanId": "M3P8RT6W2X",
      "name": "Priya Sharma"
    }
  ]
}
```

Notes:

- `data` is a raw array, not a paginated object.
- `scanId` is exactly 10 characters.
- Archived attendees are excluded.
- The counter's event is derived from the session. The app cannot request another event's list.
- Do not cache this response on disk or in logs; it contains attendee PII.

Errors:

| HTTP | Code | Meaning / app action |
|---|---|---|
| `403` | `EVENT_INACTIVE` | Event is not active. Disable scanning and show a banner. |
| `401` | `COUNTER_INACTIVE` | Session invalid. Log in again, then refetch. |
| `403` | `COUNTER_DISABLED` | Counter disabled. Clear token and block. |
| `401` | `UNAUTHORIZED` / `INVALID_TOKEN` | Missing/invalid token. Log in. |

---

### 6.6 Create check-in (primary endpoint)

```http
POST /api/v1/checkins
Authorization: Bearer <token>
Content-Type: application/json
```

Request body:

```json
{
  "scanId": "K7M2QX9P4R",
  "idempotencyKey": "b0f0c1d2-3e4f-4a5b-8c9d-0e1f2a3b4c5d"
}
```

| Field | Type | Rules |
|---|---|---|
| `scanId` | string | Required, trimmed, 1–255 characters in the schema. Empty/whitespace-only input returns `422 VALIDATION_ERROR`. A non-empty value that is **not exactly 10 characters** returns `404 INVALID_CODE`. |
| `idempotencyKey` | string | Required, trimmed, **8–128 characters**. Use a UUID v4 or similar unique value per logical scan. |

Unknown fields are ignored (for example, sending `eventId` here has no effect). Counter identity is
never taken from the body.

Success (new entry): `201 Created`

```json
{
  "success": true,
  "message": "Check-in successful",
  "data": {
    "attendee": {
      "orderId": "EVENT-00001",
      "scanId": "K7M2QX9P4R",
      "name": "Alex Doe",
      "customValues": {},
      "company": "Acme",
      "contactNo": "9876543210",
      "registrationType": "VIP",
      "email": "alex@example.com",
      "mealPreference": "VEG"
    },
    "entry": {
      "id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "counterId": "COUNTER_01",
      "deviceId": "DEVICE_01",
      "operator": "Operator 1",
      "scannedAt": "2026-11-20T10:30:00+05:30"
    },
    "replayed": false
  }
}
```

Success (idempotent replay of the same key): `200 OK`

```json
{
  "success": true,
  "message": "Check-in already processed (idempotent replay)",
  "data": {
    "attendee": { "orderId": "EVENT-00001", "scanId": "K7M2QX9P4R", "name": "Alex Doe", "customValues": {}, "company": "Acme", "contactNo": "9876543210", "registrationType": "VIP", "email": "alex@example.com", "mealPreference": "VEG" },
    "entry": { "id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b", "counterId": "COUNTER_01", "deviceId": "DEVICE_01", "operator": "Operator 1", "scannedAt": "2026-11-20T10:30:00+05:30" },
    "replayed": true
  }
}
```

Both `201` and `200` mean **the attendee is checked in**. `data.entry.id` is the transaction id.
`data.entry.scannedAt` is in the event timezone with a numeric offset, not UTC `Z`.

A replayed rejection returns the original HTTP status and message, plus `error.replayed: true`:

```json
{
  "success": false,
  "message": "Invalid barcode",
  "error": { "code": "INVALID_CODE", "replayed": true }
}
```

`error.replayed` is absent on the first (non-replayed) rejection. See
[Section 7](#7-idempotency-contract) for which outcomes are remembered.

Field notes:

- `data.attendee.customValues` is a JSON object of event-specific attendee fields. Display extra
  fields only if your UI understands them; otherwise ignore the object.
- `data.attendee.company`, `contactNo`, `registrationType`, `email`, `mealPreference` may be `null`.
  `name`, `orderId`, and `scanId` are always present.
- `data.entry.counterId`, `deviceId`, and `operator` are **human-readable snapshot strings**
  (`COUNTER_01`, `DEVICE_01`, `Operator 1`), not UUIDs. They come from the session, not the request.
- `data.entry.eventId` is the event UUID.
- The response intentionally contains no "present/absent" or attendance-status field. A successful
  entry **is** the check-in.

Rejections: `4xx` / `5xx` with `success: false` and `error.code`. See the full matrix in
[Section 8](#8-error-reference-and-app-behavior).

Operational behavior:

- If the same attendee is scanned twice at the same counter, **both scans are accepted** and create
  two entries. There is no "already checked in" rejection. If the operator UI needs a warning, it
  must derive that from `GET /checkins/history` or local state. Do not claim the backend enforces
  one check-in per attendee.
- The same Scan ID can be checked in at a different counter too; each counter gets its own entry.
- Check-ins are accepted only while the event status is `ACTIVE`. The event's calendar date does not
  block scanning.
- `scannedAt` is server time at commit, not device time. For offline queued scans, it is the time the
  retry succeeds, not the original scan time. The backend does not accept a client timestamp.

---

### 6.7 Manual check-in fallback

```http
POST /api/v1/checkins/manual
Authorization: Bearer <token>
Content-Type: application/json
```

Request body:

```json
{
  "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
  "scanId": "K7M2QX9P4R",
  "idempotencyKey": "6f5e4d3c-2b1a-4098-8776-655443322110"
}
```

| Field | Type | Rules |
|---|---|---|
| `eventId` | string (UUID) | Required. Must equal the counter session's event id. |
| `scanId` | string | Required, trimmed. Must be a 10-character Scan ID. |
| `idempotencyKey` | string | Required, 8–128 characters. |

Behavior:

- Runs the exact same workflow as `POST /checkins`.
- Success body, status codes, rejection codes, and idempotency semantics are identical.
- It still expects a **Scan ID**, not an Order ID.
- If `eventId` differs from the counter's session event, the response is `404 INVALID_CODE`.
- There is no benefit over `POST /checkins` when the app already knows the counter's event. Keep it
  only as a compatibility/fallback path if your app design requires an explicit event id.

---

### 6.8 Check-in history (this counter)

```http
GET /api/v1/checkins/history?page=1&pageSize=25&sortOrder=desc
Authorization: Bearer <token>
```

Query parameters:

| Parameter | Type | Default | Rules |
|---|---|---|---|
| `page` | integer (coerced from string) | `1` | Minimum `1` |
| `pageSize` | integer (coerced from string) | `25` | `1`–`100` |
| `sortOrder` | string | `desc` | `asc` or `desc`, applied to `attemptedAt` |

Unknown query parameters are ignored.

Success: `200 OK`

Response header: `Cache-Control: no-store`

```json
{
  "success": true,
  "message": "Check-in history retrieved",
  "data": {
    "items": [
      {
        "id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
        "status": "ACCEPTED",
        "accepted": true,
        "rejectionReason": null,
        "submittedOrderId": "EVENT-00001",
        "submittedScanId": "K7M2QX9P4R",
        "attendeeId": "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70",
        "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
        "eventStatusAtAttempt": "ACTIVE",
        "counterId": "COUNTER_01",
        "deviceId": "DEVICE_01",
        "operator": "Operator 1",
        "entryId": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "attemptedAt": "2026-11-20T10:30:00+05:30",
        "result": "ACCEPTED",
        "orderId": "EVENT-00001",
        "attendeeName": "Alex Doe"
      },
      {
        "id": "f1e2d3c4-b5a6-4978-8a6b-5c4d3e2f1a0b",
        "status": "INVALID_CODE",
        "accepted": false,
        "rejectionReason": "Invalid barcode",
        "submittedOrderId": null,
        "submittedScanId": "NOPE-123",
        "attendeeId": null,
        "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
        "eventStatusAtAttempt": "ACTIVE",
        "counterId": "COUNTER_01",
        "deviceId": "DEVICE_01",
        "operator": "Operator 1",
        "entryId": null,
        "attemptedAt": "2026-11-20T10:29:10+05:30",
        "result": "REJECTED",
        "orderId": null,
        "attendeeName": null
      }
    ],
    "pagination": {
      "page": 1,
      "pageSize": 25,
      "total": 42,
      "totalPages": 2
    }
  }
}
```

Interpretation:

- The history contains **every recorded scan attempt for this counter**, accepted and rejected,
  including failures caused by an inactive event or a disabled counter.
- `result` is `ACCEPTED` when the attempt status is `ACCEPTED`; otherwise `REJECTED`.
  `accepted` is a boolean convenience flag.
- `status` is the authoritative audit status. Values you may see: `ACCEPTED`, `INVALID_CODE`,
  `EVENT_INACTIVE`, `COUNTER_DISABLED`, `COUNTER_INACTIVE`, `NOT_PERMITTED`, `UNAUTHORIZED`,
  `SERVER_ERROR`. `NOT_PERMITTED` can be set later by an administrator in the reports screen.
- `orderId` duplicates `submittedOrderId` for convenience. For a rejected scan it is usually `null`.
- For accepted attempts, `attendeeName` comes from the entry snapshot. For rejected scans it is
  usually `null`.
- `entryId` is non-null only for accepted attempts (it links to the created entry).
- `pagination.totalPages` is at least `1`, even when `total` is `0`.
- There is no server-side filter for `result`, status, date, or attendee. If the UI needs filters,
  page through the results and filter locally.

Errors: standard `401` / `403` described in [Section 8](#8-error-reference-and-app-behavior) and
`422 VALIDATION_ERROR` for bad pagination values.

---

### 6.9 Last accepted entry (this counter)

```http
GET /api/v1/checkins/last-accepted
Authorization: Bearer <token>
```

No query parameters.

Success: `200 OK` (even when there is no entry)

Response header: `Cache-Control: no-store`

With an entry:

```json
{
  "success": true,
  "message": "Last accepted entry retrieved",
  "data": {
    "attendee": {
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "orderId": "EVENT-00001",
      "scanId": "K7M2QX9P4R",
      "name": "Alex Doe",
      "customValues": {},
      "company": "Acme",
      "contactNo": "9876543210",
      "registrationType": "VIP",
      "email": "alex@example.com",
      "mealPreference": "VEG"
    },
    "entry": {
      "id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      "attendeeId": "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70",
      "eventId": "8b1e2f3a-4c5d-6e7f-8a9b-0c1d2e3f4a5b",
      "orderId": "EVENT-00001",
      "attendeeName": "Alex Doe",
      "counterId": "COUNTER_01",
      "deviceId": "DEVICE_01",
      "operator": "Operator 1",
      "scannedAt": "2026-11-20T10:30:00+05:30"
    }
  }
}
```

When the counter has no accepted entries:

```json
{
  "success": true,
  "message": "Last accepted entry retrieved",
  "data": { "attendee": null, "entry": null }
}
```

Use this on the dashboard to show "Last checked in: Alex Doe — 10:30". It ignores rejected scans.
It is based on committed entries, so an entry whose attempt was later marked `NOT_PERMITTED` by an
administrator can still appear here.

---

## 7. Idempotency contract

The idempotency key is what makes retries safe on a flaky mobile network. The app must use it
correctly.

### 7.1 Rules

1. Generate a new key for each **logical scan attempt** (for example, UUID v4).
2. Persist the key **before** sending the request, together with the Scan ID, so a crash or app
   restart can retry the same logical scan.
3. Reuse the same key **only** when retrying the same logical scan, whether due to a timeout, a
   network error, a `500`, or a re-login.
4. Never reuse a key for a different attendee or a different Scan ID. The server scopes uniqueness to
   `counter + idempotencyKey`; if you reuse a key with a different `scanId`, the server returns the
   **original** result and ignores the new `scanId`.
5. The key is 8–128 characters after trimming.
6. Keys are stored with the audit record; there is no documented expiry/TTL. Treat them as permanent
   for the event.

### 7.2 Which outcomes are remembered

| Outcome | Key stored? | Retry with the same key returns |
|---|---|---|
| `201` accepted | Yes | `200` with the original `entry.id` and `scannedAt`, `data.replayed: true` |
| `404 INVALID_CODE` | Yes | The same `404`, with `error.replayed: true` |
| `403 EVENT_INACTIVE` | Yes | The same `403`, with `error.replayed: true` |
| `403 COUNTER_DISABLED` | No | A fresh attempt (after the admin re-enables) |
| `401 COUNTER_INACTIVE` | No | A fresh attempt (after re-login) |
| `401 UNAUTHORIZED` / `INVALID_TOKEN` | No | A fresh attempt (after re-login) |
| `500 SERVER_ERROR` | No | A fresh attempt; safe to retry with the same key |
| `422 VALIDATION_ERROR` | No audit row | Fix the request; use a new key or the same key, no scan was recorded |
| `403 NOT_PERMITTED` (set later by admin) | Already stored | The same `403` with `error.replayed: true` |

### 7.3 Critical consequences

- **`EVENT_INACTIVE` is remembered.** If the operator scans while the event is inactive, that key is
  consumed with a rejection. After the event is activated, retrying the **same key** will still
  return the old `403 EVENT_INACTIVE` forever. When the operator intentionally scans again after the
  event becomes active, **generate a new key**.
- **`INVALID_CODE` is remembered.** If the operator mistypes and then scans the correct code, the
  correct scan needs a **new key**. Same key would return the old `404`.
- **Automatic retries** (timeout, `500`, network loss) must use the **same key**. This is how the app
  avoids duplicate entries when the original request actually committed but the response was lost.
- A successful replay returns the original `entry.id` and `scannedAt`, so the UI can show the same
  result without creating a duplicate.

### 7.4 Concurrency

If the app sends the same key twice concurrently (for example, a double tap), exactly one entry is
created. Both requests report success with the same `entry.id`; the first may return `201` and the
others `200`. The app should still avoid parallel submissions for the same scan, but the backend is
safe.

---

## 8. Error reference and app behavior

### 8.1 Check-in rejection codes

These come from the check-in workflow. The error code always equals the audit status.

| HTTP | `error.code` | Message | Meaning | App action |
|---|---|---|---|---|
| `404` | `INVALID_CODE` | `Invalid barcode` | Scan ID is not exactly 10 characters (but non-empty), not found, belongs to another event, or was archived. Also returned when the manual `eventId` differs from the session event. | Show "Invalid code". If the operator wants to try again, use a **new key**. |
| `403` | `EVENT_INACTIVE` | `Event is currently inactive` | The counter's event is not `ACTIVE`. No attendee lookup happened. | Stop scanning, show a banner. After activation, scan again with a **new key**. |
| `403` | `COUNTER_DISABLED` | `This counter has been disabled by the administrator` | Admin disabled the counter. | Clear token, block the app, show "Counter disabled". |
| `401` | `COUNTER_INACTIVE` | `Counter session is no longer active. Please log in again` | Session logged out, expired, revoked, or the counter was reassigned to another event. | Preserve pending queue, go to login, re-login, retry pending items with their existing keys. |
| `403` | `NOT_PERMITTED` | `This scan has been marked as not permitted by the administrator` | An administrator marked the original attempt as not permitted. Usually only seen on a replay of an old key. | Show the message; do not retry. |
| `401` | `UNAUTHORIZED` | `Authentication required` | Missing/malformed token, or session/counter id missing. | Log in. |
| `500` | `SERVER_ERROR` | `Check-in could not be processed` | The transaction failed and nothing was committed. | Retry with the **same key** and backoff. |

### 8.2 Authentication / platform errors

| HTTP | `error.code` | Meaning | App action |
|---|---|---|---|
| `401` | `INVALID_TOKEN` | Bad JWT signature or malformed claims. | Clear token, log in. |
| `403` | `FORBIDDEN` | Role mismatch (for example, an admin token on a counter route). | Use the counter login. |
| `401` | `COUNTER_INACTIVE` | Session invalid. | Log in. |
| `403` | `COUNTER_DISABLED` | Counter disabled. | Block and show message. |
| `409` | `SESSION_ALREADY_ACTIVE` | Login rejected because another session is active. | Log out the other device or ask the admin to revoke. |
| `401` | `INVALID_CREDENTIALS` | Wrong login ID/password. | Re-enter credentials. |
| `422` | `VALIDATION_ERROR` | Body/query/params invalid. `error.details` lists fields. | Fix the request. Do not blindly retry. |
| `400` | `INVALID_JSON` | Body is not valid JSON. | Fix serialization. |
| `400` | `PAYLOAD_TOO_LARGE` | Body exceeds 100 KB. | Fix payload. |
| `404` | `NOT_FOUND` | Unknown route. | Check the URL and API version. |
| `500` | `INTERNAL_ERROR` | Unhandled server error. | Retry with backoff; if persistent, contact support with `X-Request-Id`. |
| `503` | `DB_UNAVAILABLE` | Health check only: database unreachable. | Retry; show offline state. |
| `409` | `AUDIT_IMMUTABLE` | Attempted to modify an audit record. Not expected on mobile. | Do not retry. |
| `409` | `CONFLICT` | A unique constraint conflict outside the normal flow. | Do not retry blindly. |

### 8.3 HTTP status handling summary

| Status | App behavior |
|---|---|
| `200`, `201` | Success. Show the attendee / result. |
| `400` | Programming/serialization error. Log and fix; do not retry. |
| `401` | Session/auth problem. Preserve queue, clear token, log in. |
| `403` | Business block (event inactive, counter disabled, wrong role). Show message; only retry after the cause is fixed. |
| `404` | Invalid scan/order code, or wrong URL. For `INVALID_CODE`, allow a new scan with a new key. |
| `409` | Conflict (duplicate login, rare DB conflict). Explain and allow manual retry. |
| `422` | Validation error. Fix payload. |
| `500` | Transient server failure. Retry the same logical scan with the same key, exponential backoff. |
| `503` | Service/database unavailable. Retry with backoff. |
| Network timeout | Treat as "unknown outcome": retry the same key. The server may have committed. |

There is **no rate limiting** implemented on these endpoints. Still throttle the UI (one in-flight
scan at a time) and use backoff for retries. The server does not send `Retry-After`.

### 8.4 Middleware order (why an error may "mask" another)

For check-in requests, the server evaluates in this order:

1. `Authorization` header / JWT signature.
2. Role (`counter`).
3. Database session validation (enabled, active, not expired, `jti` match).
4. Request body validation.

So a request with both an expired session and a malformed body returns `401 COUNTER_INACTIVE`, not
`422`. Always resolve auth errors first, then validation errors.

---

## 9. Offline queue and retry policy (recommended)

A counter venue often has poor connectivity. The backend is designed for safe retries; the app should
implement this queue.

### 9.1 Queue item

Persist locally (encrypted storage or app-private database):

```json
{
  "idempotencyKey": "b0f0c1d2-3e4f-4a5b-8c9d-0e1f2a3b4c5d",
  "scanId": "K7M2QX9P4R",
  "orderId": "EVENT-00001",
  "name": "Alex Doe",
  "createdAtDevice": "2026-11-20T10:29:50+05:30",
  "attempts": 0,
  "state": "PENDING"
}
```

`createdAtDevice` is for operator display only. The server records its own time.

### 9.2 Processing rules

1. Send one queue item at a time. Do not run parallel check-ins for the same counter unless the UI
   explicitly supports it.
2. On success (`200`/`201`): mark `DONE`, store the returned entry id, show the result.
3. On `500` or network error/timeout: keep the item `PENDING`, retry with the **same key**.
   Backoff: 1s, 2s, 4s, 8s, 15s, 30s, then every 30–60s while the app is open.
4. On `401`: set the queue to `PAUSED`, clear the token, show login. After login, resume with the
   same keys. Do not generate new keys.
5. On `403 EVENT_INACTIVE` / `403 COUNTER_DISABLED`: mark the item `REJECTED` with the reason and
   show it. Do not retry automatically. If the event is later activated, a **manual new scan** needs
   a new key.
6. On `404 INVALID_CODE`: mark `REJECTED` and show "Invalid code". A corrected scan is a new logical
   attempt and needs a new key.
7. On `422`: mark `FAILED` (app bug or corrupt queue item). Log it; do not loop.
8. Do not drop a `PENDING` item just because the app restarted. Reload it and retry with the same
   key.
9. Clear the queue on logout **only after** confirming with the operator; otherwise unsynced scans
   will be lost. If the operator logs out with pending items, warn them.

### 9.3 What "checked in" means with offline scans

The attendee is checked in only when the server returns `200`/`201`. A queued scan is not yet
checked in. The UI should show "Pending sync" rather than a green success until the server confirms.
When the retry succeeds, `scannedAt` is the server time of the successful retry.

---

## 10. Time and timezone handling

| Value | Format / timezone |
|---|---|
| `session.loginAt`, `lastActivityAt`, `expiresAt` | UTC ISO-8601 with `Z` |
| `entry.scannedAt` (check-in success, last accepted) | Event timezone with numeric offset, e.g. `2026-11-20T10:30:00+05:30` |
| `attemptedAt` (history) | Event timezone with numeric offset |
| `event.eventDate` | Calendar date `YYYY-MM-DD` |
| `health.data.time` | UTC ISO-8601 with `Z` |

Rules:

- Do not parse event-time strings as UTC. They include an explicit offset; use an offset-aware parser.
- The event timezone is available from `GET /counters/me` (`data.event.timezone`).
- The device clock is not used for check-in time. Do not send a client timestamp; the server ignores
  it and uses its own clock.
- Session expiry is enforced on the server. A wrong device clock does not extend or shorten the
  session, but a local countdown based on `expiresInSeconds` will drift if the app is suspended.
  Re-check with `/counters/me` on resume and route to login on `401`.

---

## 11. Field dictionary

### `counter` object (login)

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | Internal counter id. Not for display. |
| `counterId` | string (≤50) | Human counter identifier, e.g. `COUNTER_01`. |
| `deviceId` | string (≤100) | Assigned device identifier. |
| `eventId` | UUID | Event the counter belongs to. |
| `assignedOperator` | string (≤150) | Operator name snapshot. |

### `session` object

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | Session id. |
| `eventId` | UUID | Event for this session. |
| `loginAt` | ISO UTC | Login time. |
| `lastActivityAt` | ISO UTC | Last request activity (updated at most every ~30 seconds). |
| `expiresAt` | ISO UTC | Fixed expiry. |
| `expiresInSeconds` | integer | Seconds remaining, computed at response time. |

### `counter` object (`/counters/me`)

Includes the login fields plus:

| Field | Type | Notes |
|---|---|---|
| `isEnabled` | boolean | Admin permission to operate. |
| `liveStatus` | `ACTIVE` / `INACTIVE` | Informational session-derived status. |
| `createdAt`, `updatedAt` | ISO UTC | Record timestamps. |

It deliberately omits `loginId` and `allowMultipleSessions`.

### `event` object (`/counters/me`)

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | Event id. |
| `eventName` | string | Display name. |
| `eventDate` | `YYYY-MM-DD` | Informational date. |
| `status` | `ACTIVE` / `INACTIVE` | Scanning is allowed only when `ACTIVE`. |
| `timezone` | IANA string | Timezone for scan timestamps. |
| `codeFormat` | `BARCODE` / `QR` | Printed code format. |

### `check-in` success

| Field | Type | Notes |
|---|---|---|
| `data.attendee.orderId` | string | Attendee's Order ID. |
| `data.attendee.scanId` | string (10) | Scan ID. |
| `data.attendee.name` | string | Attendee name. |
| `data.attendee.customValues` | object | Event-specific fields. |
| `data.attendee.company` | string / null | Company. |
| `data.attendee.contactNo` | string / null | Contact number. |
| `data.attendee.registrationType` | string / null | Category. |
| `data.attendee.email` | string / null | Email. |
| `data.attendee.mealPreference` | `VEG` / `NON_VEG` / null | Meal preference. |
| `data.entry.id` | UUID | Entry transaction id (idempotency anchor). |
| `data.entry.eventId` | UUID | Event id. |
| `data.entry.counterId` | string | Counter identifier snapshot. |
| `data.entry.deviceId` | string | Device identifier snapshot. |
| `data.entry.operator` | string | Operator name snapshot. |
| `data.entry.scannedAt` | event-time ISO | Server commit time. |
| `data.replayed` | boolean | `true` for an idempotent replay. |

### Attendance lookup item

| Field | Type | Notes |
|---|---|---|
| `orderId` | string | Exact Order ID. |
| `scanId` | string (10) | Scan ID to send to check-in. |
| `name` | string | Attendee name. |

### History item

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | Attempt id. |
| `status` | string | Audit status (see Section 6.8). |
| `accepted` | boolean | `status === "ACCEPTED"`. |
| `result` | `ACCEPTED` / `REJECTED` | UI convenience. |
| `rejectionReason` | string / null | Human reason for rejections. |
| `submittedOrderId` | string / null | Order ID recorded for accepted attempts. |
| `submittedScanId` | string / null | Raw submitted code. |
| `attendeeId` | UUID / null | Resolved attendee, when known. |
| `eventId` | UUID / null | Event context. |
| `eventStatusAtAttempt` | `ACTIVE` / `INACTIVE` / null | Event status at scan time. |
| `counterId` | string | Counter identifier snapshot. |
| `deviceId` | string | Device snapshot. |
| `operator` | string | Operator snapshot. |
| `entryId` | UUID / null | Entry created by an accepted attempt. |
| `attemptedAt` | event-time ISO | Attempt time. |
| `orderId` | string / null | Alias of `submittedOrderId`. |
| `attendeeName` | string / null | Name snapshot for accepted attempts. |

### Last accepted entry

`data.attendee` contains `eventId`, `orderId`, `scanId`, `name`, `customValues`, `company`,
`contactNo`, `registrationType`, `email`, `mealPreference`.

`data.entry` is the standard entry DTO: `id`, `attendeeId`, `eventId`, `orderId`, `attendeeName`,
`counterId`, `deviceId`, `operator`, `scannedAt`.

---

## 12. cURL examples

### Login

```bash
curl -X POST "https://<host>/api/v1/auth/counter/login" \
  -H "Content-Type: application/json" \
  -d '{"loginId":"COUNTER_LOGIN_01","password":"Counter#Pass1"}'
```

### Profile

```bash
curl "https://<host>/api/v1/counters/me" \
  -H "Authorization: Bearer $TOKEN"
```

### Attendee lookup

```bash
curl "https://<host>/api/v1/checkins/attendees" \
  -H "Authorization: Bearer $TOKEN"
```

### Check in

```bash
curl -X POST "https://<host>/api/v1/checkins" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: $(uuidgen)" \
  -d '{"scanId":"K7M2QX9P4R","idempotencyKey":"b0f0c1d2-3e4f-4a5b-8c9d-0e1f2a3b4c5d"}'
```

### Retry the same scan

Send the **same** body (same `idempotencyKey`) again. Expect `200` with `data.replayed: true` and the
same `data.entry.id`.

### History

```bash
curl "https://<host>/api/v1/checkins/history?page=1&pageSize=25&sortOrder=desc" \
  -H "Authorization: Bearer $TOKEN"
```

### Last accepted

```bash
curl "https://<host>/api/v1/checkins/last-accepted" \
  -H "Authorization: Bearer $TOKEN"
```

### Logout

```bash
curl -X POST "https://<host>/api/v1/auth/counter/logout" \
  -H "Authorization: Bearer $TOKEN"
```

---

## 13. Security and privacy requirements for the app

1. Use HTTPS in production. Reject invalid certificates; do not add trust-all workarounds.
2. Store the token in platform secure storage. Never in plain preferences, files, or logs.
3. Do not log request/response bodies for login, attendee lookup, or check-in success. They contain
   passwords in the login case and attendee PII in the others.
4. Clear token, cached attendee list, and any cached attendee details on logout, on `401`, and when
   the app detects the device is no longer assigned to the counter.
5. Do not send counter identity in request bodies. The server ignores it and uses the session.
6. If the device is lost, the administrator must disable the counter or reset its password. Both
   revoke active sessions immediately. The app cannot revoke another device's session.
7. Avoid screenshots of attendee details on shared devices if your threat model requires it.
8. The attendee lookup and success responses contain personal data. Do not upload them to analytics
   or crash-reporting services.

---

## 14. Known limitations and integration notes

These are current backend behaviors the app must design around. They are not bugs in the app.

1. **No check-in by Order ID on the server.** Resolve Order IDs through `GET /checkins/attendees`.
2. **No duplicate-check-in prevention.** Scanning the same attendee twice creates two entries.
   The backend does not return "already checked in". Build any warning in the app from local state
   or `GET /checkins/history`.
3. **No server-side attendee search endpoint.** The lookup returns the full event list. Search
   locally.
4. **No history filters.** `GET /checkins/history` supports only `page`, `pageSize`, `sortOrder`.
5. **No refresh token.** Re-login when the session ends.
6. **Fixed session lifetime.** The default is 14 hours; activity does not extend it. Plan shift
   changes around it.
7. **No client timestamp.** Offline scans are recorded at server commit time.
8. **No API rate limiting.** The app is responsible for not hammering the server.
9. **Idempotent rejections are permanent for that key.** `INVALID_CODE` and `EVENT_INACTIVE` are
   remembered. Use a new key for a deliberate re-scan.
10. **The event date does not gate scanning.** Only `event.status` does. The operator may be able to
    scan before/after the printed date if the event is still `ACTIVE`.
11. **Admin actions can change history.** An administrator can mark an accepted attempt as
    `NOT_PERMITTED`. The original entry remains, but history shows `REJECTED` / `NOT_PERMITTED`.
    Replaying the original idempotency key then returns `403 NOT_PERMITTED`.

---

## 15. Developer checklist

Before handing the app to operators, verify:

- [ ] Login uses `loginId` + `password`, not email.
- [ ] Token is stored in secure storage and attached as `Bearer` on every protected call.
- [ ] Login failure codes (`401`, `403 COUNTER_DISABLED`, `409 SESSION_ALREADY_ACTIVE`) each show a
      distinct message.
- [ ] `GET /counters/me` runs on app start/resume and on `401`.
- [ ] Event `INACTIVE` disables the scan button.
- [ ] QR parsing extracts the raw 10-character Scan ID; URLs are unwrapped; value is trimmed and
      uppercased.
- [ ] Typed Order ID resolves through the cached `GET /checkins/attendees` list; unknown IDs never
      hit the check-in API.
- [ ] A fresh idempotency key is generated per logical scan and persisted before the request.
- [ ] Automatic retries reuse the same key; deliberate re-scans after `INVALID_CODE` /
      `EVENT_INACTIVE` use a new key.
- [ ] `200` and `201` are both treated as success; `data.replayed` is understood.
- [ ] Success UI shows attendee name, company/order ID, and `entry.scannedAt` in event time.
- [ ] `401` clears the token, preserves the queue, and returns to login.
- [ ] `403 COUNTER_DISABLED` blocks the app and asks the operator to contact the admin.
- [ ] `500`/timeout retries with backoff and the same key.
- [ ] Offline queue survives app restart and shows "pending sync" until confirmed.
- [ ] Logout calls the API (best effort), clears token/PII/queue with a warning if unsynced, and
      returns to login.
- [ ] Attendee data is not written to logs or analytics.
- [ ] `X-Request-Id` is captured for support when a scan fails unexpectedly.
- [ ] `GET /api/v1/health` is used to detect connectivity/DB readiness before the doors open.

---

## 16. Quick reference: all mobile calls

| Method | Path | Body / query | Success | Notes |
|---|---|---|---|---|
| `GET` | `/health` | — | `200` | No auth; DB readiness |
| `POST` | `/auth/counter/login` | `{ loginId, password }` | `200` | Returns token + session |
| `GET` | `/counters/me` | — | `200` | Profile, session, event |
| `GET` | `/auth/counter/me` | — | `200` | Alias of `/counters/me` |
| `POST` | `/auth/counter/logout` | — | `200` | Revokes current session |
| `GET` | `/checkins/attendees` | — | `200` | Full Order ID → Scan ID list |
| `POST` | `/checkins` | `{ scanId, idempotencyKey }` | `201` new / `200` replay | Primary check-in |
| `POST` | `/checkins/manual` | `{ eventId, scanId, idempotencyKey }` | `201` new / `200` replay | Fallback; same workflow |
| `GET` | `/checkins/history` | `page`, `pageSize`, `sortOrder` | `200` | Accepted + rejected attempts |
| `GET` | `/checkins/last-accepted` | — | `200` | Latest accepted entry or nulls |

All paths are relative to `/api/v1`.
