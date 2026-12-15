# Inngest Background Email Processing — Changes, Frontend Guide & Environment Setup

This document summarizes all backend changes implemented to integrate **Inngest** durable background processing into the Tickmein bulk email campaign system, the **frontend changes required** in the admin dashboard, and the **environment variables & deployment configuration** needed for local development and Vercel + Inngest Cloud production.

---

## 1. Architecture & Backend Changes Implemented

### 1.1 High-Level Processing Flow

Previously, the admin dashboard had to keep the browser open and call `POST /campaigns/:campaignId/process` in a loop. Now:

```text
Admin Dashboard
  ──▶ Express API on Vercel (POST /start or /resume)
        ──▶ Neon PostgreSQL (single atomic transaction):
              • Updates email_campaigns (status = SENDING, dispatch_generation + 1)
              • Inserts outbox_events row (status = PENDING, deterministic idempotency_key)
        ──▶ Best-effort immediate dispatch to Inngest (marks outbox PUBLISHED on ack)
  ◀── Returns 200 immediately (admin can close browser!)

Inngest Cloud / Dev Server
  ──▶ POST /api/inngest (signature-verified via INNGEST_SIGNING_KEY)
        ├── mail-campaign-start       (mail/campaign.start.v1)
        ├── mail-campaign-resume      (mail/campaign.resume.v1)
        ├── mail-campaign-process-batch (mail/campaign.batch.v1, bounded batches)
        ├── mail-outbox-dispatch      (mail/outbox.dispatch.v1 + cron */1 * * * *)
        └── mail-campaign-reconcile   (mail/campaign.reconcile.v1 + cron */2 * * * *)
```

PostgreSQL remains the **authoritative source of truth** for campaign state, recipient state, global daily quota (`500/day` in `Asia/Kolkata`), rolling 60-second rate limit (`60/minute`), processing attempts, and outbox delivery state.

---

### 1.2 Database Schema & Migration Changes

**Migration:** `src/db/migrations/0016_inngest_outbox_and_attempts.sql` (registered in `src/db/migrations/meta/_journal.json`)  
**Schema:** `src/db/schema/mail.ts`

1. **`email_campaigns` additions:**
   - `dispatch_generation` (`integer`, default `1`): Incremented on start, pause, resume, cancel, and active retry so stale queued batch events self-terminate cleanly.
   - `inngest_run_id` (`varchar(128)`): Latest Inngest workflow run ID for observability.
   - `cancelled_at` (`timestamptz`), `failed_at` (`timestamptz`).
2. **`email_campaign_recipients` additions:**
   - `smtp_submitted_at` (`timestamptz`): Written to PostgreSQL **immediately before** calling `nodemailer` `transport.sendMail(...)`. Used as a duplicate-send fence so Inngest retries or lease recovery never re-send an uncertain SMTP attempt.
   - `processing_step_id` (`varchar(128)`).
   - `resolved_at` (`timestamptz`), `resolved_by` (`varchar(255)`), `resolution_note` (`text`): Audit metadata for admin resolution of `UNKNOWN` recipients.
3. **New table `email_send_attempts`:**
   - Immutable attempt log recording `campaign_id`, `recipient_id`, `event_id`, `attempt_number`, `worker_id`, `inngest_run_id`, `quota_reservation_id`, `outcome` (`ACCEPTED`, `TEMPORARY_FAILURE`, `PERMANENT_FAILURE`, `AUTHENTICATION_ERROR`, `RATE_LIMITED`, `AMBIGUOUS_UNKNOWN`, `DUPLICATE_PREVENTED`, `SKIPPED`), `failure_type`, `retryable`, `smtp_response_code`, `provider_message_id`, `error_message`, `duration_ms`, `started_at`, `finished_at`.
4. **New table `outbox_events`:**
   - Transactional outbox storing `aggregate_type`, `aggregate_id`, `event_name`, `event_version`, unique `idempotency_key`, `payload`, `status` (`PENDING`, `PROCESSING`, `PUBLISHED`, `FAILED`), `attempts`, `max_attempts`, `next_attempt_at`, `locked_at`, `locked_by`, `published_at`, `inngest_event_ids`, `last_error`.

