# Attendee registration: frontend integration guide

This document is the API contract for a frontend that manages event-specific attendee configuration, fields, Order IDs, Scan IDs, attendees, and imports.

> **Use the event-scoped endpoints for new attendee screens.** The legacy `/admin/attendees` endpoints and global/static export are retained for compatibility and marked deprecated. The barcode/QR setting does not generate code images. See [Current backend limitations](#current-backend-limitations).
>
> This describes the current repository code, not necessarily the deployed service. The event-scoped migration has not been run against the target database as part of preparing this guide; confirm migration/deployment status before integration.

All paths below are under `/api/v1`. For example, `GET /admin/events/{eventId}/attendees` means `GET https://<host>/api/v1/admin/events/{eventId}/attendees`.

## 1. Authentication, permissions, and response format

Sign in an owner or admin user:

```http
POST /api/v1/auth/admin/login
Content-Type: application/json

{ "email": "admin@example.com", "password": "..." }
```

Use the returned token on all admin requests:

```http
Authorization: Bearer <token>
Content-Type: application/json
```

`GET /api/v1/auth/admin/me` returns the current admin profile and its effective permission strings. The owner has `permissions: ["*"]`. For other admins, gate UI controls using strings such as `attendees:manage_fields`; backend checks remain authoritative, so handle `403 FORBIDDEN` even when the UI hides a control.

Successful JSON responses use:

```json
{ "success": true, "message": "Attendee fields retrieved", "data": {} }
```

Error responses use:

```json
{
  "success": false,
  "message": "The attendee schema changed. Upload the file again.",
  "error": { "code": "IMPORT_SCHEMA_STALE" }
}
```

Validation errors are `422 VALIDATION_ERROR` and include an `error.details` list of `{ "path", "message" }`. Common statuses are `401` for missing/invalid/expired token, `403` for missing permission, `404` for missing resource, `409` for conflicts, and `422` for invalid input. Domain-specific codes are listed with the relevant workflow below.

### Attendee permission strings

| Permission | Frontend capability |
|---|---|
| `attendees:view` | Read configuration, fields, attendees (including archived records when requested), and activity. |
| `attendees:create` | Manually create an attendee. |
| `attendees:update` | Edit an attendee. |
| `attendees:restore` | Restore an archived attendee. This is separate from edit permission. |
| `attendees:delete` | Archive an attendee (the route is `DELETE`, but it does not physically delete). |
| `attendees:configure` | Change Order ID and barcode/QR preference and fixed Excel aliases. |
| `attendees:manage_fields` | Add, edit, reorder, archive, and restore fields. |
| `attendees:generate_ids` | Generate/reserve IDs and void a reserved ID. |
| `attendees:import` | Preview/confirm imports and read import history (`GET /admin/events/{eventId}/attendees/import/history`). |
| `attendees:export` | Download the event-scoped dynamic attendee export. |
| `attendees:mail` | Create, preview, test, pause, resume, and send bulk email campaigns (see [bulk-mail.md](./bulk-mail.md)). |

Event selection and counter assignment use `events:*` and `counters:*` permissions. See [role and permission management](./roles-permissions.md) for role APIs and permission assignment.

## 2. Choose the event first

Use:

| Method and path | Permission | Purpose |
|---|---|---|
| `GET /admin/events` | `events:view` | List events; each has an `id` and `status`. |
| `GET /admin/events/active` | `events:view` | Read the active event; `data: null` means none is active. |
| `POST /admin/events` | `events:create` | Create an inactive event. |
| `GET /admin/events/:id` | `events:view` | Read an event. |
| `PUT /admin/events/:id` | `events:update` | Update event name/date/timezone. |
| `PATCH /admin/events/:id/status` | `events:manage` | Activate or deactivate an event. |

The attendee endpoints below use the selected event UUID as `:eventId`. Keep that value explicit in the frontend state and route every configuration and attendee request through it. Do not rely on the legacy routes' implicit choice of active/newest event.

Only one event may be active at once. The date is informational and does not automatically activate/deactivate an event.

## 3. Read and update event attendee configuration

### Read

```http
GET /api/v1/admin/events/{eventId}/attendee-config
```

Permission: `attendees:view`.

Example `data`:

```json
{
  "id": "event-uuid",
  "orderIdConfig": {
    "preset": "random_alphanumeric",
    "method": "random",
    "length": 8,
    "uppercase": true,
    "lowercase": false,
    "numbers": true,
    "specialCharacters": false,
    "specialCharacterSet": "-_",
    "prefix": "",
    "separator": ""
  },
  "codeFormat": "BARCODE",
  "attendeeSchemaVersion": 1,
  "orderIdExcelAliases": ["Order ID", "OrderID", "Registration ID", "Ticket ID"],
  "nameExcelAliases": ["Name", "Applicant Name", "Name of the Applicant", "Full Name"]
}
```

The `data` object is returned inside the normal success envelope.

### Update

```http
PUT /api/v1/admin/events/{eventId}/attendee-config
```

Permission: `attendees:configure`. Send one or more settings:

```json
{
  "orderIdConfig": {
    "preset": "custom",
    "method": "sequential",
    "length": 10,
    "uppercase": false,
    "lowercase": false,
    "numbers": true,
    "specialCharacters": false,
    "specialCharacterSet": "-_",
    "prefix": "EVT",
    "separator": "-"
  },
  "codeFormat": "QR",
  "orderIdExcelAliases": ["Order ID", "Registration Code"],
  "nameExcelAliases": ["Full name", "Applicant"]
}
```

Order ID settings:

- `preset`: `numeric`, `alphanumeric`, `prefix_sequential`, `random_alphanumeric`, or `custom`;
- `method`: `random` or `sequential`;
- `length`: integer 1–100, including prefix/separator in the final formatted ID;
- `uppercase`, `lowercase`, `numbers`, `specialCharacters`: booleans; at least one group must be selected;
- `specialCharacterSet`: at most 8 characters, but the current validator allows only `-` and `_` when special characters are enabled;
- `prefix`: up to 50 characters; `separator`: up to 3 characters.

The outer request may update only one setting, but when sending `orderIdConfig`, send the complete object: omitted nested properties are filled with defaults and the new object replaces the prior generator configuration.
This format is used automatically when attendee creation or import omits `orderId`; the batch-generation endpoint below is only needed when admins want to reserve IDs ahead of time.

`codeFormat` is `BARCODE` or `QR`. This preference is also included on event objects returned by `/admin/events*` and on `event.codeFormat` in `/counters/me` and `/auth/counter/me`; it does not generate code images on the server.

Excel alias arrays contain up to 30 non-empty strings, each up to 120 characters. Updating fixed Order ID/Name aliases changes `attendeeSchemaVersion`; changing only Order ID generation or `codeFormat` does not.

## 4. Configure dynamic attendee fields

### List fields

```http
GET /api/v1/admin/events/{eventId}/attendee-fields
GET /api/v1/admin/events/{eventId}/attendee-fields?includeArchived=true
```

Permission: `attendees:view`. By default only active fields are returned. The result is ordered by `displayOrder`, then `fieldKey`. Use `includeArchived=true` for a configuration/history view, not for new forms.

Field response properties include `id`, `eventId`, `fieldKey`, `fieldName`, `dataType`, `isRequired`, `excelAliases`, `options`, `defaultValue`, `displayOrder`, `isActive`, `createdAt`, and `updatedAt`.

### Create field

```http
POST /api/v1/admin/events/{eventId}/attendee-fields
```

Permission: `attendees:manage_fields`.

```json
{
  "fieldKey": "meal_preference",
  "fieldName": "Meal preference",
  "dataType": "SELECT",
  "isRequired": true,
  "excelAliases": ["Meal", "Food preference"],
  "options": ["VEG", "NON_VEG"],
  "defaultValue": "VEG",
  "displayOrder": 1
}
```

Required create properties are `fieldKey`, `fieldName`, and `dataType`; other properties have defaults (`isRequired: false`, `excelAliases: []`, `displayOrder: 0`). `options` is required for `SELECT`/`MULTI_SELECT`, must contain unique values, and is forbidden for other data types. Options allow up to 100 values, each up to 120 characters.

Field keys must match `^[a-z][a-z0-9_]{0,79}$`. They are immutable and unique per event, including archived fields. A duplicate key returns `409 DUPLICATE_FIELD_KEY`. A successful create returns `201`.

Supported `dataType` and value shape:

| Type | JSON value example | Notes |
|---|---|---|
| `STRING` | `"Vegetarian"` | String value. |
| `NUMBER` | `3` | Finite JSON number; do not send a numeric string. |
| `EMAIL` | `"person@example.com"` | Valid email string. |
| `DATE` | `"1994-06-15"` | Real calendar date in `YYYY-MM-DD`. |
| `BOOLEAN` | `true` | JSON boolean. |
| `SELECT` | `"VEG"` | One configured option. |
| `MULTI_SELECT` | `["VEG", "GLUTEN_FREE"]` | Array of configured options. |

### Update, reorder, archive

| Method and path | Permission | Body |
|---|---|---|
| `PATCH /api/v1/admin/events/{eventId}/attendee-fields/{fieldId}` | `attendees:manage_fields` | Any non-empty subset of editable field properties except `fieldKey`. |
| `PUT /api/v1/admin/events/{eventId}/attendee-fields/order` | `attendees:manage_fields` | `{ "fieldKeys": ["meal_preference", "company"] }` |
| `POST /api/v1/admin/events/{eventId}/attendee-fields/{fieldId}/archive` | `attendees:manage_fields` | No body. |
| `POST /api/v1/admin/events/{eventId}/attendee-fields/{fieldId}/restore` | `attendees:manage_fields` | No body. |

Reorder must contain every active key exactly once. Field edits are checked against existing attendee values; incompatible changes fail with `409 FIELD_CHANGE_INCOMPATIBLE`. Archiving hides a field from new forms/import defaults and preserves its field definition and stored values. Restore reactivates the same immutable field key; it does not rewrite saved custom values. The stored definition is validated, and restoration fails with `409 INVALID_FIELD_DEFINITION` or `409 FIELD_CHANGE_INCOMPATIBLE` if existing attendee data would violate it. A successful state change increments `attendeeSchemaVersion`; restoring an already-active field is idempotent.

Any actual field definition, validation, mapping, order, archive, or restore change increments `attendeeSchemaVersion`. The frontend should refresh the config/field list after a successful mutation. A schema version is returned by the config endpoint and is used by import confirmation.

## 5. Generate and manage Order IDs

### Generate a batch

```http
POST /api/v1/admin/events/{eventId}/order-ids/generate
```

Permission: `attendees:generate_ids`.

```json
{ "count": 25 }
```

`count` is an integer from 1 to 500. The response is `201` and returns:

```json
{
  "eventId": "event-uuid",
  "orderIds": ["EVT-00000001", "EVT-00000002"],
  "state": "RESERVED"
}
```

This is an optional advanced workflow for pre-allocating IDs ahead of time, such as for offline distribution. Show the returned IDs to the admin for copying/download; they are already persistently reserved and can be claimed by attendee creation/import. Normal attendee creation and import do not need this endpoint. Do not assume unused reservations expire. Random ID generation can return `409 ORDER_ID_SPACE_TOO_SMALL` or `ORDER_ID_COLLISION`; sequential generation can return `ORDER_ID_SPACE_EXHAUSTED`.

### Void a reserved ID

```http
POST /api/v1/admin/events/{eventId}/order-ids/{orderId}/void
```

Permission: `attendees:generate_ids`; no request body. Only a `RESERVED` ID can be voided. `ASSIGNED` and already-`VOID` IDs cannot be recycled. Relevant errors: `404 NOT_FOUND`, `409 ORDER_ID_NOT_RESERVED`.

## 6. Manage attendees

All paths in this section are event-scoped and require the matching attendee permission.

### List

```http
GET /api/v1/admin/events/{eventId}/attendees?page=1&pageSize=25&q=alex&sortBy=name&sortOrder=asc
GET /api/v1/admin/events/{eventId}/attendees?fieldFilters=%7B%22meal_preference%22%3A%22VEG%22%2C%22age%22%3A21%7D&sortField=age&sortOrder=desc
GET /api/v1/admin/events/{eventId}/attendees?includeArchived=true
```

Permission: `attendees:view`. Optional query parameters:

- `page` (1-based, default 1), `pageSize` (1–100, default 25);
- `q` searches Order ID, Scan ID, Name, and contact number;
- `orderId`, `scanId`, `name`, `contactNo`, `registrationType` are individual text filters;
- `includeArchived`: `true` includes archived attendees; defaults to `false` (only the literal `true` or `false` is accepted);
- `sortBy`: `orderId`, `name`, `company`, `registrationType`, `createdAt` (default `createdAt`);
- `sortOrder`: `asc` or `desc` (default `desc`).

List `data` contains `items` and `pagination` (`page`, `pageSize`, `total`, `totalPages`). Archived attendees are excluded by default. With `includeArchived=true`, they are included in the same event-scoped results with their non-null `archivedAt` timestamp, so an authorized administrator can identify a record and use the restore endpoint. Listing still requires `attendees:view`; restoring still independently requires `attendees:restore`.

The event-scoped list also accepts `fieldFilters`, a URL-encoded JSON object with 1–10 active field keys and typed values (maximum decoded query-string value length 2,048 characters), and `sortField`, one active field key. Field filters are combined with fixed filters using AND. String/email/select/date/boolean/number values use exact typed matching; a `MULTI_SELECT` filter matches attendees containing the selected option. `sortField` uses the field's data type for ordering; for a multi-select field it sorts by the first saved option. Use either `sortBy` or `sortField`, not both. Dynamic filtering is limited to configured active keys; clients cannot submit SQL or arbitrary JSONB expressions.

Filter/query errors are returned with HTTP `422`:

| Error code | Cause / response |
|---|---|
| `VALIDATION_ERROR` | Query shape fails schema validation, including a non-boolean `includeArchived`, a `fieldFilters` string longer than 2,048 characters, an invalid `sortField` key shape, or using `sortBy` and `sortField` together. See `error.details` for the parameter path and message. |
| `INVALID_ATTENDEE_FILTERS` | `fieldFilters` is malformed JSON, not an object, empty, or contains more than 10 keys. |
| `UNKNOWN_ATTENDEE_FIELD` | A filter or sort references a field that is not active and configured for this event. |
| `INVALID_ATTENDEE_FILTER_VALUE` | A filter value is null or does not match the active field's data type/options. |

### Create

```http
POST /api/v1/admin/events/{eventId}/attendees
```

Permission: `attendees:create`.

```json
{
  "name": "Alex Doe",
  "customValues": {
    "meal_preference": "VEG",
    "email": "alex@example.com"
  }
}
```

`name` is required (trimmed, non-empty; max 255 characters). `orderId` is optional (max 100 characters): omit it to have the backend generate and assign an ID using this event's configured format. A supplied ID is still accepted for external ticket IDs or a previously reserved ID. `customValues` is an object keyed by active field keys. The backend validates required fields, types, options, defaults, and unknown/archived keys. ID assignment and attendee creation happen in the same transaction. The response includes the assigned `orderId` and a backend-generated immutable `scanId`; clients must not send or modify `scanId`.

Every `scanId` is a globally unique, case-sensitive 10-character code using `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`. Keep it separate from `orderId`: Order ID format and uniqueness remain event-scoped. Encode this same `scanId` value in both QR codes and barcodes.

Errors include `409 DUPLICATE_ORDER_ID`, `409 VOID_ORDER_ID`, and `422 INVALID_ATTENDEE_FIELDS` (details include validation messages).

### Read and update

```http
GET /api/v1/admin/events/{eventId}/attendees/{attendeeId}
PUT /api/v1/admin/events/{eventId}/attendees/{attendeeId}
```

Read requires `attendees:view`; update requires `attendees:update`. The detail includes attendee fields plus `entryStats` and up to 20 recent entries.
List and detail attendee objects include the immutable `scanId` alongside `orderId`. Update schemas do not accept Scan ID changes.

Update accepts a non-empty subset:

```json
{
  "name": "Alexandra Doe",
  "customValues": {
    "meal_preference": "NON_VEG"
  }
}
```

`orderId` may also be updated, but it must claim a valid unused or reserved ID. The claim and attendee update share one transaction: if validation or the update fails, the new claim rolls back. After a successful change, the previous ID remains `ASSIGNED` in the registry and is not automatically recycled. For partial `customValues` updates, omitted existing keys are preserved. Submit `null` for optional values that should be cleared.

### Archive, restore, and activity

```http
DELETE /api/v1/admin/events/{eventId}/attendees/{attendeeId}
POST /api/v1/admin/events/{eventId}/attendees/{attendeeId}/restore
GET /api/v1/admin/events/{eventId}/attendees/{attendeeId}/activity?page=1&pageSize=25
```

Archive requires `attendees:delete`; restore requires the dedicated `attendees:restore` permission (not `attendees:update`); activity requires `attendees:view`. `DELETE` marks `archivedAt`; it does not delete the attendee, custom values, check-in entries, or check-in attempts. Archived records no longer appear in normal lists, details, or check-in lookup.

Restore is idempotent and does not change the Order ID registry. A successful response contains `{ "attendee": { ... }, "restored": true }`; if the attendee was already active, `restored` is `false`. The backend validates the saved values against the event's current active field rules before restoring. If they do not satisfy the current schema, it returns `422 INVALID_ATTENDEE_FIELDS` and leaves the attendee archived. Saved custom values, including values for archived fields, are preserved.

Activity returns attendee details, paginated accepted entries, and rejected attempts associated by submitted Order ID or Scan ID (up to 200 returned attempts).

## 7. Event audit history

```http
GET /api/v1/admin/events/{eventId}/audit?page=1&pageSize=25&action=attendee.restored
```

Permission: `attendees:view`. Query parameters are `page` (1-based, default 1), `pageSize` (1–100, default 25), and optional exact filters `action`, `entityType`, and `entityId` (maximum lengths 80, 80, and 100).

The response `data` contains `items` and `pagination`. Each audit item includes `id`, `eventId`, `actorId`, `actorIdentifier`, `action`, `entityType`, `entityId`, `before`, `after`, and `createdAt`. Results are newest first. Audit records are append-only: no admin API exposes update/delete operations, and the database blocks ordinary `UPDATE`/`DELETE` mutations.

Audit before/after payloads contain only operational metadata: attendee records include Order ID and archive/change state, not attendee name, email, phone, custom values, or check-in details; field records include key/name/type/required/order/activity plus counts/flags, not actual option lists, Excel aliases, or default values; configuration records include generator settings and alias counts, not attendee rows. Import/export audit entries record counts and field keys, never uploaded cell values or exported attendee data. The actor identity and action metadata remain available for accountability.

Event-scoped exports create an `attendee_export.downloaded` entry with both archive flags, row count, and exported field keys. The deprecated global export records `attendee_export.legacy_downloaded` for each event represented in the export.

## 8. Import an XLSX or CSV

Import requires `attendees:import`. Upload using `multipart/form-data` with a file field named `file`; accepted extensions are `.xlsx` and `.csv`. CSV must be UTF-8. Server file-size and row limits are deployment configuration values; the default maximum row count is 5,000.

### Preview

```http
POST /api/v1/admin/events/{eventId}/attendees/import/preview
Content-Type: multipart/form-data

file: <spreadsheet>
mapping: {"order_id":"Registration Code","name":"Applicant","meal_preference":"Meal"}
```

The optional `mapping` field is JSON text: a mapping from target keys to source header names. Fixed target keys are `order_id` and `name`; dynamic targets use their active `fieldKey`. The server also proposes mappings from each target's key/name/aliases and event-level Order ID/Name aliases. `order_id` is optional; when it is absent from the file or mapping, the backend generates an ID for each successfully imported row during confirmation. A supplied Order ID is preserved and checked for duplicates.

Header matching normalizes Unicode, case, and punctuation. If multiple columns match a target, or one column matches multiple targets, preview returns `422 AMBIGUOUS_COLUMN_MAPPING` with headers, proposed mapping, and mapping errors. Manual mapping uses header names; identical duplicate header labels cannot currently be distinguished by column index.

The response includes:

- `importId`, `fileName`, `expiresAt`;
- `totalRows`, `validCount`, `existingCount`, `invalidCount`;
- `invalidRows` with row numbers and reasons;
- `existingRows` with already-assigned or void IDs;
- `proposedMapping`, `unmappedColumns`; `order_id` is omitted from the mapping when the file does not provide it;
- up to 1,000 `validRows` and `validRowsTruncated`.

Nothing is imported during preview, and preview rows without an Order ID have `orderId: null`. Reserved IDs supplied by the file are available for import. Duplicate supplied IDs within the file, assigned IDs, and void IDs are not imported.

Name can be supplied as one `Name` column or as recognized first/last-name columns; the latter are combined. Dynamic value parsing accepts common boolean spellings (`true/yes/1`, `false/no/0`), case-insensitive select options, and delimited multi-select cells. The resulting values are still validated against the field definition.

### Confirm

```http
POST /api/v1/admin/events/{eventId}/attendees/import/confirm
Content-Type: application/json

{ "importId": "preview-uuid", "confirm": true }
```

Confirmation checks the preview belongs to this event, is not expired, and has the current `attendeeSchemaVersion`. Row-level invalid rows, duplicates, and IDs already assigned/void are reported as failed or skipped; they do not prevent other valid rows from importing. Missing IDs are generated from the event's current configuration. ID assignment and attendee insertion happen in one database transaction. If an unexpected database error occurs, the transaction rolls back the confirmation rather than leaving partial registry claims or attendee rows. The response reports `imported`, `importedRows` (`rowNumber`, `name`, `orderId`, and `scanId` for each created attendee), `skipped`, `failed`, `errors`, `skippedRows`, and `alreadyConfirmed`. A retry after successful confirmation is idempotent and returns the same assigned IDs with `alreadyConfirmed: true`.

Errors to handle:

| Code | Frontend action |
|---|---|
| `IMPORT_EXPIRED` | Upload and preview the file again. |
| `IMPORT_SCHEMA_STALE` | Reload field/config data and upload/preview again. |
| `MISSING_COLUMNS` | Show the required columns and allow correction/mapping. |
| `AMBIGUOUS_COLUMN_MAPPING` | Let the admin resolve the reported ambiguity and preview again. |
| `INVALID_IMPORT_FILE`, `INVALID_FILE_TYPE`, `TOO_MANY_ROWS`, `FILE_TOO_LARGE` | Explain the file problem; do not retry confirmation. |

### Import history

```http
GET /api/v1/admin/events/{eventId}/attendees/import/history
```

Permission: `attendees:import`. Returns this event's import history, including file name, status, row totals, imported/failed/skipped counts, actor identifier, and timestamps.

## 9. Counters and check-in handoff

Admin counter endpoints are under `/api/v1/admin/counters`:

| Method and path | Permission | Relevant details |
|---|---|---|
| `GET /admin/counters` | `counters:view` | List counters. |
| `POST /admin/counters` | `counters:create` | Create with a required, valid `eventId` for the event this counter serves. |
| `GET /admin/counters/:id` | `counters:view` | Counter details. |
| `PUT /admin/counters/:id` | `counters:update` | May change `eventId` only when there is no active session. |
| `PATCH /admin/counters/:id/status` | `counters:manage` | Enable/disable; disabling revokes active sessions. |
| `POST /admin/counters/:id/reset-password` | `counters:manage` | Reset password and revoke sessions. |
| `GET /admin/counters/:id/activity` | `counters:view` | Sessions, entries, and attempts. |

`eventId` is required on counter creation and must identify an existing event. Reassigning while a non-expired active session exists returns `409 COUNTER_SESSION_ACTIVE`. Counter login creates an event-aware session from the counter's event assignment and returns both IDs. At check-in, the backend revalidates the counter, session, and active event under database locks and requires `counter.eventId === session.eventId === activeEvent.id`; disabled counters, invalid/expired sessions, inactive events, or event mismatches are rejected before attendee lookup. The frontend should show the event/session returned by the backend rather than assuming it follows the currently selected admin event.

Normal scanning submits the attendee's `scanId` to `POST /api/v1/checkins` using the counter token:

```json
{ "scanId": "ABCDEFGH23", "idempotencyKey": "unique-retry-key" }
```

`GET /api/v1/checkins/attendees` provides the counter's attendee lookup list with `orderId`, `scanId`, and `name`. It requires the counter's assigned event to be `ACTIVE` and otherwise returns `403 EVENT_INACTIVE` without querying attendees.

For staff-assisted manual fallback, submit both the counter's event ID and the attendee Scan ID to `POST /api/v1/checkins/manual`:

```json
{ "eventId": "<counter-session-event-id>", "scanId": "ABCDEFGH23", "idempotencyKey": "unique-retry-key" }
```

Both requests use the same transactional check-in and idempotency logic. The backend resolves Scan ID globally and verifies that the attendee belongs to the authenticated counter session's event. Inactive events, disabled counters, invalid/expired sessions, archived attendees, and cross-event Scan IDs are rejected. Successful attendee data contains both `scanId` and `orderId`; the entry's `orderId` remains the attendee's Order ID.

## 10. Event-scoped dynamic export

```http
GET /api/v1/admin/events/{eventId}/attendees/export
GET /api/v1/admin/events/{eventId}/attendees/export?includeArchivedAttendees=true
GET /api/v1/admin/events/{eventId}/attendees/export?includeArchivedFields=true
GET /api/v1/admin/events/{eventId}/attendees/export?includeArchivedAttendees=true&includeArchivedFields=true
```

Permission: `attendees:export`. Each variant returns an XLSX attachment with fixed `Attendee ID`, `Order ID`, `Scan ID`, `Name`, and `Archived At` columns followed by event field columns in display order. Multi-select values are joined with `; `.

The response uses the XLSX media type `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` and `Content-Disposition: attachment`. Its filename is `<event-slug>-attendees-YYYYMMDD.xlsx`, where the event name is lowercased, runs of non-ASCII-alphanumeric characters become hyphens, leading/trailing hyphens are removed, the slug is limited to 60 characters, and an empty slug falls back to `event`. The date is the server's UTC date at response generation.

The flags are independent and both default to `false`: `includeArchivedAttendees=true` adds archived attendee rows; `includeArchivedFields=true` adds archived field columns and their retained values. Choose either or both for a historical export. The old combined `includeArchived` parameter is rejected.

## 11. Legacy attendee routes

Older routes still exist at `/api/v1/admin/attendees` for compatibility. They are not the preferred interface for a new dynamic event form. Their request shapes include static fields and they may select the active/latest event implicitly. Do not mix their payloads with the event-scoped API.

Successful legacy attendee-route responses and the old `GET /api/v1/admin/export/attendees` response include `Deprecation: true`. This is the backend's custom boolean convention, not the standardized HTTP `Deprecation` field syntax; clients should treat it only as a deprecation signal and must not parse it as a date. The old export endpoint requires `attendees:export`, downloads an XLSX as `attendees-YYYYMMDD.xlsx` using the server's UTC date, and remains global/static; it does not accept an event ID or export dynamic `customValues`, and it includes archived records without an opt-in. No removal date has been set, so existing clients are not broken, but new clients must use the event-scoped routes.
The legacy export includes `Scan ID` alongside `Order ID`; keep the two values distinct in older client integrations as well.

## 12. Suggested frontend screen flow

1. Load admin profile/permissions; select an event using the event API.
2. Load that event's attendee config and active fields.
3. Render the Name input and active dynamic fields in `displayOrder`; do not ask for an Order ID in the normal add form. Submit without `orderId`, then display the returned generated ID with a copy action. If external IDs are needed, expose that as an explicit advanced option.
4. Do not require an Order ID column in import templates. Preview files with or without that column, then confirm with the returned `importId`. After confirmation, display the response's `importedRows` mapping (`rowNumber`, `name`, `orderId`, `scanId`) so admins can share, preview, or export the generated IDs.
5. After field/config changes, reload config and fields. Invalidate any outstanding import preview if the API reports a stale schema.
6. On attendee deletion, describe the operation as archive. Offer attendee restore only when `attendees:restore` is granted. Offer field restoration to admins with `attendees:manage_fields`; restore may fail if the current schema is incompatible with stored data.
7. When creating or moving a counter, persist its event assignment and handle active-session conflicts.
8. Use the attendee's immutable `scanId` for both QR and barcode payloads; do not encode the Order ID.

## Current backend limitations

- Barcode/QR image creation and ticket printing are not implemented by this attendee API. The frontend encodes the returned Scan ID in either format.
- The deprecated legacy export endpoint is global/static; use the event-scoped export for configured fields.
- Event-scoped dynamic attendee filters support exact typed values; string substring/contains filtering on dynamic values is not provided.

## 13. Implementation and rollout status

- **Implemented in this repository:** event-scoped attendee APIs, immutable Scan IDs, Scan ID check-in, independent archive export controls, typed dynamic filters/sorting, dedicated attendee restoration permission, field restoration, required counter event assignment, audit redaction/immutability, and transactional attendee/Order ID operations.
- **Database migration pending per environment:** migration `0013_attendee_scan_ids.sql` backfills unique Scan IDs and adds database constraints; apply pending migrations before deploying the updated API.
- **Frontend pending:** this guide specifies the client changes; the frontend application is maintained outside this repository.
- **Automated verification:** typecheck and repository tests must be reported separately for each run. Integration tests use a destructive schema-reset setup; do not run them against any database that is not explicitly disposable.
- The event-scoped API is the dynamic contract; legacy attendee routes are retained and should not be used for new configurable-field screens.
