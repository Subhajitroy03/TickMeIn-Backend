# Bulk Email Campaign System — Architecture, System Workflow & Frontend Integration Guide

This document is the complete backend architecture overview and HTTP integration contract for the **persistent, resumable bulk email campaign system** under `/api/v1/admin/events/:eventId/mail`.

> **Target audience:** Frontend engineers integrating the Admin Mail Composer, Campaign Monitor, Multi-Day Resume flow, and Recipient Delivery Log against `tickmein_backend`.

---

## 1. System Architecture & How It Works

The backend runs as a **stateless Express app on Vercel Serverless** (`maxDuration: 30s`) backed by **Neon PostgreSQL** and **Inngest** for durable, asynchronous background job execution. When an admin starts or resumes a campaign, the backend commits the campaign state and a **transactional outbox event** in PostgreSQL in a single atomic transaction, dispatches the event to Inngest, and returns immediately — the admin can close the browser completely while Inngest executes bounded batches reliably.

```text
Admin Dashboard                     Express API (Vercel)            PostgreSQL (Neon)                 Inngest + SMTP
───────────────                     ────────────────────            ─────────────────                 ──────────────
1. Open Mail Tab  ──GET /readiness────────────────────────────────▶ email_daily_quotas + rate_limit
                  ──GET /variables────────────────────────────────▶ attendee_field_definitions
2. Compose & Test ──POST /preview───▶ Sanitize HTML, PNG data URI
                  ──POST /test──────▶ Reserve quota + rate limit ─▶ email_daily_quotas ─────────────▶ Send 1 test email
3. Create / Edit  ──POST/PUT /campaigns───────────────────────────▶ email_campaigns + recipients
4. Start          ──POST /start─────▶ Tx: SENDING + outbox_events ─▶ outbox_events (PENDING)
                                      Dispatch outbox ──────────────────────────────────────────────▶ mail/campaign.start.v1
5. Background Run (Browser can close!)                              claim PENDING (SKIP LOCKED) ◀─────▶ mail/campaign.batch.v1
                                                                    reserve quota (<=500/day IST)       (step: prepare ->
                                                                    reserve 60s rate (<=60/min)          step: smtp-send ->
                                                                    set smtpSubmittedAt fence            step: persist-outcome)
                                                                    persist SENT/FAILED/UNKNOWN ◀─────▶ Gmail SMTP
6. Poll Progress  ──GET /progress─────────────────────────────────▶ Live DB counts, quota, 60s usage
7. Daily Limit    ────────────────────────────────────────────────▶ status=PAUSED_DAILY_LIMIT
   (Next Day IST) ──POST /resume────▶ Tx: SENDING + outbox_events ─▶ mail/campaign.resume.v1 ─────────▶ Resumes PENDING only
```

### Core Design Guarantees

1. **No in-memory queues / no lost progress on browser close:**
   Every recipient's status (`PENDING`, `PROCESSING`, `SENT`, `FAILED`, `SKIPPED`, `UNKNOWN`) and snapshots live in PostgreSQL. If the admin closes the browser tab mid-campaign, all progress is preserved.
2. **Global Daily Quota (`MAIL_DAILY_LIMIT=500`, `Asia/Kolkata`):**
   Tracked in `email_daily_quotas` keyed by `(sender_scope, quota_date)` where `quota_date` is the `YYYY-MM-DD` calendar day in `Asia/Kolkata` (not UTC or server local time).
   - Shared globally across **all** campaigns using the same SMTP sender account (`SMTP_FROM_EMAIL || SMTP_USER`).
   - Atomically reserved **before** SMTP submission using row-level `SELECT ... FOR UPDATE`.
   - Definitive failures (4xx/5xx rejections) release the reserved slot; successful `SENT` increments `accepted_count`; ambiguous post-submission drops (`UNKNOWN`) conservatively hold `unknown_count` so the sender never exceeds 500/day.
3. **Global Rolling 60-Second Rate Limit (`MAIL_RATE_LIMIT_PER_MINUTE=60`):**
   Tracked in `email_rate_limit_events` using a PostgreSQL transaction advisory lock (`pg_advisory_xact_lock`). Across all concurrent Vercel instances, no more than 60 SMTP submission attempts can start in any rolling 60-second window.