> **Important:** Run `npm run db:migrate` against your Neon database before deploying or starting the server.

---

### 1.3 Inngest SDK Integration & Durable Functions

- **`src/inngest/client.ts`**: Official `Inngest` client (`id: 'tickmein-backend'`), configured via environment variables plus a test override hook (`setInngestSenderOverride`).
- **`src/inngest/events.ts`**: Versioned typed events (`mail/campaign.start.v1`, `mail/campaign.batch.v1`, `mail/campaign.resume.v1`, `mail/campaign.cancel.v1`, `mail/outbox.dispatch.v1`, `mail/campaign.reconcile.v1`).
- **`src/inngest/outbox.service.ts`**: `enqueueOutboxEvent` (transactional insert with `ON CONFLICT DO NOTHING` on `idempotency_key`), `dispatchOutboxEvents` (`FOR UPDATE SKIP LOCKED` claiming, marks `PUBLISHED` only after `inngest.send` succeeds, exponential backoff on failure), `tryDispatchOutboxNow`.
- **`src/inngest/functions/`**:
  - `campaign-start.ts` (`mail-campaign-start`): Validates `SENDING` state, generation, and daily quota; emits first `mail/campaign.batch.v1` event.
  - `campaign-resume.ts` (`mail-campaign-resume`): Recovers expired leases safely, checks remaining `PENDING` rows and daily quota, emits `mail/campaign.batch.v1`.
  - `campaign-process-batch.ts` (`mail-campaign-process-batch`): Processes bounded batches (up to `min(10, MAIL_BATCH_SIZE)` per run) with `checkpointing: false`, per-campaign concurrency `1`, global sender concurrency `2`, `cancelOn` `mail/campaign.cancel.v1`, and separated durable steps per recipient (`prepare-recipient-i` → `smtp-send-i` → `persist-outcome-i`). Uses `step.sleep` / `step.sleepUntil` for rolling rate-limit or retry-backoff waits and chains `mail/campaign.batch.v1` when `hasMore === true`.
  - `outbox-dispatch.ts` (`mail-outbox-dispatch`): Event-triggered + `*/1 * * * *` cron fallback to publish pending outbox events.
  - `campaign-reconcile.ts` (`mail-campaign-reconcile`): Event-triggered + `*/2 * * * *` cron that recovers stale `PROCESSING` leases, cleans orphaned reservations, resyncs counts, and re-enqueues stalled `SENDING` campaigns (never auto-resumes `PAUSED_DAILY_LIMIT`).
- **`src/app.ts` & `src/inngest/index.ts`**: Serves `/api/inngest` via `inngest/express` `serve(...)` with a `4mb` JSON body limit and official SDK signature verification.

---

### 1.4 SMTP Failure, Duplicate-Send Safety & Campaign Controls

- **Pre-SMTP vs Post-SMTP Crash Recovery (`src/modules/mail/mail-processor.service.ts`, `mail-quota.service.ts`)**:
  - `executeRecipientSmtpStep` atomically sets `smtp_submitted_at` **only while holding the active worker lease (`locked_by` + `processing_step_id`) and while the campaign is not `CANCELLED`** before calling `transport.sendMail`.
  - A stale zombie worker whose lease was already recovered or reassigned fails the fence with `LEASE_LOST` and cannot send or release the new owner's quota slot.
  - If a worker crashes **before** `smtp_submitted_at` is set, lease recovery returns the recipient to `PENDING` (or `SKIPPED` if cancelled) and releases its `RESERVED` quota slot.
  - If a worker crashes or Inngest retries **after** `smtp_submitted_at` is set, the step **refuses to resend**: if `provider_message_id` was recorded, it transitions to `SENT`; otherwise it transitions to `UNKNOWN` while preserving the daily quota reservation.
  - `reserveDailyQuotaSlot` also respects `smtp_submitted_at` when reconciling expired `RESERVED` quota slots, and `finalizeDailyQuotaSlotInTx` reconciles `UNKNOWN -> ACCEPTED` if an in-flight worker completes `SENT` after lease expiry.
