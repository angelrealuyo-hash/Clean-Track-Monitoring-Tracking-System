# CleanTrack system overview

Technical summary for development handoff and the capstone defense. Commands are in [RUNBOOK.md](RUNBOOK.md); the
Supabase move is in [SUPABASE.md](SUPABASE.md); feature details are in the [README](../README.md).

## 1. What CleanTrack does

CleanTrack is a capstone prototype that helps Barangay Hagonoy (Taguig City) run garbage collection:
- the barangay office sets up routes, trucks, drivers and schedules;
- drivers run their route and record each pickup point;
- residents see their pickup days and the (simulated) truck, answer the daily Pick Up Check and report problems.

Residents put **tied garbage bags** out at pickup points; there are no bins.

## 2. What is verified, what is simulated, what is not connected

| Verified Barangay Hagonoy requirements | Simulated / demo data | Not connected to real services |
|---|---|---|
| Six garbage collection routes | Truck positions (**simulated GPS**, labelled "SIMULATED GPS — DEMO MODE") | Real vehicle GPS devices |
| Each route has its own truck and a driver | Route names other than M.L.Q. and Capistrano ("Route 4 (name to confirm)"...) | Email sending (needs SMTP; deferred) |
| Each route has its own schedule; days vary by route | Every route's collection **days** (demo: Mon/Wed/Fri, labelled) | SMS |
| M.L.Q. and Capistrano collect before 5:00 AM and at 8:00 PM | Exact before-5:00 AM start (demo 04:00-05:00 AM); whether 8:00 PM is a start time | Official barangay hotlines (demo numbers shown as demo) |
| Residents choose their own route | Pickup points ("Demo Stop 1"...), map coordinates, depot, puroks list | |
| GPS is simulated for the prototype | Truck plates, driver names and numbers, demo reports and notifications | |

Collection records, GPS history (`location_history.source = 'SIMULATED'`), reports, notifications and analytics in
a demo database are demo activity, not barangay operations.

## 3. Architecture

```
 Admin website (/admin)   Driver app (/driver)   Resident app (/resident)     one React 19 build (Vite)
            \                    |                     /
             \___________ HTTPS JSON + Server-Sent Events ________/
                                  |
                 Shared API  server/app.js  (Express 5, /api)
                   |  auth.js (scrypt, HMAC tokens)   policy.js (who may do what + validation)
                   |  service.js (one-at-a-time queue, background job)   view.js (role-filtered data)
                                  |
                 Database adapter  server/db.js
                   SQLite (node:sqlite, local)   |   PostgreSQL (Supabase, when DATABASE_URL is set)
```

- **One backend for three apps.** Every app calls the same endpoints: `POST /api/auth/login`, `GET /api/state`
  (the data this user may see), `POST /api/actions` (`{ type, payload }`), `GET /api/events` (live "data changed"
  pings). There are no app-specific copies of the data or rules.
- **Role boundaries are enforced on the server.** `server/policy.js` has an allow-list of actions per role
  (`ROLE_ACTIONS`), validates every payload, and decides ownership on the server (a driver acts only on the truck
  they are on duty for; a resident edits only their own profile; reports are filed under the signed-in resident).
  The page guards in the apps (`RequireRole`) are for navigation only.
- **Role-filtered data.** `src/store/view.js` builds each user's snapshot: residents get only their own profile,
  reports, feedback and messages; drivers get their own truck; no password hashes are ever sent.
- **One writer at a time.** `service.js` runs actions in a queue, saves only changed tables in one transaction, and
  refuses a save if another server changed the data first (HTTP 409). On PostgreSQL only one server can run per
  database: the running server holds a session advisory lock and a second one refuses to start.
- **Background job** (every 15 s; `CLEANTRACK_TICK_MS`, `0` = off): pickup reminders, Pick Up Checks,
  "truck is near" alerts (500 m from the next stop, active trips only) and simulated GPS log points (only for routes with schedules / a running simulation),
  and the email queue (only with SMTP). Cleared on shutdown; never started twice by one server.

## 4. Data and database

28 tables: `accounts`, `residents`, `drivers`, `crew_members`, `trucks`, `maintenance_records`, `truck_sessions`,
`simulation_state`, `routes`, `route_stops`, `route_schedules`, `schedules` (legacy weekly table), `schedule_exceptions`,
`collection_runs`, `collection_records`, `collection_feedback`, `driver_issues`, `reports`, `report_history`,
`notifications`, `notification_reads`, `broadcasts`, `email_log`, `location_history`, `uploads`, `settings`,
`meta`, `schema_migrations`.