4. **Multi-Day Pause & Explicit Manual Resume:**
   - As soon as daily capacity reaches 500, processing stops cleanly, releases any unclaimed/current lease back to `PENDING`, and transitions the campaign to `PAUSED_DAILY_LIMIT`.
   - Campaigns **never** auto-resume at midnight. On the next `Asia/Kolkata` calendar day, the admin must explicitly click **Resume** (`POST .../resume`).
   - Resuming before the next `Asia/Kolkata` midnight returns `409 DAILY_QUOTA_EXHAUSTED` with `nextResetAt`.
   - `SENT` recipients are never re-queued or re-sent.
5. **Individualized QR / Barcode PNG Attachments (No PII in code):**
   - Generates a fresh PNG per recipient from `scanIdSnapshot` only (`qrcode` for `QR`, `bwip-js` Code 128 for `BARCODE`).
   - Attaches it as `<orderId>-code.png` (`Content-Disposition: attachment`) AND replaces `{{code_image}}` in the HTML body with `<img src="cid:scan-code" ... />`.
6. **Crash / Timeout Safety (Leases & Bounded Batches):**
   - At most `MAIL_BATCH_SIZE` (`10`, max `25`) recipients are claimed sequentially per `/process` call, bounded by `MAIL_INVOCATION_BUDGET_MS` (`20000` ms with a 2.5s safety margin), well under Vercel's 30s limit.
   - Claimed rows get a 45-second lease (`locked_at`, `locked_by`, `lease_expires_at`). If a Vercel invocation crashes, expired leases are automatically recovered back to `PENDING` on the next run.

---

## 2. Campaign & Recipient Lifecycle

### Campaign Statuses

| Status | Meaning | Allowed Actions |
|---|---|---|
| `DRAFT` | Saved without queuing for immediate start | `Start`, `Cancel` |
| `READY` | Snapshotted and ready to send | `Start`, `Pause`, `Cancel` |
| `SENDING` | Actively accepting `/process` batches | `Process`, `Pause`, `Cancel` |
| `PAUSED` | Manually paused by admin or paused on SMTP auth error | `Resume`, `Retry` (if failed > 0), `Cancel` |
| `PAUSED_DAILY_LIMIT` | Stopped automatically because today's `Asia/Kolkata` quota reached 500 | `Resume` (next IST day), `Retry`, `Cancel` |
| `COMPLETED` | All eligible recipients reached terminal states (`totalPending === 0`) | `Retry` (if `totalFailed > 0`) |
| `FAILED` | All attempted recipients failed (`totalPending === 0`, `totalAccepted === 0`, `totalFailed > 0`) | `Retry`, `Resume`, `Cancel` |
| `CANCELLED` | Permanently cancelled; remaining `PENDING` marked `SKIPPED` | None (read-only) |

### Recipient Statuses

| Status | Meaning |
|---|---|
| `PENDING` | Waiting to be processed (or scheduled for exponential-backoff retry after `nextAttemptAt`) |
| `PROCESSING` | Currently leased by an active `/process` worker |
| `SENT` | Accepted by SMTP relay (`providerMessageId` and `sentAt` saved). Never re-sent. Does **not** prove inbox delivery without provider webhooks |
| `FAILED` | Permanent 5xx rejection or exhausted `MAIL_MAX_RETRIES` (3) 4xx attempts |
| `SKIPPED` | Excluded during campaign creation (missing/invalid/duplicate email) or campaign cancellation |
| `UNKNOWN` | Connection lost *after* SMTP `DATA` submission—avoid blind retry; reserved in daily quota |

---

## 3. Authentication, Permissions & Response Envelope

- **Headers:**
  ```http
  Authorization: Bearer <admin-jwt>
  Content-Type: application/json
  ```
- **Permission required:** `attendees:mail` (owner account has `*`). Check `GET /api/v1/auth/admin/me` -> `permissions` in the frontend to gate the Mail UI.
- **Success envelope:**
  ```json
  { "success": true, "message": "...", "data": {} }
  ```