- **Pause & Cancel In-Flight Safety**:
  - `pauseCampaign` prevents new claims and leaves active unexpired `PROCESSING` rows untouched so in-flight SMTP operations finish and persist normally.
  - `cancelCampaign` marks `PENDING` and expired pre-SMTP `PROCESSING` rows `SKIPPED` (releasing their quota inside the same transaction), leaves active in-flight `PROCESSING` rows to settle cleanly (aborting pre-fence workers to `SKIPPED` and persisting post-fence outcomes), and `syncCampaignCounts` never overwrites terminal `CANCELLED` status.
- **Transactional Outbox Recovery**:
  - Expired `PROCESSING` outbox locks (`locked_at <= now - 60s`) are automatically reclaimed (incrementing `attempts` so poison payloads still honor `max_attempts`), and `POST /outbox/dispatch` accepts `{ includeFailed: true }` for controlled admin recovery of `FAILED` outbox rows.
- **Deterministic Recipient Claiming**: `claimNextRecipient` orders by `(created_at, order_id_snapshot, id)` with `FOR UPDATE SKIP LOCKED`.
- **Eligible Retry Filtering (`retryFailedRecipients`)**: By default retries only eligible `FAILED` recipients (`failure_type != 'PERMANENT'`), with optional `{ includePermanent, recipientIds, autoStart }`.
- **UNKNOWN Resolution (`resolveUnknownRecipient`)**: Atomically updates recipient, campaign counts, and quota reservation inside one transaction (`MARK_SENT`, `MARK_FAILED` / `MARK_SKIPPED` preserving quota by default, or `REQUEUE` requiring `confirmNotSent: true`).

---

### 1.5 New & Updated API Endpoints

All under `/api/v1/admin/events/:eventId/mail` (require `adminOnly` + `attendees:mail` permission):

| Method & Path | Purpose | Status |
|---|---|---|
| `PUT /campaigns/:campaignId` | Edit campaign (`DRAFT` or `READY`), optionally re-evaluating `audience` | **New** |
| `GET /campaigns/:campaignId/progress` | Live PostgreSQL counts (`pending`, `processing`, `acceptedBySmtp`, `failed`, `skipped`, `unknown`), `outbox`, `quota`, rolling 60s usage, timestamps | **New** |
| `GET /campaigns/:campaignId` | Campaign details + `counts`, `outbox`, and `quota` (including `rateLimitUsedInWindow` / `rateLimitRemainingInWindow`) | **Updated** |
| `GET /readiness` | Includes `rateLimitUsedInWindow` and `rateLimitRemainingInWindow` in `quota` | **Updated** |
| `GET /campaigns/:campaignId/recipients/:recipientId` | Recipient detail + `attemptHistory` (`email_send_attempts`) + `quotaReservations` | **New** |
| `POST /campaigns/:campaignId/recipients/:recipientId/resolve` | Admin resolution workflow for `UNKNOWN` recipients | **New** |
| `POST /campaigns/:campaignId/start` | Sets `SENDING`, writes `mail/campaign.start.v1` outbox event, dispatches to Inngest | **Updated** |
| `POST /campaigns/:campaignId/resume` | Validates quota > 0, sets `SENDING`, writes `mail/campaign.resume.v1` outbox event, dispatches to Inngest | **Updated** |
| `POST /campaigns/:campaignId/cancel` | Sets `CANCELLED`, marks `PENDING` as `SKIPPED`, writes `mail/campaign.cancel.v1` outbox event | **Updated** |
| `POST /campaigns/:campaignId/retry` | Retries eligible `FAILED` recipients; optional `{ includePermanent, recipientIds, autoStart }` | **Updated** |
| `POST /campaigns/:campaignId/reconcile` | Manual trigger to reconcile stale leases/locks for a campaign | **New** |
| `POST /outbox/dispatch` | Manual trigger to flush pending outbox events (accepts optional `{ includeFailed, limit }`) | **New** |
| `GET / POST / PUT /api/inngest` | Inngest SDK serving endpoint (signature-verified in cloud mode) | **New** |

