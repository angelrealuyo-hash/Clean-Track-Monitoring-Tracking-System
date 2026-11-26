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
- **Not done yet:** the server still reads and writes SQLite. Switching it to PostgreSQL is a separate step (below)
  that needs your decision and your Supabase credentials.

## Security rules

- Row level security is **on** for every CleanTrack table with **no policies**: the Supabase `anon` /
  `authenticated` keys used in browsers can read or change nothing.
- Only the server may use the database, with the **service-role key or database password kept in the server's
  environment** (`.env`, never committed). Never put them in frontend code or in `VITE_*` variables.
- Export files contain your records (accounts include password hashes). Keep them private and delete them after
  loading; `*.cleantrack-export.sql` is git-ignored.

## Copying the data (when you decide to)

1. Create the Supabase project (region: Singapore is closest to Taguig).
2. Apply the schema: Supabase dashboard → SQL Editor → paste and run
   `supabase/migrations/20261126000000_cleantrack_schema.sql` (or `supabase db push` with the Supabase CLI).
3. Stop the CleanTrack server (`npm run dev` / `npm start`) so no changes happen during the copy.
4. Back up the SQLite file (copy `server/data/cleantrack.db*` to a safe place).
5. Export (the SQLite file is opened read-only):

   ```bash
   node scripts/export-sqlite-to-postgres.mjs server/data/cleantrack.db my-data.cleantrack-export.sql
   ```

6. Load it with your connection string (Supabase → Project Settings → Database). Everything runs in one
   transaction; it refuses a database that already has CleanTrack data and rolls back unless every table's row
   count matches the source:

   ```bash
   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f my-data.cleantrack-export.sql
   ```

7. Delete the export file. The SQLite database is unchanged and stays the live database until the server is
   switched.

## Switching the server to PostgreSQL (separate step)

The server's data layer is synchronous SQLite (`server/db.js`, `server/repository.js`, `server/service.js`). Using
Supabase as the live database means:

- an async PostgreSQL client (`pg`) configured from a server-only `DATABASE_URL`;
- `loadState` / `saveState` and the per-action save in `service.perform` becoming async, each save in one
  transaction (as today);
- the migration runner applying `supabase/migrations` instead of `server/migrations`;
- keeping SQLite for the automated tests (isolated temporary databases) or running them against a throwaway
  PostgreSQL container, as in the rehearsal.

Plan it as its own phase with a full test run, a copy as above, and a rollback path (the SQLite file stays as it was).