- **Error envelope:**
  ```json
  { "success": false, "message": "...", "error": { "code": "...", "details": {} } }
  ```

---

## 4. Complete API Reference (`/api/v1/admin/events/:eventId/mail`)

### 4.1 Check Mail Readiness
```http
GET /api/v1/admin/events/:eventId/mail/readiness
```
Checks whether the event has an email field/addresses configured, whether SMTP is configured on the server, and today's `Asia/Kolkata` quota.

**Response `200`:**
```json
{
  "success": true,
  "message": "Mail readiness retrieved",
  "data": {
    "canSend": true,
    "smtpConfigured": true,
    "blockingCode": null,
    "blockingMessage": null,
    "summary": {
      "hasEmailField": true,
      "totalSelected": 250,
      "validCount": 235,
      "missingEmailCount": 10,
      "invalidEmailCount": 3,
      "duplicateEmailCount": 2,
      "eligibleCount": 235,
      "excludedCount": 15,
      "samples": {
        "missing": [{ "attendeeId": "...", "orderId": "EVT-010", "name": "Jane", "email": null, "reason": "Missing email address" }],
        "invalid": [{ "attendeeId": "...", "orderId": "EVT-011", "name": "Bob", "email": "bad@", "reason": "Invalid email address syntax" }],
        "duplicate": [{ "attendeeId": "...", "orderId": "EVT-012", "name": "Dup", "email": "a@b.com", "reason": "Duplicate email address in selected audience" }]
      }
    },
    "quota": {
      "quotaDate": "2026-11-20",
      "timezone": "Asia/Kolkata",
      "dailyLimit": 500,
      "acceptedToday": 0,
      "reservedToday": 0,
      "unknownToday": 0,
      "usedToday": 0,
      "remainingToday": 500,
      "rateLimitPerMinute": 60,
      "nextResetAt": "2026-11-20T18:30:00.000Z"
    }
  }
}
```
Possible `blockingCode` values when `canSend === false`:
- `EMAIL_FIELD_REQUIRED` — Attendees table has no `EMAIL` field and no stored email addresses. **Restrict mail sending in UI.**
- `NO_ATTENDEES` — Event has 0 active attendees.
- `NO_ELIGIBLE_RECIPIENTS` — Attendees exist, but 0 have a valid email address.

---

### 4.2 List Available Template Variables
```http
GET /api/v1/admin/events/:eventId/mail/variables
```
Returns standard placeholders plus every active custom field (`attendee_field_definitions`) for the event.

**Response `200`:**
```json
{
  "success": true,
  "message": "Mail template variables retrieved",
  "data": {
    "eventId": "5b2ae502-...",
    "codeFormat": "QR",
    "variables": [
      { "key": "name", "token": "{{name}}", "label": "Attendee Name", "source": "standard", "dataType": "STRING", "sampleValue": "Alex Doe" },
      { "key": "user_name", "token": "{{user_name}}", "label": "Attendee Name (alias)", "source": "standard", "dataType": "STRING", "sampleValue": "Alex Doe" },
      { "key": "email", "token": "{{email}}", "label": "Email Address", "source": "standard", "dataType": "EMAIL", "sampleValue": "alex@example.com" },
      { "key": "order_id", "token": "{{order_id}}", "label": "Order ID", "source": "standard", "dataType": "STRING", "sampleValue": "EVT-000125" },
      { "key": "scan_id", "token": "{{scan_id}}", "label": "Scan ID", "source": "standard", "dataType": "STRING", "sampleValue": "ABCD2345EF" },
      { "key": "event_name", "token": "{{event_name}}", "label": "Event Name", "source": "standard", "dataType": "STRING", "sampleValue": "Annual Summit" },
      { "key": "event_date", "token": "{{event_date}}", "label": "Event Date", "source": "standard", "dataType": "DATE", "sampleValue": "2026-11-20" },
      { "key": "company", "token": "{{company}}", "label": "Company", "source": "standard", "dataType": "STRING", "sampleValue": "Acme Corp" },
      { "key": "code_image", "token": "{{code_image}}", "label": "QR / Barcode Inline Image", "source": "standard", "dataType": "IMAGE", "sampleValue": "[QR/Barcode Image]" },
      { "key": "registration_type", "token": "{{registration_type}}", "label": "Registration Type", "source": "custom", "dataType": "SELECT", "sampleValue": "VIP" }
    ]
  }
}
```
> **Note:** Unknown `{{variables}}` are rejected with `422 UNKNOWN_TEMPLATE_VARIABLE`. `{{code_image}}` is disallowed in `subject` (`422 INVALID_TEMPLATE_VARIABLE`).