---

## 2. Frontend Changes Needed

> **Note:** This repository contains only the backend API (`tickmein_backend`). Apply the following updates to your separate Admin Dashboard frontend repository.

### 2.1 Remove the Browser-Side `/process` Loop

**Before:** After `POST /campaigns/:campaignId/start` or `POST /campaigns/:campaignId/resume`, the frontend looped on `POST /campaigns/:campaignId/process` while `hasMore === true`. If the admin closed the tab, sending stopped.

**Required change:**
1. Call `POST /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/start` (or `/resume`) **once**.
2. Immediately show the Campaign Monitor UI in `SENDING` state and inform the admin they can safely navigate away or close the browser.
3. Replace the `/process` loop with **polling** `GET /api/v1/admin/events/:eventId/mail/campaigns/:campaignId/progress` every **3–5 seconds** while `status === 'SENDING'`.
4. Stop polling when `status` transitions to `COMPLETED`, `PAUSED`, `PAUSED_DAILY_LIMIT`, `FAILED`, or `CANCELLED`.
5. Keep `POST /campaigns/:campaignId/process` only as an optional manual fallback button if needed (or remove it from normal UI flow).

### 2.2 Update Campaign Monitor / Progress Display

Update the dashboard cards/stats from `GET /campaigns/:campaignId/progress` (all values come from PostgreSQL):
- **Status badge:** `DRAFT`, `READY`, `SENDING`, `PAUSED`, `PAUSED_DAILY_LIMIT`, `COMPLETED`, `FAILED`, `CANCELLED` (display `pauseReason` when present).
- **Recipient counters (`data.counts`):**
  - `totalRecipients`
  - `pending` (waiting) and `processing` (currently in-flight on a worker)
  - `acceptedBySmtp` — **label as "Accepted by SMTP"**, never "Delivered to Inbox"
  - `failed`
  - `skipped`
  - `unknown` (highlight with a warning banner when `> 0`)
- **Quota & Rolling Rate Limit (`data.quota`):**
  - Daily quota: `usedToday / dailyLimit` and `remainingToday` (plus `acceptedToday`, `testAcceptedToday`, `unknownToday`, `reservedToday`, `nextResetAt` formatted in `Asia/Kolkata`).
  - Rolling 60-second usage: `rateLimitUsedInWindow / rateLimitPerMinute` and `rateLimitRemainingInWindow`.
- **Timestamps (`data.timestamps`):** `createdAt`, `startedAt`, `pausedAt`, `lastProcessedAt`, `completedAt`, `cancelledAt`, `failedAt`.
- **Outbox health indicator (`data.outbox`):** Optionally show a subtle warning if `outbox.pending > 0` or `outbox.failed > 0` (with a "Retry Dispatch" button calling `POST /outbox/dispatch`).

### 2.3 Add Campaign Editing (`DRAFT` / `READY`)

- When `campaign.status === 'DRAFT' || campaign.status === 'READY'`, enable an **Edit Campaign** form that calls:
  `PUT /api/v1/admin/events/:eventId/mail/campaigns/:campaignId`
- Handle `422 RECIPIENT_CONFIRMATION_REQUIRED` the exact same way as campaign creation (show excluded summary and re-submit with `confirmExcludeInvalid: true`).

### 2.4 Update Retry Failed Recipients UI

- On `PAUSED`, `PAUSED_DAILY_LIMIT`, `COMPLETED`, or `FAILED` campaigns with `failed > 0`:
  - Default **Retry Eligible Failed** button sends `{ includePermanent: false, autoStart: true }` (or `autoStart: false` if you want it to move to `READY` first) to `POST /campaigns/:campaignId/retry`.
  - Optionally provide an advanced checkbox **"Include permanent 5xx bounces"** (`includePermanent: true`).

### 2.5 Add UNKNOWN Recipient Review & Resolution UI