| Mode | When | Schema | Notes |
|---|---|---|---|
| SQLite | `DATABASE_URL` not set (development, tests, demo copies) | `server/migrations/` applied by the server on open | file `server/data/cleantrack.db` (git-ignored) |
| PostgreSQL | `DATABASE_URL` set (Supabase) | `supabase/migrations/`, deployed only with the Supabase CLI | the server checks Supabase's migration history and refuses to start if anything is pending or unknown; it never migrates |

Integrity rules held by the database itself as well as by the policy: one truck per route (`trucks_one_route`),
one active driver per truck shift (`drivers_one_per_shift`) and at most 3 active crew per shift, one trip per
schedule per day, one open trip per truck, unique account email/phone per role.

**Supabase security:**
- Row Level Security is on for every table, with no policies.
- The browser roles (`anon`, `authenticated`) have no privileges (migration `20261130130000`, which fails closed).
- Connections must use `sslmode=verify-full` for any non-local host.
- The connection string and secret live only in the git-ignored `.env.supabase`.

## 5. Routes, trucks and schedules

- A **route** has ordered pickup points (plus depot start/end) and its own **schedules** (days, start time,
  optional end time, label, Active/Inactive). Inactive schedules are ignored. A route with no active schedule has no
  collection days (there is no barangay-wide fallback).
- A **truck** has at most one route, and a route at most one truck. Each truck has a Morning and an Afternoon
  shift roster; the **driver on duty** must be an active driver on that truck's roster.
- A **resident** chooses their route (Profile). If the chosen route has pickup points but none in the resident's
  purok, the app shows a warning; the choice is still saved (residents decide).
- **Trips** (collection runs) are tied to a truck, route, driver, date and schedule. Drivers can start one only on
  their route's collection days; a trip the office records on another day is marked **special**.
- All dates and times are Philippine time (Asia/Manila). The server and tests behave the same in any machine time
  zone.

## 6. Simulated GPS, notifications and reports

- **Simulated GPS** (`src/services/trackingSimulation.js`): a truck's position is calculated from its saved
  controls (start/pause/resume) and the clock. It moves along straight lines between the route's points and waits
  at each pickup point until the driver records it. Every screen computes the same position. Key points are logged
  to `location_history` with source `SIMULATED`.
- **Notifications** are in-app with per-person read state:
  - report status updates and office broadcasts (to all, one purok or one route);
  - automatic pickup reminders, the Pick Up Check, and "truck is near" (simulated GPS, within 500 m of the next stop);
  - emails are queued and logged honestly ("not configured" without SMTP).
- **Reports**: residents report problems (with optional photo), the office replies and updates the status, and
  every change is kept in `report_history`. Analytics count only driver/office-confirmed pickups as collected;
  resident answers are labelled resident-reported.

## 7. Security controls

| Area | Control |
|---|---|
| Passwords | scrypt with a random salt, timing-safe compare; 6+ characters locally, 12+ on PostgreSQL / demo mode; public demo passwords refused on PostgreSQL and in demo mode |
| Tokens | HMAC-SHA256 with `CLEANTRACK_SECRET` (32+ characters, required in production / PostgreSQL / demo mode); 7-day expiry; tied to the current password (changing it ends other sessions); disabled accounts refused |
| Sign-in limits | per account (5 failures / 15 min, growing waits) and per address (20 failures / 15 min); in memory |
| Sign-up limits | 20 attempts per address / 15 min (in memory) |
| Authorization | per-role action allow-list; ownership decided on the server; admin-only endpoints (`/admin/*`); images only to permitted users |
| Input | every action validated on the server (types, lengths, enums, dates, coordinates, image type and size) |
| SQL | parameterised queries only; table names in SQL are constants |
| XSS | React escaping; no raw HTML rendering |
| CSRF / CORS | Bearer tokens (not cookies), so CSRF does not apply; no CORS headers, so other sites cannot read the API |
| Headers | `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`; API also `X-Frame-Options: DENY`; `x-powered-by` off |
| Errors and logs | clients get generic messages; logs keep error codes/names only, never values, passwords, tokens or connection strings (`server/logSafe.js`) |
| Single server | on PostgreSQL a second server refuses to start (session advisory lock held by the running server); `CLEANTRACK_TICK_MS=0` turns the background job off for supervised checks |
| Demo features | password-free demo sign-in only in local development with an explicit setting; Demo Reset only on a marked SQLite demo copy, never with any PostgreSQL setting present |

## 8. Audit trail (not implemented yet: design)

CleanTrack has no audit log of administrative actions. `report_history` covers reports only. Proposed minimal,
privacy-conscious design:

