# Event management API

These endpoints let an administrator create events, edit their details, and choose which event is currently accepting check-ins. All paths are under `/api/v1`.

## Authorization and response format

Send an owner or admin-user access token with the required event permissions:

```http
Authorization: Bearer <token>
Content-Type: application/json
```

Successful responses use the standard envelope:

```json
{
  "success": true,
  "message": "Event retrieved",
  "data": {
    "id": "5b2ae502-3c51-4e51-80e1-9f4f85e69e4b",
    "eventName": "Product Launch",
    "eventDate": "2026-11-20",
    "timezone": "Asia/Kolkata",
    "status": "INACTIVE",
    "codeFormat": "BARCODE",
    "createdAt": "2026-12-01T10:00:00.000Z",
    "updatedAt": "2026-12-01T10:00:00.000Z"
  }
}
```

## Endpoints

| Method and path | Description |
|---|---|
| `GET /admin/events` | List events. The active event appears first, followed by newest events. |
| `POST /admin/events` | Create an event. New events always start `INACTIVE`. |
| `GET /admin/events/active` | Get the active event, or `data: null` if none is active. |
| `GET /admin/events/:id` | Get one event by UUID. |
| `PUT /admin/events/:id` | Update one or more event fields. |
| `PATCH /admin/events/:id/status` | Activate or deactivate an event. Activating one automatically deactivates the previous active event. |

### Create event

```http
POST /api/v1/admin/events
```

```json
{
  "eventName": "Product Launch",
  "eventDate": "2026-11-20",
  "timezone": "Asia/Kolkata"
}
```

`eventName` and `eventDate` are required. `timezone` is optional and defaults to `Asia/Kolkata`. Dates must be real calendar dates in `YYYY-MM-DD` format; timezones must be valid IANA timezone names.

Response: `201 Created`, with the created event as `data`.

### Update event

```http
PUT /api/v1/admin/events/5b2ae502-3c51-4e51-80e1-9f4f85e69e4b
```

```json
{
  "eventName": "Updated Product Launch",
  "eventDate": "2026-11-21"
}
```

Any non-empty combination of `eventName`, `eventDate`, and `timezone` may be sent. `eventDate` is descriptive metadata only: it does **not** restrict check-ins or control whether an event is active.

### Activate/deactivate event

```http
PATCH /api/v1/admin/events/5b2ae502-3c51-4e51-80e1-9f4f85e69e4b/status
```

```json
{ "status": "ACTIVE" }
```

Use `"INACTIVE"` to deactivate. At most one event may be active. Activation atomically deactivates any other event, and the database enforces the same invariant. Check-ins use the active event's ID and timezone; scans are accepted regardless of the event's `eventDate` when its status is `ACTIVE`.

An in-flight check-in that already holds the active event lock may finish before an activation/deactivation change commits. Once the status change returns, subsequent scans observe the new active event (or no active event).

## Errors

Errors use `{ "success": false, "message": "...", "error": { "code": "..." } }`.

| HTTP | Code | Meaning |
|---|---|---|
| `401` | `UNAUTHORIZED` / `INVALID_TOKEN` | Missing or invalid admin token. |
| `403` | `FORBIDDEN` | The admin user's role does not grant the required event permission. |
| `404` | `NOT_FOUND` | The requested event UUID does not exist. |
| `422` | `VALIDATION_ERROR` | Invalid UUID, invalid date/timezone, unsupported status, or empty update. |

## Frontend integration notes

- Load `GET /admin/events` for the event-management list; use each event's `id` for updates and status changes.
- Use `GET /admin/events/active` to display the currently selected event. A successful response with `data: null` means no event is active.
- After activating an event, refresh the list or active-event query; only one item will have `status: "ACTIVE"`.
- Reports accept an optional `eventId` filter to view history for one event: `/reports/summary`, `/reports/entries`, `/reports/attempts`, `/reports/consolidated`, `/reports/counters`, and `/reports/operators`.
- Events share the existing attendee and counter directories. Accepted check-ins and audit attempts are associated with the active event via `eventId`.
- The prior singleton endpoints under `/admin/event` and Day 1/Day 2 fields are removed. Clients should use the plural `/admin/events` routes and the single `eventDate` field.

## Database deployment

Apply the new migration before deploying code that uses this API:

```sh
npm run db:migrate
```

The migration carries each existing event's former Day 1 date into `event_date`, removes the Day 1/Day 2 and counter-day assignment columns, and ensures only one event remains active.