---

### 4.3 Preview Rendered Email
```http
POST /api/v1/admin/events/:eventId/mail/preview
```
**Body:**
```json
{
  "subject": "Your Pass for {{event_name}} - {{order_id}}",
  "htmlBody": "<p>Hi {{user_name}},</p><p>Show this code at check-in:</p>{{code_image}}",
  "textBody": "Optional custom plain text override",
  "codeFormat": "QR",
  "attendeeId": "optional-attendee-uuid"
}
```
- `codeFormat` defaults to the event's `codeFormat` (`BARCODE` or `QR`).
- `attendeeId` defaults to the first active attendee (or a built-in sample if none exist yet).

**Response `200`:**
```json
{
  "success": true,
  "message": "Mail preview generated",
  "data": {
    "subject": "Your Pass for Product Launch - EVT-000125",
    "html": "<p>Hi Alex Doe,</p><p>Show this code at check-in:</p><img src=\"data:image/png;base64,...\" alt=\"Check-in Code\" ... />",
    "text": "Hi Alex Doe,\n\nShow this code at check-in:\n[Check-in Code attached: EVT-000125-code.png]",
    "codeFormat": "QR",
    "attachmentFilename": "EVT-000125-code.png",
    "codePreviewDataUri": "data:image/png;base64,...",
    "sampleAttendee": {
      "id": "...",
      "orderId": "EVT-000125",
      "scanId": "ABCD2345EF",
      "name": "Alex Doe"
    }
  }
}
```

---

### 4.4 Send Test Email
```http
POST /api/v1/admin/events/:eventId/mail/test
```
Sends one real SMTP email with a generated QR/Barcode PNG attached (`<orderId>-code.png`) and inline CID image (if `{{code_image}}` is present). Consumes 1 slot from today's daily quota on SMTP acceptance.

**Body:**
```json
{
  "toEmail": "admin@example.com",
  "subject": "Test: {{event_name}} Pass",
  "htmlBody": "<p>Hi {{user_name}},</p>{{code_image}}",
  "textBody": "Optional",
  "codeFormat": "BARCODE",
  "attendeeId": "optional-attendee-uuid"
}
```
**Response `200`:**
```json
{
  "success": true,
  "message": "Test email accepted by SMTP",
  "data": {
    "sent": true,
    "acceptedBySmtp": true,
    "messageId": "<abc@smtp.gmail.com>",
    "codeFormat": "BARCODE",
    "attachmentFilename": "EVT-000125-code.png",
    "quota": {
      "quotaDate": "2026-11-20",
      "timezone": "Asia/Kolkata",
      "dailyLimit": 500,
      "acceptedToday": 1,
      "campaignAcceptedToday": 0,
      "testAcceptedToday": 1,
      "reservedToday": 0,
      "unknownToday": 0,
      "usedToday": 1,
      "remainingToday": 499,
      "rateLimitPerMinute": 60,
      "nextResetAt": "2026-11-20T18:30:00.000Z"
    }
  }
}
```
**Errors:** `503 SMTP_NOT_CONFIGURED`, `409 DAILY_QUOTA_EXHAUSTED`, `429 RATE_LIMIT_EXCEEDED`, `502 SMTP_TLS_ERROR` / `SMTP_AUTH_FAILED` / `SMTP_SUBMISSION_FAILED`, `504 SMTP_OUTCOME_UNKNOWN`, `422 UNKNOWN_TEMPLATE_VARIABLE`.

---

