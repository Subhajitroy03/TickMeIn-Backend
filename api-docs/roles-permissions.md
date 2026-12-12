# Role and permission management API

Admin users no longer have a fixed `moderator` role. Every database-backed admin user is assigned a configurable role, and each role is granted section/action permissions. The environment-configured owner account (`ADMIN_EMAIL`) remains full-access and is not stored as an admin user.

All paths below are under `/api/v1`. Send the admin bearer token:

```http
Authorization: Bearer <token>
Content-Type: application/json
```

Successful responses use `{ "success": true, "message": "...", "data": ... }`. Authorization failures use `403 FORBIDDEN`; unauthenticated or deleted-user tokens receive `401`.

## Permission catalog

`GET /admin/permissions` returns the permissions that can be assigned to roles:

```json
{
  "id": "permission-uuid",
  "section": "attendees",
  "action": "view",
  "label": "View attendees",
  "description": "List and view attendee records and activity"
}
```

The catalog is application-defined, not user-editable. Assign the returned permission IDs to roles.

| Section | Actions | What they authorize |
|---|---|---|
| `attendees` | `view`, `create`, `update`, `delete`, `restore`, `import`, `export`, `configure`, `manage_fields`, `generate_ids` | Attendee read/write, archive/restore and history; import/export; event attendee configuration and field management; Order ID generation |
| `counters` | `view`, `create`, `update`, `manage` | Counter read/write operations; `manage` covers enable/disable and password reset |
| `events` | `view`, `create`, `update`, `manage` | Event read/write operations; `manage` covers activation/deactivation |
| `reports` | `view`, `update` | Report/history reads and check-in-attempt status updates |
| `roles` | `view`, `manage` | Role and permission catalog reads; role creation, edits, and deletion |
| `users` | `view`, `manage` | Admin-user reads and account creation, edits, and deletion |

Each protected backend route enforces its required permission. Hiding a frontend control is only a usability measure and does not replace these checks.

## Roles

| Method and path | Permission | Description |
|---|---|---|
| `GET /admin/roles` | `roles:view` | List roles and their permissions |
| `GET /admin/roles/:id` | `roles:view` | Get a role |
| `POST /admin/roles` | `roles:manage` | Create a role |
| `PUT /admin/roles/:id` | `roles:manage` | Update a role or replace its permission set |
| `DELETE /admin/roles/:id` | `roles:manage` | Delete an unassigned, non-system role |

Create a role with a complete list of permission IDs. Omit `permissionIds` to create a role with no grants:

```http
POST /api/v1/admin/roles
```

```json
{
  "name": "Event operator",
  "description": "Can view and activate events",
  "permissionIds": ["permission-uuid-1", "permission-uuid-2"]
}
```

`PUT` accepts any non-empty combination of `name`, `description`, and `permissionIds`. When provided, `permissionIds` replaces the role's full permission set; `[]` removes every grant. Roles assigned to users cannot be deleted (`409 ROLE_IN_USE`). The migrated system role cannot be edited or deleted (`409 SYSTEM_ROLE`).

## Admin users

| Method and path | Permission | Description |
|---|---|---|
| `GET /admin/users` | `users:view` | List admin users with their assigned role and permissions |
| `POST /admin/users` | `users:manage` | Create an admin user |
| `PUT /admin/users/:id` | `users:manage` | Update email, password, or assigned role |
| `DELETE /admin/users/:id` | `users:manage` | Delete an admin user |

Create a user by assigning a role ID:

```http
POST /api/v1/admin/users
```

```json
{
  "email": "operator@example.com",
  "password": "Use-A-Strong-Password",
  "roleId": "role-uuid"
}
```

Passwords must be 8–128 characters and are never returned by the API. `PUT` accepts any non-empty combination of `email`, `password`, and `roleId`. The owner's configured email is reserved. A non-owner cannot delete their own account or change their own role.

## Admin authentication and current user

The existing login endpoint remains:

```http
POST /api/v1/auth/admin/login
{ "email": "operator@example.com", "password": "Use-A-Strong-Password" }
```

The response contains a bearer token and `admin` profile. The profile includes the assigned role and its permissions. `GET /api/v1/auth/admin/me` returns the current profile, including a flat `permissions` list such as `["events:view", "events:manage"]`. For the owner account, it returns `isRootAdmin: true` and `permissions: ["*"]`.

Admin-user permissions are resolved from PostgreSQL on each request. Role or account changes therefore take effect on the next request without waiting for a token to expire. Existing JWTs using the retired `moderator` claim are not accepted; sign in again after deployment.

## Delegation and security

- An admin user can only grant or assign permissions already present in their own effective permission set. Attempts to grant or assign a higher-privilege role return `403 FORBIDDEN`.
- The owner account bypasses this delegation limit and can manage all roles and users.
- A role-management user should generally also receive `users:manage` if they are expected to assign newly-created roles to users.
- Role deletion is blocked while any admin user is assigned that role.
- `POST`, `PUT`, and `DELETE` operations return the created/updated/deleted resource in `data`; validation failures return `422 VALIDATION_ERROR`.

## Migration and existing accounts

Apply all pending migrations in order before deploying this version. In particular, `0010_role_permission_access_control.sql` establishes roles/permissions, `0011_event_scoped_attendees.sql` adds event-scoped attendee configuration and data, and `0012_attendee_api_amendments.sql` adds the dedicated attendee-restore permission and makes event audit records append-only:

```sh
npm run db:migrate
```

The role migration renames the former `moderators` table to `admin_users`, preserves existing account credentials, and assigns those accounts a system-managed `Legacy Full Access` role. The attendee amendment migration adds `attendees:restore` and grants it to roles already holding `attendees:update` so existing restore access is not lost; authorization for attendee restore then checks only the dedicated permission. Review users and roles after deployment. Confirm `DATABASE_URL` points to the intended database and take a backup before applying migrations.

## Frontend integration changes

1. Replace moderator-management screens and `/admin/moderators` requests with `/admin/users`.
2. Add role management using `/admin/permissions` to populate section/action controls and `/admin/roles` for role CRUD.
3. When creating or editing a user, load roles and submit `roleId`; do not submit a role name or a fixed `"moderator"` value.
4. On login and page load, use the `admin` profile or `GET /auth/admin/me`. Gate navigation and buttons using `permissions` strings (for example `attendees:import` or `events:manage`); treat `["*"]` as owner access.
5. Handle `403 FORBIDDEN` responses by showing an access-denied state. Frontend permission checks do not replace backend authorization.
6. Remove any UI logic that expects the admin profile to have `role: "moderator"` or `role: "admin"`; display `admin.role.name` instead. Counter role/auth flows are unchanged.
