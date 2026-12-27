[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23264487.svg)](https://doi.org/10.5281/zenodo.23264487)

<p align="center">
  <img src="./app/icon.svg" alt="Prismatica logo" style="max-width:150px">
</p>

# PRISMATICA

An open source review platform,following the PRISMA (Preferred Reporting Items for Systematic reviews and Meta-Analyses) protocol, built with Next.js, React, and TypeScript.

Full information about the PRISMA guidelines can be found at [https://www.prisma-statement.org/](https://www.prisma-statement.org/).

![Dashboard](images/prismatica_v1.3_dashboard.png "Dashboard")

Prismatica is designed for teams running evidence reviews, offering a clear workflow path and and auditability:

- Structured PRISMA workflow from import to export
- Multi-user collaboration with role-aware controls
- Server-side state and signed HTTP-only sessions
- Full-text PDF handling with validation and provenance
- Configurable review thresholds and conflict handling
- Audit trail and project-level traceability

## Quick Start

### 1) Install dependencies

```bash
npm install
```

### 2) Run locally (HTTP)

```bash
npm run dev -- --hostname 127.0.0.1 --port 3000
```

Open `http://127.0.0.1:3000`.

### 3) Run locally (HTTPS)

```bash
npm run dev:https -- --hostname 127.0.0.1 --port 3000
```

This uses Next.js experimental local HTTPS support.

## Features

- Dashboard with PRISMA counts, audit trail, and progress indicators
- Sign-in, optional captcha-protected registration, and server-managed sessions
- Admin controls for password reset, account deletion, registration policy, checkout windows, and PDF upload size
- Multi-project workspace with per-project navigation
- Team membership management with owner safeguards
- RIS and BibTeX import with provenance and review flow
- Dedup candidate review with side-by-side comparisons
- Title/abstract screening with append-only decisions, undo route support, and temporary checkout-based queue control
- Full-text review with PDF upload, validation, streaming, DOI linking, and temporary checkout-based queue control
- Dedicated bulk PDF upload page with paper assignment, DOI link pills, filtering, and per-file results
- Conflict handling in full-text and extraction phases
- Extraction templates (text, single-choice, multi-choice)
- Extraction submissions with temporary checkout-based queue control, consensus routes, and configurable extraction voting
- Export and report validation endpoints
- Theme preferences (light, dark, system)
- Dismissible notifications for review, account, and administration actions
- Path-based routing and refined UI components
- Accessible navigation links, a skip link, keyboard menus, visible focus, and responsive review layouts

Administrators set the notification duration for everyone under **System Settings
→ Review Settings → Notification duration**. Choose 3, 5, 8, or 12 seconds,
or **Until dismissed**, then select **Save settings**. The default is 5 seconds.
Open workspaces pick up the change the next time they load settings.
Up to three cards appear at the bottom of the screen. Hover over a card or
focus its dismiss button to pause its timer. Timers also pause in hidden tabs.
Temporary passwords stay in the copy dialog. Field validation, upload progress,
and checkout instructions stay beside the relevant controls.

Automatic PDF retrieval accepts public HTTP/HTTPS destinations only. Private,
loopback, link-local, and reserved addresses are blocked, including DNS answers
and redirect destinations. Blocked links do not prevent citation import; their
PDFs can still be uploaded manually.

### Accessibility and Mobile Layout

Page navigation uses links, including support for opening views in a new tab.
Press **Tab** to reveal **Skip to main content**, which bypasses the header and
sidebar. Keyboard focus is visible on links and controls, and page changes move
focus to the main content.

The account menu supports **Enter/Space** to open or activate an item,
**Up/Down** to open or move through items, **Home/End** to reach the first or last
item, and letters to find an item by its initial. **Escape** closes the menu and
returns focus to its button; **Tab/Shift+Tab** closes it and moves focus out.
Opening mobile navigation focuses its first link; **Escape** closes it and
returns focus to the navigation toggle.

On smaller screens, screening and duplicate queues start collapsed below the
review panels. Full-text decision controls and extraction forms appear before
their PDF viewers. The workflow diagram adapts from six columns to three, two,
or one as the screen narrows.

### Bulk PDF Upload

In **Full text**, open **PDFs Upload** beside **Reviewed** to manage PDFs for all
full-text papers, including papers already reviewed. The table has DOI link
pills for retrieval, search, pagination, and an **Only papers missing PDFs** filter.

1. Choose **Select PDFs** and select one or more files, or choose a PDF from a paper's row.
2. Assign each selected file to its paper. Choosing a paper with an existing PDF replaces its attachment.
3. Choose **Upload … PDFs** to upload the batch. Each file shows its result, and failed files can be retried without uploading successful files again.

Files upload individually in sequence, with the configured size limit applied
to each PDF. Existing PDFs can also be replaced or deleted from the table;
deletion uses a browser confirmation. PDF upload is optional for full-text decisions.

### Reviewed Reports and Extraction Progress

Screening completion counts papers that have reached the required number of
independent votes, divided by the papers eligible for screening after removals.
One vote does not count as completed when more are required. This project-wide
percentage is shared by the dashboard, project overview, and reviewer queue;
conflicts remain listed separately for resolution.

In Screening, **Postpone** moves the current citation behind the other regular
papers and before conflicts, then opens the next citation. Queue order and draft
comments stay with your reviewer, project, and paper while the page is open. Postponing records
no decision and adds no article status.

**Paper comments** show the same reviewer comments in Screening, Full text, and
Extraction. Your saved comment appears in the same style as other reviewers' comments.
Choose **Edit** (or **Add comment** for a new comment) to open the editor, then
**Save comment** to save and close it, or **Cancel** to discard your changes.
Clear the text and save to remove your comment. Other reviewers' comments are read-only.
Comments are shared with project reviewers,
including in blind mode, and saving them does not cast or change a vote. Existing
vote notes are retained as comments under their original authors.

**Full text → Reviewed** shows DOI pills beside reviewed reports and filters for
included and excluded papers. The status follows your saved full-text decision.
Choose **View** to open report details, its PDF, and shared paper comments without
reopening the report or reserving a review slot. **Return** reopens the report for
review. Reports with comments show a small accent-colored message icon beside
their titles in review queues, reviewed lists, and report details.

**Extraction → Reviewed** shows DOI pills for your submitted extractions, with
filters for reports collecting extraction votes, pending consensus, or finalized.
DOI pills also appear beside the active extraction report.

**Consensus** provides report browsing by the same workflow statuses, with DOI
pills and direct access to reports that need arbitration or finalization.


## Workflow Overview

1. Create an account, sign in, and create a review project.
2. Import records from RIS or BibTeX with batch provenance.
3. Review deduplication candidates (when present).
4. Screen title/abstract decisions (include/maybe/exclude).
5. Advance studies to full-text, upload/validate PDFs, and review outcomes.
6. Resolve conflicts and advance eligible studies to extraction.
7. Define extraction templates and collect reviewer submissions.
8. Build extraction consensus and validate/export reporting output.

Duplicate decisions survive later imports and citation edits while both citations
remain in the project. If an edit lowers the match score, the comparison shows
the updated details. Choose **Undo** to reopen a pair for review. Deleting either
citation removes the pair.

**Resolve Conflicts** opens a list for the current phase: **Screening Conflicts**
or **Full Text Conflicts**. Each review queue opens its own conflict list;
Project Overview opens the list for the project's current phase. Choose a
paper's **Resolve** action to review it, or return to the queue with the back link.
When you have voted on every remaining conflict, the shortcut is gray and labeled
**Conflicts**.

The Screening and Full text navigation warnings appear once you have no regular
papers left to review in that phase and unresolved conflicts remain. Each
reviewer's warning follows their own remaining work, including papers temporarily
reserved by other reviewers. The project overview continues to list conflicts.

## Architecture Snapshot

- Frontend: Next.js App Router + React UI
- Backend: Next route handlers under `app/api`
- State: Configurable server-side store
  - Default: JSON state file with atomic writes
  - Optional: PostgreSQL-backed state (`PRISMATICA_STORAGE_MODE=postgres`)
- Auth: Signed HTTP-only cookie sessions with server-side checks in route handlers
- Users/Settings persistence:
  - Included in the active state store (JSON or PostgreSQL)
  - Optional incremental PostgreSQL sync while workflows stay on JSON (`PRISMATICA_USERS_SYNC_POSTGRES=true`)
- Files: PDF storage adapter
  - Local filesystem by default
  - MinIO/S3-compatible object storage via AWS SDK (`PRISMATICA_OBJECT_STORAGE_PROVIDER=minio`), with optional local fallback during migration

Core modules:

- `lib/serverStore.ts`: persistence, business logic, and workflow mutations
- `lib/postgresState.ts` manages the asynchronous PostgreSQL connection pool for state operations.
- `lib/postgresQueries.mjs` contains the review queries and transactions shared by the app and the standalone `scripts/postgres-state-io.mjs` command.
- `lib/postgresManagement.mjs` handles account, settings, project and team changes.
- `lib/postgresUsersSync.ts`: incremental PostgreSQL sync for users and auth/checkout settings
- `lib/serverAuth.ts`: session and cookie handling
- `lib/serverRoute.ts`: route helpers (auth, JSON, file responses)
- `lib/pdfStorage.ts`: PDF storage abstraction (local/minio)
- `lib/objectStorage.ts`: MinIO/S3-compatible object storage client
- `lib/workflow.ts`: stage and decision-state progression logic
- `components/prisma-review-app.tsx`: main application shell and view orchestration
- `components/prisma-review-ui.tsx`: reusable UI presentation components

## System Requirements

- Node.js 20.9 or newer
- npm

Ubuntu/Debian install example:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg

curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

Verify:

```bash
node --version
npm --version
```

## Scripts

```bash
npm run dev          # Next.js development server
npm run dev:https    # Dev server with experimental HTTPS
npm run build        # Production build
npm run start        # Production server (defaults)
npm run start:prod   # Production server bound to 127.0.0.1:3000
npm run check        # TypeScript and API authentication checks
npm run db:init      # Apply pending PostgreSQL migrations using the exported server settings
npm run check:schema # Check startup migrations and request handling on a temporary database
npm run check:project-access # Check project permissions and isolated screening writes in PostgreSQL
npm run check:targeted-mutations # Check row-level writes, concurrent edits and rollback
npm run check:navigation # Navigation, keyboard, and responsive layout checks
npm run check:screening-progress # Minimum-vote screening completion checks
```

## Accounts and Access

No demo reviewer accounts are pre-created.

- Register the first reviewer from the sign-in page.
- Create projects and invite members from project settings.

Reviewers can search by name among people who share a review with them.
To add someone else, enter their email address in the invitation form. An
existing account keeps its credentials. Reviewers receive their own profile
and only the names, titles, avatars, and IDs of current teammates. Former
members' votes and extraction work remain part of the review. New account
IDs are random. Existing IDs are unchanged and may contain email-derived text.

Successful `POST /api/auth/login` and registrations that sign the user in
set the session cookie and return only `{ currentUser }`. When registration
requires email confirmation, the response contains `{ verificationRequired,
message }` and the user signs in after confirming their address.

The browser loads reviews separately with `GET /api/app-state`. If loading
fails, **Retry** repeats that request without resubmitting credentials or
losing the intended destination. Expired sessions return to sign-in.
Run `npm run check:workspace` and `npm run check:email` with PostgreSQL tools
installed to test the two requests, account visibility and error recovery.

A separate administrator account is seeded on startup by default:

- Email: `admin@prismatica.local`
- Password: `change-me-admin`

For non-local environments, set `PRISMATICA_ADMIN_PASSWORD` explicitly.

Administrators can search **Registered Users → User Accounts** by name, email,
organization, title, or account role. Search filters the full directory before
pagination. Use **Grant admin** or **Revoke admin** on another account to change
administrator access. Administrators can manage all reviews, users, and system
settings; the confirmation explains this access before applying the change.
Role changes require the affected user to sign in again. Self-revocation and
removal of the last administrator are blocked. The original seeded account can
be demoted by another administrator, and account IDs and review ownership are
preserved. New accounts are still created as reviewers.

Run `npm run check:admin-users` for isolated search and role-management checks.

## Server Storage and Sessions

For production, set a stable session secret and move data outside the repo:

Default behavior when `PRISMATICA_DATA_FILE` is not set:

- State file: `./data/prismatica-state.json` (relative to the project root)
- PDF folder: `./data/pdfs/`

Production example:

```bash
export PRISMATICA_SESSION_SECRET="replace-with-a-long-random-string"
export PRISMATICA_DATA_FILE="/var/lib/prismatica/prismatica-state.json"
npm run build
npm run start -- --hostname 0.0.0.0 --port 3000
```

Optional environment variables:

```bash
export PRISMATICA_ADMIN_EMAIL="admin@example.com"
export PRISMATICA_ADMIN_PASSWORD="replace-this-default-admin-password"
export PRISMATICA_REGISTRATION_ENABLED="false"
export PRISMATICA_CAPTCHA_SECRET="replace-with-a-long-random-string"
export PRISMATICA_SECURE_COOKIES="true"
export PRISMATICA_ALLOWED_ORIGINS="https://prismatica.example.org"
export PRISMATICA_USERS_SYNC_POSTGRES="true"
export PRISMATICA_STORAGE_MODE="postgres"
export PRISMATICA_OBJECT_STORAGE_PROVIDER="minio"
export PRISMATICA_S3_ENDPOINT="http://127.0.0.1:9000"
export PRISMATICA_S3_REGION="us-east-1"
export PRISMATICA_S3_BUCKET="prismatica-pdfs"
export PRISMATICA_S3_ACCESS_KEY="minio-access-key"
export PRISMATICA_S3_SECRET_KEY="minio-secret-key"
export PRISMATICA_S3_FORCE_PATH_STYLE="true"
```

New accounts created by project invitations use a randomly generated
8-character alphanumeric password.

### Session Secret Management

- `PRISMATICA_SESSION_SECRET` signs session cookies; keep it private and high-entropy.
- Use a long random value (at least 32 bytes of entropy).
- Store it in environment variables or a secrets manager, not in git.
- Use a different secret per environment (development, staging, production).
- Rotating the secret invalidates all active sessions and requires users to sign in again.

Generate a strong secret:

```bash
openssl rand -base64 48
```

or

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Notes:

- Use `PRISMATICA_SECURE_COOKIES=true` only when serving over HTTPS.
- `PRISMATICA_REGISTRATION_ENABLED=false` disables public registration for new data files.
- Uploaded PDFs are stored under a sibling `pdfs/` folder near `PRISMATICA_DATA_FILE` unless `PRISMATICA_OBJECT_STORAGE_PROVIDER=minio` is enabled.

## Security Features

Optional account confirmation and password recovery through Scaleway TEM can be
enabled in **Administration → System Settings → Transactional Email**. Email is
disabled by default; the existing registration/login and administrator password
reset flows continue to work without it. See [Transactional email setup](docs/Transactional_Email.md)
for server configuration, activation, and verification.

Prismatica uses server-side checks for the main web and API security boundaries:

- Sessions are signed with `PRISMATICA_SESSION_SECRET` and stored in HTTP-only cookies.
- `PRISMATICA_SECURE_COOKIES=true` marks session cookies as secure when the app is served over HTTPS.
- Project pages are guarded before the workspace shell renders; unauthenticated `/projects/*` requests redirect to sign-in, and unauthorized authenticated users receive a not-found response.
- API routes that read or mutate review data require an authenticated session and enforce project member, project owner, or admin permissions server-side.
- Login and registration attempts are rate-limited to 10 attempts per minute by submitted email and client IP. The current limiter is in-memory, so use a shared store such as Redis or PostgreSQL if you run multiple app instances.
- Registration can be disabled with `PRISMATICA_REGISTRATION_ENABLED=false`; when enabled, registration uses a signed captcha challenge.
- Unsafe API methods (`POST`, `PUT`, `PATCH`, `DELETE`) are protected by a same-origin `Origin`/`Referer` check in `proxy.ts`. Extra trusted origins can be added with comma-separated `PRISMATICA_ALLOWED_ORIGINS`.
- PDF uploads are restricted to PDF content, validated by an admin-configurable size limit (25 MB by default) and header, and served with private no-store caching and `X-Content-Type-Options: nosniff`.

PDF uploads use base64 JSON, so request bodies are approximately one-third larger
than the PDF file. `next.config.mjs` sets `experimental.proxyClientMaxBodySize` to
150 MB to accommodate the admin form's maximum 100 MB PDF setting. The saved PDF
limit (for example, 25 MB) remains enforced by the client and API. If configuring
larger files outside the admin form, increase the proxy buffer limit accordingly.
Changes to the Next.js configuration require a server restart and, in production,
a rebuild before restarting.

### PDF Object Storage: MinIO

Set `PRISMATICA_OBJECT_STORAGE_PROVIDER=minio` with the `PRISMATICA_S3_*` variables above to store new PDF uploads in MinIO or another S3-compatible service. Object keys use:

```text
reports/<project-id>/<report-id>-<sha256>-<upload-uuid>.pdf
```

Each upload has a unique key so a delayed deletion cannot remove a newer copy
of the same PDF. Existing checksum-only keys remain readable.

Deleting a PDF commits the removal of its report reference, the audit entry
and a cleanup job together. The server then removes the file and any local
migration copy. A database rollback leaves the original PDF available. If
storage is unavailable after commit, the report stays detached and the UI
shows that cleanup is pending. Replacing a PDF also queues the old version.
Neither operation clears full-text decisions.

The running Next.js server retries cleanup automatically, including after a
restart. PostgreSQL creates `pdf_deletion_queue` during schema initialization
and checks up to ten eligible jobs per minute. JSON mode stores jobs in the
state file. Jobs are scoped to the storage provider and data directory, plus
the endpoint and bucket for MinIO. Drain pending jobs before changing these
settings. Run `npm run check:pdf-deletion` with PostgreSQL tools installed to
test rollback, retries, replacement races and backfill with isolated fixtures.

During migration, MinIO mode still reads from the local PDF folder when an object is missing. Disable that fallback after backfill and verification:

```bash
export PRISMATICA_PDF_LOCAL_FALLBACK="false"
```

Backfill existing local PDFs into MinIO:

```bash
npm run backfill:pdfs:minio -- --dry-run
npm run backfill:pdfs:minio
```

The backfill verifies each PDF checksum before upload and updates report `storagePath` values to the MinIO object key. It works with either JSON state or `PRISMATICA_STORAGE_MODE=postgres`.

In PostgreSQL mode, run the backfill after the normal startup migrations.
It reads attachment metadata and releases the database connection during upload.
It saves a path only if the project, report, checksum and previous path still
match. If a PDF changes during transfer, the script reports the conflict and
keeps successful updates. Rerun it to check the remaining attachments.

### Users And Preferences: PostgreSQL Migration (Incremental)

If you are rebuilding review data from scratch, you can migrate only accounts and auth preferences first.

What this migrates:

- `authSettings.registrationEnabled`
- `authSettings.screeningCheckoutWindowMinutes`
- `authSettings.extractionCheckoutWindowMinutes`
- `users` (profile fields, password hash/salt, admin flag, theme)

What this does not migrate:

- projects, studies, reports, decisions, extraction, events, dedup candidates

Run:

```bash
export DATABASE_URL="postgresql://user:password@127.0.0.1:5432/prismatica"
export PRISMATICA_SOURCE_STATE_FILE="./data/prismatica-state.json" # optional
npm run migrate:users:postgres
```

To keep PostgreSQL users/auth settings updated while the app still uses JSON for review workflows, enable runtime sync:

```bash
export PRISMATICA_USERS_SYNC_POSTGRES="true"
```

When enabled (and `DATABASE_URL` is set), these mutations sync to PostgreSQL automatically:

- registration
- profile updates (including password changes)
- admin auth-settings updates
- invited user creation
- admin users management

Note: when `PRISMATICA_STORAGE_MODE=postgres` is enabled, full review state is persisted in PostgreSQL relational tables; `PRISMATICA_USERS_SYNC_POSTGRES` is only needed for the legacy JSON-primary transition mode.

Screening and full-text decisions update changed records in a transaction, including
workflow summaries, reviewer reservations, and audit events. Concurrent changes trigger
a fresh calculation before retrying. Run
`npm run check:decisions` to verify persistence and concurrency behavior.

The startup migrations for user and site settings are

- `db/users_preferences.sql`
- `db/review_notification_duration.sql`

### PostgreSQL As Primary Review State Store

To make PostgreSQL the primary store for review workflow state (projects, studies, reports, decisions, extraction, events), set:

```bash
export PRISMATICA_STORAGE_MODE="postgres"
export DATABASE_URL="postgresql://user:password@127.0.0.1:5432/prismatica"
```

#### Schema initialization

Next.js applies pending PostgreSQL migrations at startup, before serving
requests or resuming PDF cleanup. Deploy the `db/` directory with the app.
The production build runs without a database. For a separate deployment step
or before running standalone storage scripts, export the same settings shown
above and run `npm run db:init` from the application directory.

The first rollout to an existing database applies the compatibility SQL once.
It can briefly require exclusive table locks, so schedule it during a quiet
period. Use a database role that can create tables and alter existing ones.
If you migrate with a separate role, grant the app its usual data permissions
and read access to `prismatica_schema_migrations`.

Concurrent starts serialize migrations with a PostgreSQL advisory lock. The
schema and its migration records commit together. A failure rolls back the
transaction and stops startup. Subsequent starts skip recorded SQL files.
Add future changes as new files in `db/` and register them in
`lib/postgresSchema.mjs` in execution order.

JSON storage without `DATABASE_URL` skips PostgreSQL setup. With a database
URL it initializes visit counting and presence. Enabling
`PRISMATICA_USERS_SYNC_POSTGRES=true` also initializes the user and settings
tables. PostgreSQL primary mode includes the full workspace schema.

Run `npm run check:schema` with PostgreSQL tools installed to test fresh
databases, upgrades, concurrent startup, and requests with schema changes
blocked.

#### Workspace storage

PostgreSQL requests reuse a pool of up to 10 connections per Node.js process.
The pool opens connections on demand and closes idle connections after 30 seconds.
Each transaction stays on one connection until it commits or rolls back. Budget
separately for the existing profile, PDF cleanup, maintenance, presence and visit
counter pools when running multiple application processes.

The pool uses the existing `DATABASE_URL`. Deploy with `npm run build` and
`npm run start` as usual. The first start applies `db/project_access.sql`
automatically. Allow time for PostgreSQL to build the project and audit indexes.
Run `npm run check:workspace` with PostgreSQL tools installed to verify connection
reuse, simultaneous first logins, rollback and session checks during a blocked
workspace read in a disposable cluster.

Behavior:

- Prismatica persists users, auth settings, projects, imports, studies, reports, decisions, extraction state, events, and dedup candidates in PostgreSQL relational tables.
- If the relational tables are empty on first start, Prismatica can bootstrap from `PRISMATICA_DATA_FILE` (or default `./data/prismatica-state.json`) when available.
- Legacy `app_state_store` is read only as a compatibility fallback during transition; new writes target relational tables.
- After cutover, keep JSON only as backup/export fallback.
- `PATCH /api/me` saves appearance, account details, and passwords directly
  on the signed-in user's `app_users` row. It returns only `{ currentUser }`
  with public profile fields. A preference change needs no review data or
  password hashes. The JSON backend keeps its existing file storage and
  optional user sync. Run `npm run check:profile` with PostgreSQL tools
  installed to test isolated writes and concurrent edits in a temporary
  cluster. Run `npm run check:palette` to check the profile form and cookies.
- PostgreSQL login looks up the submitted account and rechecks it after
  password verification. The cookie uses the session version authenticated
  by that check. Registration, verification and password recovery update
  individual accounts. A one-time import from an existing JSON file or
  legacy database snapshot can still load the full state.
- The workspace contains accessible reviews (all reviews for administrators)
  and excludes other users' password hashes and account tokens. Keep application
  logs and backups private and omit sensitive details from support requests.
- PostgreSQL application saves use targeted transactions. A first-time import
  into an empty database can insert a full snapshot. The standalone maintenance
  command's explicit `write` operation still replaces existing state.

### Project access and screening

The browser loads all accessible reviews on the initial `GET /api/app-state`.
PostgreSQL then checks project access for review pages, report listings,
PDF downloads and screening requests. PDF downloads look up the report by both
project ID and report ID and confirm that the study belongs to that review
before opening the file in local storage or MinIO.

PostgreSQL checkouts, screening decisions, corrections, paper comments,
project settings, imports, duplicate decisions, extraction edits, PDF uploads
and validation return a single review with `projectScopeId`. Clients must keep
the other reviews in their workspace. Account and team management, project
creation and deletion, and site settings still return the accessible workspace.
The JSON backend continues to save its single file and return full responses.

Run `npm run check:targeted-mutations` to check that unrelated rows retain
their versions, stale changes are rejected, and an error rolls back dependent
writes. The test uses disposable PostgreSQL data and a simulated object store.

The maintenance CLI's `read-screening-state` operation now requires both
`userId` and `projectId`. Run `npm run check:project-access` with PostgreSQL
tools installed to exercise permissions, concurrent edits and revocation
in a temporary database.


## Network Access Patterns

### Local subnet development

```bash
npm run dev -- --hostname 0.0.0.0 --port 3000
```

Then open `http://<server-lan-ip>:3000`.

If the LAN IP changes, add it in `next.config.mjs` under `allowedDevOrigins` and restart the dev server.

### Public HTTP access (not recommended for production)

```bash
npm run build
npm run start -- --hostname 0.0.0.0 --port 3000
```

Then open `http://<server-hostname-or-ip>:3000`.

## Server Migration

The [migration guide](migration/README.md) covers destination preparation,
backing up the website and data, restoring on a new server, and the final address
switch. Server migration scripts and the sanitized configuration template live
in [`migration/`](migration/). Keep the actual configuration private and ignored
by Git.

## Recommended Production TLS: Caddy Reverse Proxy

Prismatica is intended to run behind Caddy with Next.js bound to localhost (`127.0.0.1:3000`).

Deployment assets:

- `deploy/caddy/Caddyfile`: IP mode with `tls internal`
- `deploy/caddy/Caddyfile.letsencrypt`: domain mode with public certificates
- `deploy/caddy/prismatica.service`: systemd service for the Next.js app

### Mode A: IP-only HTTPS (Caddy Internal CA)

Use this when no domain is available.

1. Edit `deploy/caddy/Caddyfile` and replace `203.0.113.10` with your server IP.
2. Activate config:

```bash
sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

3. Install and start app service:

```bash
sudo cp deploy/caddy/prismatica.service /etc/systemd/system/prismatica.service
sudo systemctl daemon-reload
sudo systemctl enable --now prismatica
```

4. Trust Caddy local root certificate on each client:

```bash
# On server
sudo cp /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt /tmp/caddy-local-root.crt
```

Debian/Ubuntu client trust:

```bash
sudo cp caddy-local-root.crt /usr/local/share/ca-certificates/caddy-local-root.crt
sudo update-ca-certificates
```

Fedora/RHEL client trust:

```bash
sudo cp caddy-local-root.crt /etc/pki/ca-trust/source/anchors/caddy-local-root.crt
sudo update-ca-trust
```

### Mode B: Domain HTTPS (Let's Encrypt)

Use this for browser-trusted public certificates.

1. Point DNS A/AAAA records to your server.
2. Edit `deploy/caddy/Caddyfile.letsencrypt` and set your domain.
3. Activate config:

```bash
sudo cp deploy/caddy/Caddyfile.letsencrypt /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy will automatically request and renew certificates.

### Switching TLS modes

```bash
# IP-only mode (internal CA)
sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile

# Domain mode (Let's Encrypt)
sudo cp deploy/caddy/Caddyfile.letsencrypt /etc/caddy/Caddyfile

sudo systemctl reload caddy
```

## Production Hardening Checklist

- Set a strong `PRISMATICA_SESSION_SECRET`
- Set a strong `PRISMATICA_ADMIN_PASSWORD`
- Enable `PRISMATICA_SECURE_COOKIES=true` when using HTTPS
- Set `PRISMATICA_ALLOWED_ORIGINS` if the public browser origin differs from the app server origin behind a proxy
- Keep Next.js behind localhost and reverse proxy through Caddy
- Restrict filesystem permissions on data and PDF storage
- Open only required firewall ports (`443`; optionally `80` for ACME HTTP challenge)
- Keep Caddy internal CA materials restricted to trusted admins (if using internal CA mode)

### Maintenance mode

Administrators can open **Maintenance Mode** (`/admin/maintenance`), choose an
expected end date and time in `dd/mm/yyyy HH:mm` format (24-hour time, in the
administrator's timezone), and select **Start maintenance**. The calendar starts
on Monday. Visitors and signed-in
regular users are then sent to `/maintenance`, which displays the estimated return
time in their own timezone. Existing tabs check for changes every 30 seconds;
non-admin API requests receive HTTP 503 with `Retry-After` and cannot change data.

Administrators retain access to the site and can sign in through the link on the
maintenance page. Use **Update end date** to change the estimate or **Stop maintenance**
to reopen immediately. Reaching the displayed date does not automatically reopen
the site. Open maintenance pages return to the dashboard after maintenance stops.

While Next.js itself is stopped, the migration folder provides a
[standalone static maintenance page](migration/README.md#optional-static-maintenance-page)
that can use the same HTTP port. The PC hosting it must remain online.

Maintenance settings persist across restarts: PostgreSQL mode uses the
`website_maintenance` table; JSON mode uses a companion file at
`${PRISMATICA_DATA_FILE}.maintenance.json` (by default,
`data/prismatica-state.json.maintenance.json`). All app instances must share the
configured storage. Check the access restrictions and both persistence backends
with `npm run check:maintenance`; PostgreSQL checks use a temporary, isolated cluster.

### Storage information

Administrators can open **Storage Info** (`/admin/storage`) to see total PDF file
sizes, disk capacity, used/available disk space, and usage per review. Refresh
collects a new snapshot without downloading PDFs. The admin-only endpoint is
`GET /api/admin/storage`.

The **Infrastructure** sidebar item (`/admin/infrastructure`) shows the active JSON/PostgreSQL
database, database host/name or state-file path, local/MinIO PDF storage, bucket,
endpoint, region, local fallback, and temporary backup directory. Credentials
are omitted. These values describe the current server environment and are read-only.

Below the storage usage on **Storage Info**, use **Create database backup**, then
**Download backup** when it is ready. Creation
runs in a separate process; leaving the page does not cancel it. Administrators
can return to the page to retrieve the latest job. PostgreSQL backups use the
custom `pg_dump` format and are checked with `pg_restore` before download; JSON
mode copies and validates the state file. The server needs `pg_dump` and
`pg_restore` compatible with its PostgreSQL server version. Backups contain
private user records, including password hashes, and cover all reviews. PDFs,
environment secrets, application code, and PostgreSQL cluster roles are separate.

See the [PDF storage backup guide](README_PDF_BACKUP.md) for MinIO client commands
to copy the PDF bucket, create an archive, and download it.

Files are private to the application user in a per-installation directory under
the system temporary directory, outside the web root. Creation, status, configuration,
and streamed downloads require a current administrator session. One backup runs
at a time; repeated requests share that job. Downloads expire after 24 hours,
and expired files are removed on the next backup request. Temporary files may
also be removed by server maintenance, so download and retain your copy promptly.
To restore a PostgreSQL archive into a new empty database, use
`pg_restore --no-owner --no-acl --dbname=NEW_DATABASE_URL BACKUP.dump`.

Run `npm run check:backups` for isolated backup, authorization, download, expiry,
and infrastructure configuration checks.

The inventory counts files in the local `pdfs/` tree and, with MinIO enabled,
current objects under `reports/` in the configured bucket. The MinIO credentials
need `s3:ListBucket` permission for this prefix. Local migration copies count
separately because both copies occupy storage. Unmatched folders, including
deleted reviews, appear as **Deleted or unassigned reviews**. Empty reviews are
listed with zero usage. Sizes exclude filesystem overhead, replication, and
noncurrent S3 object versions; they can differ from physical disk allocation.

Disk figures describe the filesystem containing the local PDF folder (or its
nearest existing parent before the first upload). With MinIO, this is explicitly
labelled **Application disk capacity**: the S3 API does not expose remote disk
capacity. Unavailable measurements are shown as unavailable, rather than zero.

Run `npm run check:storage` for isolated filesystem and mocked MinIO checks.

### Audit history retention

Administrators can set **System Settings → Review Settings → Audit history limit**.
The default is **100 events per-review**, configurable from 1 to 10,000.
The newest events are retained; lowering the limit removes older events, and raising
it cannot recover events already removed. This applies to file and PostgreSQL storage.
Existing settings without a history limit use 100; PostgreSQL adds the preference
column automatically when its schema is initialized.

The audit records user actions. Automatic report creation and screening stage
transitions do not create extra entries; older entries for those internal steps
are hidden from the audit display while their stored records are preserved.
Workflow progression uses decisions and study/report state, independently of audit history.

Dedup exclusions, keeping both entries, reopening pairs, and bulk inclusion appear
in the project audit. Previously missing events cannot be recreated by this fix.

Run `npm run check:audit` for isolated regression checks using temporary data and
a simulated PostgreSQL client; it does not start a server or contact a database.

Global review preferences are stored in `review_settings` and exposed through
`/api/admin/review-settings` using the `reviewSettings` application-state field.

### Workflow reconciliation checks

Run `npm run check:workflow` for isolated workflow fixtures and operation-count
checks. Reconciliation settles study/report transitions, synchronizes extraction
consensus, then calculates each project's summary once. Extraction submission
and reopening recalculate only the affected report; summaries do not synchronize
consensus or rebuild extraction drafts. Unchanged reconciliation preserves IDs,
timestamps, and audit history.

Read-time repair remains enabled during this batching phase. Removing it requires
explicit workflow maintenance and cleanup on account deletion, import changes,
and other remaining write paths, plus a separate migration and repair path.

Run `npm run check:exports` for screening balance and export guidance checks.
The screening balance includes every report moved to full text, including those
awaiting retrieval. Reports sought in the PRISMA diagram still count retrieval
attempts. The Exports page lists unfinished screening and pending retrieval by
title, with links to available queue items. Consistency warnings are advisory;
CSV availability is explained separately from the checks.

Run `npm run check:checkouts` for checkout renewal, cancellation, and release
checks across all review stages, plus single-request project settings saves.

Screening, full-text, and extraction queues keep a stable order for each reviewer.
Acquiring, renewing, or releasing a reservation does not move an eligible article
in the queue or report picker. Reservations still control availability; completed
decisions, conflicts, and screening postponement continue to affect the queue.

Run `npm run check:conflicts` for conflict queue ordering, reservations, and blind
vote privacy. After voting, a conflicted paper moves behind the reviewer's other
work. Other reviewers can resolve it first; it remains available at the end if
unresolved. Blind mode hides peer votes and vote audit entries for all roles,
including owners and administrators. Stored audit history remains complete;
legacy vote events without actor IDs are hidden while blind mode is enabled.
Aggregate outcomes and PRISMA totals remain available without individual votes.

## License

Prismatica is distributed under the [MIT License](./LICENSE).