### 4.5 Create Campaign (with Recipient Snapshotting)
```http
POST /api/v1/admin/events/:eventId/mail/campaigns
```
**Body:**
```json
{
  "name": "Event Invitation",
  "subject": "Hi {{user_name}}, your {{event_name}} pass",
  "htmlBody": "<p>Hi {{user_name}},</p><p>Order: {{order_id}}</p>{{code_image}}",
  "textBody": "Optional plain-text fallback (auto-generated from HTML if omitted)",
  "codeFormat": "QR",
  "audience": { "mode": "ALL" },
  "confirmExcludeInvalid": false,
  "saveAsDraft": false
}
```
**Supported `audience` modes:**
- `{ "mode": "ALL" }` — all active (non-archived) attendees in the event.
- `{ "mode": "SELECTED", "attendeeIds": ["uuid-1", "uuid-2"] }` — specific attendees (1–5000).
- `{ "mode": "FILTER", "q": "vip", "fieldFilters": { "registration_type": "VIP" } }` — matches the same typed filter rules as `GET /admin/events/:eventId/attendees`.

**Confirmation Gate (`422 RECIPIENT_CONFIRMATION_REQUIRED`):**
If **any** selected attendees have missing, invalid, or duplicate emails and `confirmExcludeInvalid` is `false` (the default), the backend **refuses** to create the campaign and returns the exact breakdown in `error.details`:
```json
{
  "success": false,
  "message": "Some selected attendees have missing, invalid, or duplicate email addresses. Confirm exclusion before creating this campaign.",
  "error": {
    "code": "RECIPIENT_CONFIRMATION_REQUIRED",
    "details": {
      "hasEmailField": true,
      "totalSelected": 250,
      "validCount": 235,
      "missingEmailCount": 10,
      "invalidEmailCount": 3,
      "duplicateEmailCount": 2,
      "eligibleCount": 235,
      "excludedCount": 15,
      "samples": { "missing": [...], "invalid": [...], "duplicate": [...] }
    }
  }
}
```
The frontend should display this summary to the admin and, once confirmed, re-send with `"confirmExcludeInvalid": true`. Excluded attendees are persisted as `SKIPPED` (never silently dropped).

**Response `201`:** Returns the created Campaign object (`status: "READY"`, or `"DRAFT"` if `saveAsDraft: true`).

---

### 4.6 Edit, List, Get Campaign Details & Live Progress
```http
PUT  /api/v1/admin/events/:eventId/mail/campaigns/:campaignId
GET  /api/v1/admin/events/:eventId/mail/campaigns?page=1&pageSize=25&status=PAUSED_DAILY_LIMIT
GET  /api/v1/admin/events/:eventId/mail/campaigns/:campaignId
GET  /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/progress
```
- `PUT /campaigns/:campaignId`: edits `name`, `subject`, `htmlBody`, `textBody`, `codeFormat`, `audience`, or `saveAsDraft` while the campaign is in `DRAFT` or `READY` status (`409 INVALID_CAMPAIGN_STATUS` otherwise).
- `GET /campaigns/:campaignId` and `GET /campaigns/:campaignId/progress`: return PostgreSQL-authoritative recipient breakdown (`pending`, `processing`, `acceptedBySmtp`, `failed`, `skipped`, `unknown`), `outbox` delivery counts, `quota` status (`usedToday`, `remainingToday`, `rateLimitUsedInWindow`, `rateLimitRemainingInWindow`, `nextResetAt`), and campaign lifecycle timestamps (`createdAt`, `startedAt`, `pausedAt`, `lastProcessedAt`, `completedAt`, `cancelledAt`, `failedAt`).

---

