# Moving CleanTrack's data to Supabase PostgreSQL

## Where things stand

- **Today the app stores everything in SQLite** (`server/data/cleantrack.db`, Node's built-in `node:sqlite`). Only the
  server touches the database; the three apps talk to the server's API.
- **Ready for Supabase (tested):**
  - `supabase/migrations/20261126000000_cleantrack_schema.sql`: the same 28 tables, columns and rules as SQLite
    after migrations 001-010 (one truck per route, one trip per schedule per day, one active driver and at most 3
    active crew per truck shift, valid shifts, unique emails/phones per role).
  - `scripts/export-sqlite-to-postgres.mjs`: copies every record into a SQL file for that schema.
- **Rehearsed** on a local PostgreSQL 16 container with a copy of the real data (267 rows, 28 tables): every value in
  every row identical after loading; a second load refused; the database rules enforced; a browser role (`anon`)
  sees 0 rows. The container and the export file were deleted afterwards.
- **PostgreSQL support in the server (S1, tested locally):** the server uses PostgreSQL when its environment sets
  `DATABASE_URL`, and SQLite (unchanged, the default) otherwise. One adapter (`server/db.js`) gives both the same
  async operations; `?` placeholders become `$1, $2, ...`; BIGINT values come back as exact numbers; saves rewrite
  only the tables that changed, in one transaction with a database-wide write lock; one queue runs actions,
  sign-ups, the background job and Demo Reset one at a time. Tested with `npm run test:pg` on a throwaway local
  PostgreSQL 16 (Docker), never on Supabase.
- **Schema:** `supabase/migrations/20261130000000_order_columns.sql` adds `trucks.seq` and `routes.seq` (stable
  order; SQLite migration `011_order_columns.sql` does the same).
- **Migrations: Supabase is the only authority.** The files in `supabase/migrations` (`<version>_<name>.sql`) are
  deployed only by Supabase (the GitHub integration's "Deploy to production", or the Supabase CLI), as an
  approved step. Supabase records each in `supabase_migrations.schema_migrations` (version = the digits before the
  first `_`). The server only **reads** that history at startup and **refuses to start** if the table is missing,
  a local migration is not deployed, or the history has a version with no local file. It never applies, records
  or repairs migrations; `npm run db:status` shows the same comparison (read-only). A mismatch is resolved
  deliberately, never with an automatic `supabase migration repair`.
- **Deployed to the Supabase project (2026-11-30):** `20261126000000_cleantrack_schema.sql` and
  `20261130000000_order_columns.sql`, with the Supabase CLI (`supabase db push`) after a dry run. Checked read-only
  afterwards: `npm run db:status` up to date; 28 tables matching the migration files exactly (columns, CHECK rules,
  indexes, function, trigger); RLS on all 28 with no policies; 0 rows.
- **Not deployed yet:** `20261130130000_revoke_browser_role_privileges.sql` (tested locally only). Until it is
  deployed, the browser roles still hold Supabase's default grants on the CleanTrack objects (RLS hides every row),
  and a server running this code refuses to start on the Supabase database (one migration pending).
- **Not done yet:** no CleanTrack data has been copied to Supabase and no server uses it; the app still runs on
  SQLite. Demo data and the PostgreSQL demo reset come in later phases (S3/S4).

## Security rules

- Row level security is **on** for every CleanTrack table with **no policies**: the Supabase `anon` /
  `authenticated` keys used in browsers can read or change nothing.
- The browser roles also hold **no privileges** on CleanTrack's objects
  (`supabase/migrations/20261130130000_revoke_browser_role_privileges.sql`): Supabase's default grants to `anon` /
  `authenticated` are revoked on the 28 tables, their 4 sequences and `crew_shift_limit()` (whose default `PUBLIC`
  EXECUTE is removed too), because RLS does not cover TRUNCATE, REFERENCES, TRIGGER, sequences or functions. New
  tables, sequences and functions created by the deploying role grant them nothing, and new functions are not
  executable by `PUBLIC`: a later migration that adds something the browser should use must `GRANT` it explicitly.
  `service_role`, the schema's USAGE and Supabase-managed objects (`rls_auto_enable()`, `ensure_rls`) are unchanged.
- Only the server may use the database, with the **database connection string (`DATABASE_URL`) kept in the
  server's environment** (`.env`, never committed). Never put it in frontend code or in `VITE_*` variables. The
  server needs no Supabase API key (no service-role key, no anon key).
- On PostgreSQL (and in demo mode, `CLEANTRACK_DEMO_MODE=true`) the deployment rules apply:
  `CLEANTRACK_SECRET` is required; a new database's admin password comes from `CLEANTRACK_ADMIN_PASSWORD`
  (12+ characters, never a public demo password); new passwords need 12+ characters; the server **refuses to
  start** if any account uses one of the public demo passwords in `server/demoAccounts.js`; password-free demo
  sign-in is off; Demo Reset is locked.
- Export files contain your records (accounts include password hashes). Keep them private and delete them after
  loading; `*.cleantrack-export.sql` is git-ignored.

## Copying the data (when you decide to)

1. Create the Supabase project (region: Singapore is closest to Taguig).
2. Deploy the schema through Supabase (only as an approved step): the GitHub integration (production branch,
   "Deploy to production") or the Supabase CLI. Check with `npm run db:status` (read-only) that every migration is
   deployed and no unknown version exists.
3. Stop the CleanTrack server (`npm run dev` / `npm start`) so no changes happen during the copy.
4. Make and verify a backup snapshot with the reviewed backup procedure; the import reads only that snapshot.
5. Import with `scripts/import-sqlite-to-supabase.mjs` (approved migration plan, revision 2: 61 of 83 rows; today's
   test activity, `meta.token_secret`, `meta.active_run_id`, `settings.barangayName` and `settings.officePhone` are
   not imported; the 3 accounts get new private passwords). It accepts only the approved snapshot (SHA-256 checked),
   reads a private temporary copy, refuses unless all 28 target tables are empty, imports in **one transaction**,
   and commits only after checking counts, every value, relationships, `seeded_at` present, `token_secret` absent,
   no public demo password and each new password. A failed run changes nothing; a second run is refused.

   ```bash
   # Plan only (no database contacted):
   node scripts/import-sqlite-to-supabase.mjs --source <snapshot.db>
   # Import (approved step only). The passwords are typed hidden, exist only inside the ( ) subshell,
   # and are not stored in the shell history:
   ( read -rs -p 'New admin password: ' CLEANTRACK_IMPORT_ADMIN_PASSWORD; echo
     read -rs -p 'New driver password: ' CLEANTRACK_IMPORT_DRIVER_PASSWORD; echo
     read -rs -p 'New resident password: ' CLEANTRACK_IMPORT_RESIDENT_PASSWORD; echo
     export CLEANTRACK_IMPORT_ADMIN_PASSWORD CLEANTRACK_IMPORT_DRIVER_PASSWORD CLEANTRACK_IMPORT_RESIDENT_PASSWORD
     node --env-file=.env.supabase scripts/import-sqlite-to-supabase.mjs --source <snapshot.db> --execute --expect-host <host> )
   # Check (read-only):
   node --env-file=.env.supabase scripts/import-sqlite-to-supabase.mjs --source <snapshot.db> --verify --expect-host <host>
   ```

   Each password: 12+ characters, not a public demo password, all three different. Nothing writes a file with
   your data; the tool prints only table names, account ids, counts and the target host.
6. The SQLite database is unchanged and stays the local development database.

`scripts/export-sqlite-to-postgres.mjs` (the earlier full export to a SQL file) copies **every** table, including
`meta.token_secret` and the public-demo-password hashes: do not use it for the Supabase project.

## Switching the server to PostgreSQL

Done in S1 (code and local tests); no server is connected to Supabase yet. With the schema applied, setting `DATABASE_URL`
(plus `CLEANTRACK_SECRET`) in the server environment makes `npm run dev` / `npm start` use PostgreSQL; removing it
goes back to SQLite, whose file is not changed by PostgreSQL use.

- Tests: `npm test` (SQLite, as before) and `npm run test:pg` (a throwaway local PostgreSQL in Docker, removed
  afterwards; refuses any non-local database). `PG_TEST_IMAGE=postgres:17-alpine npm run test:pg` tests the same major
  version as Supabase.
- One server instance only: live updates (`/api/events`), the action queue and the background job are inside the server
  process. On PostgreSQL this is enforced: a server that opens the database itself (`npm start`, `npm run dev`) holds a
  session advisory lock for its whole life, and a second server refuses to start ("Another CleanTrack server is already
  running on this PostgreSQL database"). The lock writes nothing and ends by itself when the server stops or its
  connection drops. Read-only tools (`db:status`, fingerprints) do not take it.

### Configuration: SQLite mode and Supabase mode

The Admin, Driver and Resident apps always call the same backend API (`/api`); only the server talks to the
database. Which database it uses depends **only** on `DATABASE_URL` in the server process's environment.

| | SQLite mode (default) | Supabase mode |
|---|---|---|
| Selected when | `DATABASE_URL` is not set | `DATABASE_URL` is set |
| Database | `server/data/cleantrack.db` (or `DB_PATH`); local SQLite migrations run on open | Supabase PostgreSQL; schema deployed only by Supabase; the server checks the migration history and refuses to start on any mismatch (it never applies migrations) |
| Used by | `npm run dev`, `npm test`, local development | the shared demo deployment, after the approved data import |
| Sign-in secret | `CLEANTRACK_SECRET`, or one stored in the local database | `CLEANTRACK_SECRET` required (32+ random characters) |
| Accounts | demo accounts with the public demo passwords (development only) | private passwords only (12+ characters, never a public demo password: the server refuses to start otherwise); no password-free demo sign-in |
| Empty database | seeded with demo data | seeded only with `CLEANTRACK_ADMIN_PASSWORD` set; **do not start a server against the empty Supabase database before the approved import** (it would seed its own data and the import would then refuse) |

Rules for Supabase mode:
- Keep `DATABASE_URL` (and `CLEANTRACK_SECRET`) in the git-ignored `.env.supabase` (readable by you only), never in
  `.env`, `VITE_*` variables, frontend code or commits. `npm run dev` and `npm start` read only `.env`, so they never
  switch to Supabase by themselves. Never `export DATABASE_URL` in a terminal.
- Use the Session pooler connection string with `sslmode=verify-full&sslrootcert=<path to the Supabase CA file>`.
  The server, `db:status` and any tool using the shared adapter **refuse a remote PostgreSQL connection string
  without `sslmode=verify-full`** (no sslmode, `disable`, `allow`, `prefer`, `require`, `no-verify` and `verify-ca`
  are all refused, before connecting; the message never shows the connection string). Only local servers
  (localhost, 127.0.0.1, ::1, Unix sockets) are exempt, for the throwaway test databases. Supabase's dashboard copies
  connection strings without `sslmode`: add it. As a second layer you can turn on "Enforce SSL on incoming
  connections" in the Supabase dashboard (Database settings, SSL Configuration).
- Start it explicitly, only after the approved import: `npm run build`, then
  `node --env-file=.env.supabase server/index.js` (Node does not override variables already set in the shell).
- Check first with `node --env-file=.env.supabase scripts/db-status.mjs` (read-only): it must say "Up to date".
- Every server runs a background job (every 15 s) that can write automatic messages, simulated GPS points and email
  log entries. For a supervised check that must not write anything automatically, add `CLEANTRACK_TICK_MS=0` (the
  server prints "background job OFF"). This does not stop app users from making changes, so keep the port private
  and no browser open during such a check. With the data as imported (no route schedules, all trucks idle, no
  SMTP), the job has nothing to write even when it runs.
- The server connects as the database owner; the browser roles (`anon`, `authenticated`) hold no privileges and
  RLS is on with no policies. No Supabase API key is used anywhere.