When `counts.unknown > 0` (or user filters recipients by `status=UNKNOWN`):
1. Fetch recipient list with `GET /campaigns/:campaignId/recipients?status=UNKNOWN`.
2. Add a **"Inspect / Resolve"** drawer or modal calling `GET /campaigns/:campaignId/recipients/:recipientId` to display `attemptHistory` (`email_send_attempts`) and `lastError`.
3. Provide explicit resolution actions calling `POST /campaigns/:campaignId/recipients/:recipientId/resolve`:
   - **Confirm Sent** (admin verified email in Gmail Sent folder): `{ resolution: 'MARK_SENT', note }`
   - **Mark Failed** (admin verified bounce/failure): `{ resolution: 'MARK_FAILED', releaseQuota: false, note }`
   - **Skip**: `{ resolution: 'MARK_SKIPPED', releaseQuota: false, note }`
   - **Re-queue for Sending** (requires explicit confirmation checkbox "I verified this email was NOT sent"): `{ resolution: 'REQUEUE', confirmNotSent: true, autoStart: false, note }`

### 2.6 Security Reminder

- **Never** expose `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, or `SMTP_*` credentials to the frontend. All admin dashboard requests continue using the admin JWT (`Authorization: Bearer <token>`).

---

## 3. Environment Variables & Setup Guide

### 3.1 Required Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `DATABASE_URL` | **Yes** | — | Neon **pooled** PostgreSQL connection string (`...-pooler...sslmode=require`) |
| `ADMIN_EMAIL` | **Yes** | — | Root admin email |
| `ADMIN_PASSWORD_HASH` | **Yes** | — | Bcrypt hash from `npm run hash-password` (single-quote in `.env`) |
| `JWT_SECRET` | **Yes** | — | Random secret (>= 32 chars) |
| `FRONTEND_URL` | **Yes** | — | Comma-separated allowed CORS origins for the Admin Dashboard |
| `NODE_ENV` | **Yes** | `development` | `development`, `test`, or `production` |
| `INNGEST_EVENT_KEY` | **Yes (Prod)** | `''` | Inngest Event Key used by the SDK to publish events |
| `INNGEST_SIGNING_KEY` | **Yes (Prod)** | `''` | Inngest Signing Key used by `/api/inngest` to verify Inngest Cloud requests |
| `INNGEST_SIGNING_KEY_FALLBACK` | Optional | `''` | Secondary signing key for zero-downtime key rotation |
| `INNGEST_ENV` | Optional | `''` | Inngest branch environment name (useful for Vercel Preview deployments) |
| `INNGEST_BASE_URL` | Optional | `''` | Custom Inngest API/Dev Server URL override |
| `INNGEST_DEV` | Optional | `''` | Set `1` or `true` in local dev to force Inngest Dev Server mode |
| `SMTP_HOST` | **Yes (Mail)** | `''` | Gmail SMTP host: `smtp.gmail.com` |
| `SMTP_PORT` | **Yes (Mail)** | `587` | `587` (STARTTLS) or `465` (`SMTP_SECURE=true`) |
| `SMTP_SECURE` | Optional | `false` | `false` for port `587`, `true` for port `465` |
| `SMTP_USER` | **Yes (Mail)** | `''` | Gmail address |
| `SMTP_PASS` | **Yes (Mail)** | `''` | Gmail 16-character **App Password** (not your login password) |
| `SMTP_FROM` | **Yes (Mail)*** | `''` | Sender address (`"Tickmein <you@gmail.com>"` or `you@gmail.com`). *Alias for `SMTP_FROM_EMAIL` — either one works |
| `SMTP_FROM_EMAIL` | Optional | `''` | Explicit sender email (takes precedence over `SMTP_FROM` if both set) |
| `SMTP_FROM_NAME` | Optional | `Tickmein` | Display name used when `SMTP_FROM_EMAIL` or bare `SMTP_FROM` is set |
| `SMTP_REPLY_TO` | Optional | `''` | Reply-To address |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | Optional | `true` | Keep `true` in production; `false` only if local proxy intercepts TLS |
| `MAIL_DAILY_LIMIT` | Optional | `500` | Global daily quota per IST calendar day across all campaigns + tests |
| `MAIL_RATE_LIMIT_PER_MINUTE` | Optional | `60` | Global rolling 60-second limit across all campaigns + tests |
| `MAIL_TIMEZONE` | Optional | `Asia/Kolkata` | IANA timezone for daily quota boundaries |
| `MAIL_BATCH_SIZE` | Optional | `10` | Max recipients per batch (Inngest caps per-run batch at 10 for step safety) |
| `MAIL_MAX_RETRIES` | Optional | `3` | Automatic retries for temporary 4xx SMTP rejections |
| `MAIL_LEASE_SECONDS` | Optional | `45` | Recipient/campaign processing lease duration |
| `MAIL_STALE_CAMPAIGN_SECONDS` | Optional | `180` | Age threshold before `campaign-reconcile` re-enqueues a stalled `SENDING` campaign |

---

### 3.2 Local Development Setup (with Inngest Dev Server)

1. Ensure `.env` has `DATABASE_URL`, `ADMIN_*`, `JWT_SECRET`, `SMTP_*`, and `INNGEST_DEV=1` (leave `INNGEST_EVENT_KEY` / `INNGEST_SIGNING_KEY` empty for local dev, or use the Dev Server).
2. Apply database migrations:
   ```bash
   npm run db:migrate
   ```
3. Start the Express backend:
   ```bash
   npm run dev
   ```
   *(Check your `PORT` in `.env` — e.g. `5000` or `3000`.)*
4. In a second terminal, start the Inngest Dev Server pointing at your backend's `/api/inngest`:
   ```bash
   npx inngest-cli@latest dev -u http://localhost:5000/api/inngest
   ```
5. Open `http://localhost:8288` to inspect registered Inngest functions (`mail-campaign-start`, `mail-campaign-process-batch`, `mail-campaign-resume`, `mail-outbox-dispatch`, `mail-campaign-reconcile`), live step runs, and event payloads.

