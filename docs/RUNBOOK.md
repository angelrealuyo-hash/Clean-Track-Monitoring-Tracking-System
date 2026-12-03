# CleanTrack runbook (beginner-friendly)

Step-by-step instructions for running, testing and demonstrating CleanTrack safely. No secret values are written
here: settings are named, never shown. For the Supabase move see [SUPABASE.md](SUPABASE.md); for how the system
works see [SYSTEM-OVERVIEW.md](SYSTEM-OVERVIEW.md).

## 0. The one rule to remember

> **One database, one server.** Never run two CleanTrack servers (for example `npm run dev` and `npm start`)
> against the same database at the same time, and never point a local test server at Supabase unless that exact
> run was approved. Each server runs its own background job (reminders, Pick Up Checks, simulated GPS log points,
> emails), so two servers means two writers. On Supabase/PostgreSQL a second server now **refuses to start**
> (one-server lock); on local SQLite you must still take care yourself.

How CleanTrack chooses its database:

| `DATABASE_URL` in the server's environment | Database used |
|---|---|
| **not set** (the normal case on your machine) | local SQLite file `server/data/cleantrack.db` (or `DB_PATH`) |
| set | that PostgreSQL database (e.g. Supabase) |

`.env.supabase` holds the Supabase connection settings. **Nothing reads it unless you name it**
(`node --env-file=.env.supabase ...`). `npm run dev`, `npm test` and `npm start` never load it. Never copy its
contents into `.env`, source code, documents or chat.

Check before starting anything: `echo ${DATABASE_URL:+DATABASE_URL is SET}`. It should print nothing for local work.

## 1. Start the local development environment

```bash
npm install            # once
npm run dev            # app + API on http://localhost:5173, local SQLite database
```

Open `/admin`, `/driver` or `/resident`. A brand-new local database gets the demo accounts listed in the README
("Demo accounts"). Their passwords are only in `server/demoAccounts.js` and only work on local SQLite.

**Stop it:** press `Ctrl+C` in the terminal that runs it. Wait for the prompt to come back before starting
anything else.

**Is something already running?** `ss -ltnp | grep -E ':(5173|3000)\b'` lists the ports in use. Stop the old
server first (`Ctrl+C` in its terminal).

## 2. Run the tests

| Command | What it does | Touches |
|---|---|---|
| `npm test` | unit + API tests (234 tests; the 28 PostgreSQL ones are skipped here) | temporary in-memory/temp-file SQLite only |
| `npm run test:pg` | the PostgreSQL tests on a **throwaway local PostgreSQL in Docker**, removed afterwards | only that container (local addresses only; Supabase is refused) |
| `npm run test:e2e` | full Admin/Driver/Resident workflow in a real browser (Chromium) | its own temporary SQLite database |
| `npm run test:e2e:empty` | every page with no operational data (empty database ready for manual entry); run `npm run build` first | its own temporary SQLite database |
| `npm run lint` | code checks | nothing |

Notes:

- `npm run test:pg` uses an image already on the machine (`postgres:16-alpine` by default;
  `PG_TEST_IMAGE=postgres:17-alpine npm run test:pg` matches Supabase's major version). It never downloads one.
- `npm run test:e2e` needs `npx playwright install chromium` once. It runs on a Manila **Monday, Wednesday or
  Friday** (the demo route's days). On other days add `CLEANTRACK_E2E_SHIFT_DAYS=1` (or 2) to move the test's clock
  forward by whole days, e.g. on a Tuesday: `CLEANTRACK_E2E_SHIFT_DAYS=1 npm run test:e2e`. Checks that need a
  later time of day (the 6 AM Pick Up Check) are reported as **SKIP**, never as passed.
- The tests pin their clocks to Philippine time, so they pass whatever time zone the computer uses.

## 3. Build the applications

```bash
npm run build          # Admin, Driver and Resident apps -> dist/ (one build, three apps)
```

`npm start` serves `dist/` and the API on port 3000 in **production mode** (requires `CLEANTRACK_SECRET`; a new
database also needs `CLEANTRACK_ADMIN_PASSWORD`). Do not run it against Supabase without approval (see section 0).

## 4. Check the database migration status

```bash
npm run db:status                                           # the local SQLite database
node --env-file=.env.supabase scripts/db-status.mjs         # Supabase: READ-ONLY, only when approved
```

On SQLite the server applies `server/migrations/` itself when it opens the file. **Back up first** (section 7)
when a migration was added. On PostgreSQL the server **never** changes the schema: Supabase's own migration tool
deploys `supabase/migrations/`, and the server refuses to start while a migration is pending or unknown. Every
schema change needs a migration file and a disposable-database test (`npm run test:pg`) before anyone deploys it.

## 5. Use the demo environment safely

The demo runs on a **separate SQLite demo copy** in `server/data/demo/`; the main database is only read (or not
used at all).

```bash
npm run demo:setup                                  # copy of your main database (activity cleared)
npm run demo:setup -- --six-routes                  # OR: a new six-route demo (see below)
npm run demo:setup -- --six-routes --replace        # replace an existing demo copy
npm run dev:demo                                    # run the app on the demo copy, Demo Reset on, email off
```

`--six-routes` builds Barangay Hagonoy's six-route layout from scratch: M.L.Q., Capistrano and four routes named
"Route 4 (name to confirm)" and so on, each with its own demo truck (plates `DEMO 002`...) and demo driver. Only
M.L.Q. and Capistrano get schedules: their confirmed before-5:00 AM and 8:00 PM collections, on **demo days**
(Mon/Wed/Fri, labelled "demo days"). The other four routes have no schedule and no pickup points until the barangay
confirms them. Everything is built through the normal admin rules (`server/demoSixRoutes.js`).

Demo Reset (Settings → 5. Demo Data) returns the demo copy to its starting point. It is refused on the main
database, in production, and whenever any Supabase/PostgreSQL setting is present.

## 6. Avoid connecting a local server to production by accident

- Keep `DATABASE_URL` out of your shell, `.env` and Codespaces secrets. It belongs only in `.env.supabase`.
- `demo:setup`, Demo Reset, `npm run test:pg` and the test suite all refuse when a Supabase/PostgreSQL setting is
  present or the address is not local.
- A server started against Supabase prints `(PostgreSQL database)` in its first line. If you see that and did not
  intend it, press `Ctrl+C` immediately.
- For a supervised check that must not write anything automatically, `CLEANTRACK_TICK_MS=0` turns the background
  job off (the server prints "background job OFF"). It does **not** stop people using the apps from making
  changes, so keep the port private and the browser closed during such checks.
- Codespaces forwarded ports are private by default; keep them private.

## 7. Preserve backups

- Back up the local database before migrations or experiments:
  stop the server, then copy `server/data/cleantrack.db` (and any `-wal`/`-shm` files next to it) to
  `server/data/backups/<date>-<reason>/`.
- `server/data/` is git-ignored: backups and incident evidence there never go into Git. Never delete or overwrite
  existing backup or evidence folders (for example `server/data/backups/incident-20261130-phase5/`).
- Supabase keeps its own backups. Changes to Supabase data or schema need explicit approval and a before/after
  check (see SUPABASE.md).

## 8. Before a capstone demonstration

1. `npm test`, `npm run lint` and `npm run build`. All should pass.
2. Build the demo copy (`npm run demo:setup -- --six-routes --replace`), then `npm run dev:demo`.
3. Sign in to the three apps in separate browser windows: Admin on a laptop; Driver and Resident in a phone-sized
   window.
4. Say clearly during the demo: truck positions are **simulated GPS**; routes other than M.L.Q. and Capistrano,
   collection days, pickup points, plates and people are **demo data**; emails are not sent (SMTP is not
   configured).
5. After the demo: Settings → Demo Data → Reset, or rebuild the demo copy.
