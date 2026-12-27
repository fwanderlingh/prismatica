# Performance improvements

This pass replaces repeated array scans with indexes built for the current data
snapshot. It does not cache database state across requests or change decision rules,
checkout capacity, duplicate matching, vote thresholds, or queue ordering.

Changes:

- Screening, full-text and extraction queues index decisions/responses once.
- Randomized queue ordering computes each item's hash and conflict priority once per sort. Reservations affect availability without changing the order of eligible items.
- Server response preparation passes each item's decisions and checkouts to the
  existing workflow evaluators, instead of repeatedly scanning all records.
- Conflict calculations index decisions without changing their evaluation rules.
- Dedup candidate generation indexes studies before resolving candidate pairs.
- React retains project-derived lists while their inputs remain unchanged, so typing
  and unrelated UI updates do not invalidate the dependent queue calculations.
- Screening queue badges look up the reviewer's decision by study ID.

## Isolated measurements

Synthetic data: 4,000 studies/reports, 12,000 decisions, and 8,000 extraction
responses. Times are median milliseconds from three warm runs in this environment.
They measure local calculations only, not database queries, network transfer, or
browser rendering, and should not be interpreted as overall page-load speedups.

| Calculation | Before | After |
| --- | ---: | ---: |
| Title/abstract queue | 983 ms | 6 ms |
| Full-text queue | 1,002 ms | 6 ms |
| Extraction queue | 644 ms | 3 ms |
| Review counts | 373 ms | 6 ms |
| Server response preparation | 26,347 ms | 247 ms |

Dedup candidate generation on a separate 250-study fixture fell from 512 ms to
387 ms. Its similarity calculations are unchanged.

Before/after outputs were compared exactly on 24 fixtures covering different vote
thresholds, Maybe policies, blind mode, own decisions, checkout metadata and template
versions, as well as the 4,000-record fixture. Dedup recalculation preserved candidate
ordering and existing exclusion decisions. TypeScript, API authorization, audit and
progress regression checks also passed. No live database or application server was
used for these measurements.

## PostgreSQL startup

Next.js applies pending migrations at startup. The same migration runner is
available through `npm run db:init`. The app tracks completed files in
`prismatica_schema_migrations`. Normal requests no longer run schema setup.
The `npm run check:schema` test blocks schema changes while exercising
authentication, workspace reads, imports, checkouts, and decisions.

## PostgreSQL request handling

`lib/postgresState.ts` checks out a client from a shared `pg.Pool` for each
state operation. The application passes objects directly to the query functions
in `lib/postgresQueries.mjs`. Login, session checks, workspace reads and writes
can now wait for PostgreSQL without blocking Node's request-processing thread.
The standalone command calls the same query functions. The MinIO backfill
selects only attachment metadata and conditionally updates report paths.

## Authentication and workspace loading

PostgreSQL login retrieves one account, releases the connection during
password verification and rechecks the credentials and session version.
The response sets the session cookie and includes only the signed-in profile.
The browser then requests `GET /api/app-state` and can retry that request
independently. The JSON backend still parses its single file during login.

`npm run check:workspace` holds an exclusive lock on `review_studies` and
verifies that login and a session lookup finish while the workspace read is
still waiting. It also checks connection reuse, rollback and a 21 MiB workspace
read. `npm run check:email` tests registration, confirmation, password recovery
and cookie revocation while review tables are unavailable.

## Project access and screening

PostgreSQL checks the signed-in account and project membership before loading
the requested review. A screening snapshot contains that review's rows, team,
and relevant audit history. Former contributors' IDs keep historical votes
valid without exposing their profiles. Writes lock the project row, recheck
access and the session version, and compare the review's revision before
saving changed rows. Another review's votes can proceed independently.

Report listings and PDF downloads check membership and fetch report metadata
in one database snapshot. Downloads filter by both project and report ID.
The connection returns to the pool before file transfer begins.

In an isolated production build with two synthetic 3,000-study projects,
the initial workspace was 27.3 MB of uncompressed JSON. Checkout and voting
each returned about 13.6 MB for one project. These sizes depend on abstract
length and review history. The browser uses `projectScopeId` to update the
matching review while preserving the other reviews.

`npm run check:project-access` covers cross-project IDs, blind votes,
legacy memberships, stale sessions and concurrent updates. The startup
migration `db/project_access.sql` indexes project lookups and audit events.

## Targeted PostgreSQL writes

Review edits compare the original and updated records in one project. The
transaction saves changed rows, checkout changes and new events together.
This includes changes derived from editing a template or vote threshold.
Importing more studies preserves unchanged duplicate decisions. PDF
replacement queues cleanup of the previous attachment in the same commit.

Management requests read account, project and settings metadata and check the
versions of the relevant rows under lock. An invitation can create a user
and add a team member in a single transaction. Deleting a project removes
its dependent rows. Deleting an account checks its current memberships
and preserves reviews with other owners.

`npm run check:targeted-mutations` installs triggers that reject truncation
in a temporary database and compares PostgreSQL row versions across edits.
It also tests rollback, concurrent uploads, session revocation and simultaneous
first reads of an older import with a record count but no study rows.

## Remaining architectural work

Initial workspace loading and management responses still fetch all accessible
reviews. Screening still returns all studies in the selected review. Smaller
responses and pagination could reduce transfer and browser memory use further.
Large queues also still render all their rows. Windowed rendering would require
checking selection, keyboard navigation, and accessibility carefully.
