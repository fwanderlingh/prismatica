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
The standalone command and the MinIO backfill call the same query functions.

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

## Remaining architectural work

Screening still loads a global snapshot. Many mutations also rewrite complete
state tables. These operations can contend for database locks and occupy
pool connections. Project-scoped reads and targeted writes would reduce both
the data transferred and the time spent holding locks.
Large queues also still render all their rows; windowed rendering would require
checking selection, keyboard navigation, and accessibility carefully.