### 4.7 List Campaign Recipients, Attempt History & UNKNOWN Resolution
```http
GET  /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/recipients?page=1&pageSize=25&status=FAILED&q=alex
GET  /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/recipients/:recipientId
POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/recipients/:recipientId/resolve
```
- `status`: optional (`PENDING | PROCESSING | SENT | FAILED | SKIPPED | UNKNOWN`)
- `q`: searches `recipientName`, `recipientEmail`, `orderId`, `scanId`
- `GET .../recipients/:recipientId`: returns the recipient record plus `attemptHistory` (`email_send_attempts`) and `quotaReservations`.
- `POST .../recipients/:recipientId/resolve`: resolves an `UNKNOWN` recipient after administrative verification:
  - `{ "resolution": "MARK_SENT", "providerMessageId": "...", "note": "..." }` — transitions recipient to `SENT` and reservation to `ACCEPTED`.
  - `{ "resolution": "MARK_FAILED", "releaseQuota": false, "note": "..." }` — transitions recipient to `FAILED`.
  - `{ "resolution": "MARK_SKIPPED", "releaseQuota": false, "note": "..." }` — transitions recipient to `SKIPPED`.
  - `{ "resolution": "REQUEUE", "confirmNotSent": true, "autoStart": false, "note": "..." }` — explicitly re-queues back to `PENDING` (and releases quota reservation) only when confirmed not sent.

**Item shape:**
```json
{
  "id": "uuid",
  "campaignId": "uuid",
  "attendeeId": "uuid",
  "recipientEmail": "alex@example.com",
  "recipientName": "Alex Doe",
  "orderId": "EVT-000125",
  "scanId": "ABCD2345EF",
  "status": "SENT",
  "attempts": 1,
  "lastAttemptAt": "2026-11-20T05:10:00.000Z",
  "nextAttemptAt": null,
  "sentAt": "2026-11-20T05:10:01.000Z",
  "providerMessageId": "<msg-1@smtp.gmail.com>",
  "failureType": null,
  "retryable": false,
  "lastError": null
}
```
`failureType` is `null` or `"TEMPORARY" | "PERMANENT" | "AUTHENTICATION" | "UNKNOWN"`. Only `TEMPORARY` failures with `retryable: true` are automatically retried with exponential backoff + jitter.

---

### 4.8 Start, Process Batch, Pause, Resume, Retry & Cancel