```sql
-- supabase/migrations/<timestamp>_audit_log.sql  (and server/migrations/012_audit_log.sql for SQLite)
create table audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_role  text not null check (actor_role in ('admin', 'driver', 'resident', 'system')),
  actor_ref   text,              -- internal reference (ADMIN, DRV-01, RES-402); no names, emails or phones
  action      text not null,     -- the action type, e.g. 'truck/assignRoute', 'auth/password'
  target_ref  text,              -- the record changed, e.g. 'TRK-02', 'RT-03'
  outcome     text not null check (outcome in ('ok', 'refused', 'error')),
  status      smallint           -- HTTP status for refusals (403, 409, ...)
);
alter table audit_log enable row level security;   -- no policies; browser roles get no grants
create index audit_log_at on audit_log (at);
```

- Written by `service.perform` for admin actions, password changes and account changes.
- Never stores payloads, passwords, tokens, photos or secrets.
- Readable only by admins (`GET /api/admin/audit-log`).
- Kept for a fixed period, e.g. 180 days.

It is not added in this cycle on purpose. A new PostgreSQL migration in the repository makes the server refuse to
start on Supabase until that migration is deployed, and deploying needs separate approval. When approved: add both
migration files, a disposable-database test (`npm run test:pg`), then deploy with the Supabase CLI.

## 9. Known limitations and deferred work

| Item | Status |
|---|---|
| Signing in to Supabase with the admin password | Public checks passed live; the driver and resident accounts were removed with the operational data. The admin check needs the owner to type the password (local script `server/data/phase6/admin-signin.sh`) |
| Changing the Supabase admin password | **Deferred** |
| Email notifications (SMTP) | **Deferred**; emails are logged as "not configured" |
| Real vehicle GPS | **Not implemented**; GPS is simulated |
| Real Hagonoy pickup points, coordinates, the other four route names, every route's days and exact times, truck and driver details | **Must be supplied/confirmed by the barangay** before being shown as real |
| Supabase operational data | Cleared by the owner's decision on 2026-12-01 (all trucks, drivers, residents, routes, pickup points and activity removed; admin account, settings and ID counters kept): ready for manual entry |
| Audit log | Designed (section 8), not implemented |
| Content-Security-Policy and page framing protection | Add at the hosting proxy for a public deployment (map tiles need an allowance) |
| Sign-in/sign-up limits are per server process and reset on restart | Acceptable: only one server runs per database |
| Sign-out is device-side only: a copied token stays valid until it expires (7 days) or the password changes | Server-side revocation needs a token deny-list table (a migration; not added) |
| Live write workflows cannot be tested on the imported Supabase data without changing imported rows (every save updates `meta`) | Write workflows are verified on disposable PostgreSQL and the browser test |
| SSE uses the token in the URL (`/api/events?token=`) | Same-origin only; do not log full request URLs at a proxy |
| `nodemailer` 10.1.0 (advisories fixed in 10.1.4+) | Mitigated by strict address validation; upgrade when email is enabled |
| One server process per database | Enforced on PostgreSQL (one-server lock); on SQLite by convention |

## 10. Defense summary (talking points)

1. **What it is:** three apps (Admin, Driver, Resident) on one shared API and one database, built for Barangay
   Hagonoy's six-route garbage collection.
2. **How they interact:**
   - the office sets up routes, trucks, drivers and schedules;
   - drivers start trips on their route's days and record pickups;
   - residents see their route's days and the simulated truck, answer the Pick Up Check and report problems;
   - every screen updates live from the same records.
3. **Shared backend:** every change is a named action checked by the server (role, ownership, validation),
   saved in one transaction, and pushed to open screens.
4. **Supabase:**
   - the same server runs on PostgreSQL when `DATABASE_URL` is set;
   - the schema is deployed by the Supabase CLI and checked at startup;
   - the browser roles have no access (RLS on, grants revoked);
   - connections require verified SSL.
5. **Assignments:** one truck per route (also a database rule), a driver on duty from that truck's roster, and
   residents choose their own route (a purok mismatch only warns).
6. **Schedules:** per route, several per day (e.g. before 5:00 AM and 8:00 PM), Active/Inactive, all in Manila
   time.
7. **Simulated GPS:** computed from the route and the clock, labelled everywhere, logged as `SIMULATED`.
8. **Security:** hashed passwords, signed expiring tokens, sign-in/sign-up limits, server-side authorization,
   log-safe errors, no secrets in code.
9. **Limitations:**
   - GPS is simulated and email is not connected;
   - route details beyond what the barangay confirmed are demo data;
   - there is no audit log yet.