---

### 3.3 Inngest Cloud & Vercel Production Setup

1. **Apply migration on production Neon DB** before deploying:
   ```bash
   DATABASE_URL="postgres://...-pooler...?sslmode=require" npm run db:migrate
   ```
2. **Create an Inngest Cloud account & project** (https://app.inngest.com):
   - Option A (Recommended): Connect the official **Inngest Vercel Integration** to your Vercel project. It automatically sets `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` in Vercel and auto-syncs `/api/inngest` on every deployment.
   - Option B (Manual): Copy your **Event Key** (`INNGEST_EVENT_KEY`) and **Signing Key** (`INNGEST_SIGNING_KEY`) from Inngest Cloud → **Manage** → **Keys**, add them to **Vercel → Project Settings → Environment Variables** (Production & Preview), deploy, then in Inngest Cloud → **Apps → Sync New App**, enter `https://<your-vercel-domain>/api/inngest`.
3. **Verify deployment:**
   - `GET https://<your-vercel-domain>/api/v1/health` → `database: "up"`
   - `GET https://<your-vercel-domain>/api/inngest` → `function_count: 8` (5 primary functions + 3 `onFailure` handlers), `has_event_key: true`, `has_signing_key: true`, `mode: "cloud"`.

---

## 4. Verification Status & Known Limitations

- **TypeScript compilation (`npm run typecheck`):** Verified passing.
- **Inngest & Outbox test suite (`tests/mail-inngest.test.ts`):** 8/8 tests executed and passed against `TEST_DATABASE_URL` prior to adding 3 additional regression tests (pause/cancel in-flight race, zombie worker fence rejection, and expired outbox lock / `includeFailed` recovery).
- **Existing mail suite (`tests/mail.test.ts`):** 15/16 passed prior to the `step < 2` loop bound fix and final hardening edits; run `npm test` locally after applying migrations (`npm run db:migrate`) to verify all suites against your database.
- **Live Vercel + Inngest Cloud + Gmail SMTP end-to-end delivery:** Not executed from the local build environment; perform a test email (`POST /test`) and small test campaign on staging/production after syncing `/api/inngest`.