1. **Start** (`DRAFT` / `READY` → `SENDING`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/start
   ```
   Returns `409 DAILY_QUOTA_EXHAUSTED` if today's `Asia/Kolkata` quota is already 0.

2. **Process Batch** (called sequentially while `hasMore === true`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/process
   { "batchSize": 10 }
   ```
   **Response `200`:**
   ```json
   {
     "success": true,
     "message": "Daily email quota reached. Resume this campaign on the next day.",
     "data": {
       "campaign": { "...": "..." },
       "status": "PAUSED_DAILY_LIMIT",
       "pauseReason": "Daily email quota reached. Resume this campaign on the next day.",
       "stoppedReason": "DAILY_QUOTA",
       "elapsedMs": 8420,
       "processedInBatch": 10,
       "acceptedInBatch": 10,
       "failedInBatch": 0,
       "retriedInBatch": 0,
       "unknownInBatch": 0,
       "dailyLimit": 500,
       "acceptedToday": 500,
       "campaignAcceptedToday": 499,
       "testAcceptedToday": 1,
       "usedToday": 500,
       "remainingToday": 0,
       "totalAccepted": 500,
       "totalPending": 500,
       "totalFailed": 0,
       "totalUnknown": 0,
       "totalSkipped": 0,
       "hasMore": false,
       "rateLimited": false,
       "nextResetAt": "2026-11-20T18:30:00.000Z"
     }
   }
   ```
   - Always check `data.status` and `data.pauseReason`: when an SMTP auth or TLS error occurs, `/process` returns HTTP `200` with `status: "PAUSED"` and `pauseReason` explaining the exact cause.
   - Always label accepted counts as **"Accepted by SMTP"** (never **"Delivered"**).
   - If `rateLimited === true`: wait `retryAfterMs` milliseconds (e.g. `setTimeout`), then call `/process` again.
   - If `409 CAMPAIGN_PROCESSING_ACTIVE` is returned (another tab/worker holds the lock): back off 3–5 seconds and poll `GET /campaigns/:campaignId`.

3. **Pause** (`SENDING` / `READY` → `PAUSED`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/pause
   ```

4. **Resume** (`PAUSED` / `PAUSED_DAILY_LIMIT` / `FAILED` → `SENDING`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/resume
   ```
   - If today's `Asia/Kolkata` quota is still exhausted, returns `409 DAILY_QUOTA_EXHAUSTED` with `error.details.nextResetAt`.
   - Once `200` succeeds, call `/process` in a loop again—it resumes strictly from remaining `PENDING` recipients.

5. **Retry Failed** (`FAILED` → `PENDING`, resets `attempts = 0`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/retry
   ```
   If campaign was `COMPLETED` or `FAILED`, moves it back to `READY` so the admin can Start/Process again.

6. **Cancel** (marks remaining `PENDING` / `PROCESSING` as `SKIPPED`):
   ```http
   POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/cancel
   ```

---

## 5. Frontend Implementation Checklist

### A. Mail Composer Screen
1. On mount (or event switch), fetch `GET /mail/readiness` and `GET /mail/variables`.
2. If `readiness.canSend === false`, disable campaign creation/sending and show `readiness.blockingMessage` (e.g. direct admin to add an `EMAIL` field or import emails).
3. Render clickable variable chips from `variables` (`{{user_name}}`, `{{order_id}}`, `{{scan_id}}`, `{{company}}`, `{{code_image}}`, custom fields) that insert the token at cursor position in the HTML editor.
4. Provide **Code Format** selector (`QR` / `BARCODE`, defaulting to event `codeFormat`), **Audience** selector (`All`, `Selected`, `Filtered`), **Preview** modal (`POST /mail/preview` using `codePreviewDataUri` & `html`), and **Send Test Email** (`POST /mail/test`).
5. On **Create Campaign** (`POST /mail/campaigns`), catch `422 RECIPIENT_CONFIRMATION_REQUIRED`, display `error.details` (`totalSelected`, `validCount`, `missingEmailCount`, `invalidEmailCount`, `duplicateEmailCount`), and re-submit with `confirmExcludeInvalid: true` after explicit confirmation.

### B. Campaign Monitor & Background Polling
Once `POST /campaigns/:campaignId/start` (or `POST /campaigns/:campaignId/resume`) succeeds, the backend enqueues a transactional outbox event and triggers **Inngest** (`mail/campaign.start.v1` / `mail/campaign.resume.v1` → `mail/campaign.batch.v1`). **The admin can close the browser completely** — processing continues in the background on Vercel + Inngest.

When the dashboard is open, simply poll `GET /campaigns/:campaignId/progress` (e.g., every 3–5 seconds while `status === 'SENDING'`):

```ts
async function pollCampaignProgress(eventId: string, campaignId: string) {
  const res = await api.get(`/admin/events/${eventId}/mail/campaigns/${campaignId}/progress`);
  const data = res.data;
  updateMonitorUI(data); // counts, quota, rateLimitUsedInWindow, timestamps
  return data.status === 'SENDING'; // keep polling while SENDING
}
```
(`POST /campaigns/:campaignId/process` remains available as an optional synchronous batch trigger/fallback, and `POST /outbox/dispatch` / `POST /campaigns/:campaignId/reconcile` provide manual ops recovery.)
- **Action Button Matrix:**
  - `DRAFT` / `READY`: **Start**, **Cancel**
  - `SENDING`: **Pause**, **Cancel** (plus automatic `/process` runner or manual **Process Next Batch** button)
  - `PAUSED`: **Resume**, **Cancel** (+ **Retry Failed** if `totalFailed > 0`)
  - `PAUSED_DAILY_LIMIT`: **Resume** (with confirmation dialog showing `quota.remainingToday` and `quota.nextResetAt` in IST; disabled or warning if `quota.remainingToday === 0`), **Cancel**
  - `COMPLETED` / `FAILED`: **Retry Failed** (only if `totalFailed > 0`)
- **Recipient Table:**
  Paginated table backed by `GET /campaigns/:campaignId/recipients` with status filter (`ALL`, `PENDING`, `SENT`, `FAILED`, `SKIPPED`, `UNKNOWN`), search input (`q`), attempt count, `lastAttemptAt`, `sentAt`, and `lastError`.
