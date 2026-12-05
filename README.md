# CleanTrack — Garbage Truck Monitoring System

Capstone project for **Barangay Hagonoy, Taguig City, Philippines**: garbage collection on six routes, each with its own
truck, driver and collection schedule (see "Barangay Hagonoy collection model" below). Three apps share one server and database:

| App | For | Open |
|---|---|---|
| Admin Website | Barangay office | `/admin` |
| Resident App | Households | `/resident` |
| Driver App | Truck driver | `/driver` |

Residents put **tied garbage bags** out at pickup points; no bins or scanning are required.

> **Demo data.** Stop names ("Demo Stop 1"…), puroks, the sample route schedule, hotline numbers, people and map
> coordinates are placeholders until verified with Barangay Hagonoy. See `src/data/`.

## Barangay Hagonoy collection model

Confirmed by the barangay:

- **Six garbage collection routes.** Each route has its **own dedicated truck** and an assigned driver.
- **Each route has its own schedule**, and collection days **vary by route**. A route can collect more than once a day:
  **M.L.Q.** and **Capistrano** both collect **before 5:00 AM** and at **8:00 PM**.
- Residents **choose their route** from the routes the barangay office sets up.
- Truck locations are **simulated** (demo GPS), not real GPS.

**Not confirmed yet (left unconfigured; nothing is invented):** the names of the other four routes; which streets or
puroks each route covers; the collection days of every route; the exact start/end of the before-5:00 AM collection and
whether 8:00 PM is a start time; truck plates and details, drivers and crews; stop order, coordinates and depots.

How the system stores it:

| Need | Data |
|---|---|
| One truck per route, a driver per truck | `trucks.route_id` (one truck per route), `trucks.driver_id` (migration 009) |
| Several schedules per route, days vary | `route_schedules`: days, start time, optional end time, label (e.g. Early Morning / Evening), Active/Inactive (migration 010) |
| Resident's route | `residents.route_id`: chosen by the resident from the office's routes; empty until chosen, never guessed |
| Trips | each run keeps truck, route, driver, date and stop records, plus the `schedule_id` it was for; several trips a day, one per schedule per day |
| Route links | `notifications.route_id`, `reports.route_id/truck_id/run_id`, `collection_feedback.route_id` |

All dates and times are Philippine time (Asia/Manila), so a collection before 5:00 AM and one at 8:00 PM fall on the
right calendar day.

**Setting it up (Admin):** in **Routes & Schedules** add each route (**Add Route**, named as the barangay names it),
its pickup points and its collection schedules (days, start time, optional end time, label; activate/deactivate). In
**Truck Management** give each route its dedicated truck (**Assign Route**) and each truck its driver on duty
(**Assign Driver**, from that truck's roster in **Collector's Management**). **Residents** lists every resident and the
route they chose; the office can assign or change it. The top bar's **Viewing** picker chooses which truck Live
Tracking, Collection Monitoring, Routes & Schedules and Collector's Management show.

**How it works:** each route's own active schedules decide its collection days and times; a route without an active
schedule has **no collection days** (there is no barangay-wide fallback schedule). Drivers start trips on their route's days (the next collection
of the day is picked for them; several trips a day, one per schedule). Residents choose their route in Profile (a route with no pickup point in their purok shows a warning; the choice is still saved); their
pickup days, calendar, truck tracking and route messages follow it (not chosen yet: the truck serving their purok).
Pickup reminders go out from 12 hours before a route's first collection (a collection before 5:00 AM is announced the
evening before) and the Pick Up Check an hour before, each only to that route's residents (in-app and email). Live
Tracking shows every truck on one map; Reports & Analytics filter by route, truck, date and collection run.

**Database:** SQLite by default; PostgreSQL (e.g. Supabase) when the server sets `DATABASE_URL` (see `docs/SUPABASE.md`).

## Run it

Requires **Node.js 22.5+** (tested with Node 24; uses the built-in `node:sqlite` database, no install needed).

```bash
npm install
npm run dev          # app + API on http://localhost:5173 (database: server/data/cleantrack.db)
```

The screens reload on their own while you edit, but the **API does not**: restart `npm run dev` after server
changes. On start the server applies any new database migration (`server/migrations`), so back up
`server/data/cleantrack.db*` first when a migration was added.

Production:

```bash
npm run build
npm start            # app + API on http://localhost:3000 (PORT to change)
```

Tests:

```bash
npm test                          # unit + API tests (temporary in-memory database)
npm run test:pg                   # the same server on a throwaway local PostgreSQL (Docker; removed afterwards)
npx playwright install chromium   # once, for the browser test
npm run test:e2e                  # full workflow in a real browser (temporary database; run on Mon/Wed/Fri)
CLEANTRACK_E2E_SHIFT_DAYS=1 npm run test:e2e   # on another day: the test's clock moves ahead by whole days
npm run test:e2e:empty            # every page with NO trucks, routes, drivers or residents (after npm run build)
npm run lint
```

Step-by-step instructions for beginners (starting, stopping, tests, demo, backups, staying off production by
accident): [docs/RUNBOOK.md](docs/RUNBOOK.md). Architecture, security controls, verified vs. demo data, deferred work
and defense talking points: [docs/SYSTEM-OVERVIEW.md](docs/SYSTEM-OVERVIEW.md).

### Demo accounts (development only)

A **new, empty development database** gets three demo accounts: Admin `admin@cleantrack.gov`, Resident
`maria.santos@email.com` / `0917 555 0192`, Driver `driver.ortiz@cleantrack.ph`. Their passwords are kept on the
server only (`server/demoAccounts.js`) and are **not** in the website's code. Change them (Settings → My Account /
Profile → Change Password) before any real use.

The **Demo Sign-In** / **Try the demo** buttons appear only in `npm run dev` **and** only when the server is started
with `CLEANTRACK_DEMO_LOGIN=true`. They never appear in a production build, and the server refuses demo sign-in when
`NODE_ENV=production`.

A **new production database** gets no demo accounts: only an Admin account from `CLEANTRACK_ADMIN_PASSWORD` (and
`CLEANTRACK_ADMIN_EMAIL`, default `admin@cleantrack.gov`). An existing database keeps its accounts and passwords.

### Security settings

- **`CLEANTRACK_SECRET`** signs sign-in tokens. **Required in production** (`npm start` stops with a message if it
  is missing, shorter than 32 characters or a placeholder; the value is never printed). Use a long random value, set
  it only in the server environment (`.env`, Codespaces secrets or the host's settings), never commit it and never
  put it in a `VITE_*` variable. In development, without it the server uses a secret stored in the database (with a
  warning). **Setting or changing it signs everyone out once** (existing tokens stop working).
- **Failed sign-ins** (kept in server memory, cleared when the server restarts): after 5 wrong passwords for one
  account within 15 minutes that account waits 1 minute, then 2, 4, 8, up to 15 minutes for each further failure;
  after 20 failures from one network address within 15 minutes that address waits 15 minutes. Waits are temporary,
  the message is the same whether or not the account exists, and a successful sign-in clears the account's count.
  Changing a password has the same limit for wrong current passwords.
- **`CLEANTRACK_TRUST_PROXY`**: set (e.g. `1`) only when `npm start` runs behind a reverse proxy, so each visitor's
  own address is limited instead of the proxy's. People sharing one address (e.g. one barangay Wi-Fi) share the
  per-address limit.
- **Sign-ups** are limited to 20 attempts per network address within 15 minutes (then a 15-minute wait), so the
  public Create Account page cannot be used for mass sign-ups.
- **Changing a password** (6-128 characters, not only spaces, different from the current one) signs that account out
  on its other devices; the device that changed it stays signed in.

## Configuration (optional)

Copy `.env.example` to `.env`. Nothing is required for development; production needs `CLEANTRACK_SECRET` (and
`CLEANTRACK_ADMIN_PASSWORD` for a new database).

| Variable | Purpose |
|---|---|
| `PORT` | Port for `npm start` (default 3000) |
| `DB_PATH` | SQLite file (default `server/data/cleantrack.db`) |
| `DATABASE_URL` | PostgreSQL instead of SQLite (server-only; schema deployed by Supabase, checked by the server; `npm run db:status` shows it) |
| `CLEANTRACK_SECRET` | Secret for sign-in tokens. Required in production, on PostgreSQL and in demo mode (32+ random characters); see Security settings |
| `CLEANTRACK_ADMIN_PASSWORD`, `CLEANTRACK_ADMIN_EMAIL` | Admin account for a new, empty production / PostgreSQL / demo-mode database (password 12+ characters, never a public demo password) |
| `CLEANTRACK_DEMO_MODE` | `true` for the deployed defense demo: PostgreSQL's rules (12+ character passwords, public demo passwords refused, no password-free sign-in) |
| `CLEANTRACK_DEMO_RESET` | `true` allows Demo Reset, on a demo copy only (`npm run dev:demo` sets it; never in production) |
| `CLEANTRACK_DEMO_LOGIN` | `true` shows demo sign-in buttons in `npm run dev` only (never in production) |
| `CLEANTRACK_TRUST_PROXY` | Trust the reverse proxy's client address (production behind a proxy only) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Email sending. **Without `SMTP_HOST` and `MAIL_FROM`, emails are logged as "not configured" and are not sent.** |
| `CLEANTRACK_TICK_MS` | How often the background job runs (automatic messages, simulated GPS log points, email queue): default 15000 ms; `0` turns it off (supervised checks only; the server says so at startup); otherwise at least 1000 |

## Demo Reset (testing again and again)

Demo Reset works on a **separate demo copy** of the database, never on the main one:

```bash
npm run demo:setup     # copy the main database into server/data/demo/ (main file only read; activity cleared)
npm run demo:setup -- --six-routes   # OR a new six-route demo copy (main database not used); --replace to rebuild
npm run dev:demo       # run the app on the demo copy, Demo Reset switched on, email off
```

**Six-route demo** (`server/demoSixRoutes.js`): M.L.Q., Capistrano and "Route 4 (name to confirm)" to "Route 6 (name
to confirm)", each with its own demo truck (`DEMO 002`...) and demo driver, built through the normal admin rules and
the same every time. Only M.L.Q. and Capistrano get schedules (their confirmed before-5:00 AM and 8:00 PM collections,
on **demo days** Mon/Wed/Fri, labelled "demo days"); the other routes get no schedule and no pickup points until the
barangay confirms them. It is refused in production, on PostgreSQL, and on any database other than a new one.

Settings → **5. Demo Data** → **Reset Demo Data** asks twice (the second time you type `RESET DEMO DATA`).
It puts the demo copy back to the demo starting point: the **route setup** (routes, pickup points, depots, schedules,
and which route each truck and resident has) and the **activity** (collection runs and records, resident reports and
pick-up check answers, driver problem reports, notifications, broadcasts, the email log and the simulated GPS
history); every truck returns to the depot. **Kept**: accounts and passwords, truck, driver, crew and resident
records, suspended dates and settings (e.g. the Hagonoy map centre). Configure the Hagonoy routes first (in the main
database or the demo copy), then save that as the starting point.
`npm run demo:setup -- --save-baseline` makes the demo copy's current data the new starting point
(`--replace` makes a fresh copy, `--keep-activity` keeps the main database's activity in it).

The server checks on every request and refuses unless **all** of these hold: not production (`NODE_ENV`),
`CLEANTRACK_DEMO_RESET=true`, no Supabase/PostgreSQL setting in the environment (`SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`, ...), the database file is marked as a demo copy and is not
`server/data/cleantrack.db`, and the demo starting point is present and valid. It also needs a signed-in admin, the
typed confirmation, one reset at a time and 10 seconds between resets. With `npm run dev` / `npm start` Settings shows
it as locked.

## How it works

- **Server** (`server/`): Express API + SQLite or PostgreSQL through one adapter (`server/db.js`). SQLite tables are
  created by `server/migrations/` when the server opens the file; PostgreSQL uses `supabase/migrations/`, deployed
  only by Supabase (the server checks Supabase's migration history and never changes the schema).
  Demo data is added only to an empty database. **Demo Reset** works only on a demo copy (see "Demo Reset" below);
  on the main database it is locked and the server refuses `POST /api/admin/reset`.
- **Time zone**: every "today", weekday and clock time (collection days, Start Route, reminders, Pick Up Check) is
  Philippine time (**Asia/Manila**, UTC+08:00), whatever time zone the server or phone uses (`src/utils/format.js`).
- **Sign-in**: passwords hashed with scrypt; signed tokens that expire after 7 days; disabled accounts are refused.
- **Permissions & validation**: `server/policy.js` checks every action on the server (who may do it, valid input,
  conflicts such as changing the driver during a route). Residents only receive their own reports and profile.
- **Shared data**: every app reads the same records; open screens update live (Server-Sent Events).
- **Collection records**: Start Route saves a collection run; each pickup point is recorded by the driver
  (or office) with time and recorder (no bag counts). "Missed" needs a reason; "not yet visited" stays separate.
- **Simulated GPS** (`src/services/trackingSimulation.js`): the truck follows the route's fixed points, waits at each
  pickup point until it is recorded, and is labelled **SIMULATED GPS — DEMO MODE** everywhere. Position is calculated
  from saved controls + clock, so all screens agree. Key positions are saved in `location_history` (source `SIMULATED`).
- **Notifications** (in-app, per-person read state): report updates, broadcasts, a daily pickup reminder, and
  "Garbage Truck is Near Your Area!" (`src/services/proximity.js`): during an active collection trip, when the
  **simulated** truck comes within the alert distance (Settings, default 500 m) of its next unrecorded pickup point,
  the route's residents living in that stop's purok are told once per trip (in-app + email; office record in the
  Notifications feed, checked every 3 s by the server).
  Matching emails go to residents who gave an email and allow email; every attempt is in **Notifications → Email Log**.

### Driver app (3 tabs: Home, My Route, Profile)

- **Home**: greeting, **Start Route**, **Today's Progress** (collected / total stops, from saved records),
  **Report a Problem** (saved for the office; shown in Admin → Collection Monitoring → Driver Problem Reports),
  **Call the Office** (uses Admin → Settings → *Office Phone for Drivers*; no number is shown until one is entered).
- **My Route**: a progress bar fixed under the header, the map, then **Stops in Order** as a queue. The next stop is
  always on top with **Mark as Collected** (asks for confirmation). Marking a stop records that the route stop was
  done; drivers do **not** record bag counts or resident participation. Stops the driver could not pick up stay in
  "Go Back to These Stops". When the last stop is collected, a short confetti "Route Complete!" plays (once per route;
  only a message with reduced motion). **END MY SHIFT** appears only when every stop is collected (the server also
  refuses earlier) and saves the route as completed with its end time. It is not in Profile.
  If a stop truly cannot be collected, the office can end the route in Admin → Collection Monitoring → **End Route**.

### Collection days

Each route's collection days come from its own active schedules (Routes & Schedules: add, edit, deactivate or
delete; any days, start and end time). A route without an active schedule has no collection days or times. Only a
brand-new, empty development database gets a sample route with a sample Monday/Wednesday/Friday schedule. On days a
route does not collect its driver
cannot start a regular route and residents get no pickup reminder or Pick Up Check; a stop the office records on
another day is saved as a **special** run. Residents are not asked to sort waste by type.

**Suspended pickups** (Routes & Schedules): the admin can mark a future collection day as a suspension, with a
reason (only dates on which some route collects can be picked). That date then has no regular pickup anywhere (no Start Route, reminder or
Pick Up Check), residents get a message, and the Resident calendar shows it.

**Official Philippine holidays (Resident app only)**: `src/resident/data/phHolidays.js` lists each year's nationwide
regular holidays and special (non-working) days, copied from the presidential proclamations (2025: Proc. 727, 839,
878, 911, 729; 2026: Proc. 1006, 1189, 1264; 2027: Proc. 1427). On those dates residents get no regular pickup,
no pickup reminder and no Pick Up Check (the server refuses answers too), and the calendar shows **!** with the
holiday's name on any weekday. Pickup is never moved to another day. Special *working* days (EDSA anniversary)
and regional days (e.g. NCR-only) are not included. A year without a listed proclamation shows no holidays (the
calendar says so); add the next year's proclamation, plus its Eid'l Fitr / Eid'l Adha proclamations, to that
file. The Admin and Driver apps do not use this list.

**Resident calendar** (Pickup Days): a month calendar with an icon on each pickup day, from saved records:
truck = pickup scheduled; check = the resident said they disposed of their garbage; skip = they answered "not
today"; X = they could not dispose, or a Pick Up Check was sent, the day passed and it was never completed;
! = official holiday or barangay suspension. Future days are never marked X.

### Admin: Truck Management

**Truck Management** lists every registered truck with its route, driver and status. Each collection route has
**one dedicated truck**.

- **Add Truck**: Truck ID (fixed after adding), plate number, vehicle type, year, model, capacity, fuel type, odometer,
  next service and status. Truck IDs and plate numbers must be unique (`abc 1024` and `ABC-1024` count as the same
  plate). A new truck has no route and no driver.
- **Assign Route**: gives the truck its route; a route that already has another truck cannot be chosen. Refused
  while the truck's route is in progress or its simulated truck is moving.
- **Assign Driver**: the driver on duty, from that truck's shift roster (Collector's Management).
- **Edit / status**: any truck can be edited: **Active**, **Inactive** or **Under maintenance** (a truck with a route
  can also be Delayed or on Standby). While a truck is Inactive or Under maintenance its route cannot start.
- **Delete** asks for confirmation and is refused for a truck that has a route, a route in progress, collectors, or
  saved collection runs (set it to Inactive instead, so run history stays complete).
- Clicking a row shows that truck's details and maintenance history; **Log Maintenance** works for any truck.

Trucks are stored in the `trucks` and `maintenance_records` tables; each truck's route (`route_id`, one truck per
route), driver on duty and simulated GPS session (`truck_sessions`, migration 009). Year and model are stored together
in the `model` column (e.g. `2021 Hino 300`).

### Admin: Collector's Management, profile, sign-in

**Collector's Management** is one overview of Truck 1 (no truck tabs): a personnel capacity summary, then the
**Morning Shift** (06:00 AM - 02:00 PM) and **Afternoon Shift** (02:00 PM - 10:00 PM) as picture cards. Drivers have a
blue **Driver** badge and crew a green **Crew Member** badge (always with the role name). **Add Collector** adds either
role. Drivers keep their sign-in account and availability; crew members do not sign in (`crew_members`).

Personnel limits (rules in `src/data/personnel.js`, enforced by `server/policy.js` and by database triggers/indexes
from `server/migrations/007_personnel_shifts.sql`):

- Each shift: at most **1 active Driver** and **3 active Crew Members**, so at most 2 Drivers, 6 Crew Members and 8 people.
- **Only active people take a place.** Marking someone Inactive keeps their record and shift but frees the place;
  making them Active again (or moving them to another shift) needs a free place there.
- Editing a name, mobile number, picture or position never re-checks the limit; the person's own place is left out
  when a change is checked.
- The same name cannot be listed twice (blocks double submissions). Role (Driver / Crew Member) is fixed after adding;
  to change it, add the person again with the other role and remove the old record.
- The truck's driver on duty must be an active Morning or Afternoon Shift driver; making them inactive or taking them
  off a shift clears it (refused while a route is in progress).
- Migration 007 kept every existing record and picture: old driver shift text became Morning/Afternoon ("Relief
  Driver" became "not on a shift"), active crew filled Morning then Afternoon by date added, and anyone over the limit
  was moved to **Not on a shift** instead of being deleted. Settings is not in the sidebar: the top-right picture/initials and the bottom-left profile open it.
The admin sign-in page uses two columns (branding and form) and stacks on phones.

### Pictures and photos

Report photos, driver problem photos and profile pictures (admin, drivers, crew, residents) are resized in the
browser, then stored in the `uploads` table. Records keep a reference (`upl:<id>`), and images are served only to
signed-in users allowed to see them (`GET /api/images/:id`: the admin; a resident for their own report and picture;
drivers for their own and their crew's pictures). Replaced or removed pictures are deleted.

### Resident pickup feedback

About an hour before the pickup window on pickup days, residents get an in-app **"Today's Pick Up Check!"** message
(once per day; Settings → Automatic Resident Messages can turn it off). They can answer YES/NO right in the message or
on Home. Answering marks the message read. When every required answer is saved, the check closes by itself
(and stays closed after a refresh); a failed save keeps it open with an error. Home asks: *Are you planning to dispose of your garbage today?* → *Did the garbage truck pass your
location?* → *Were you able to dispose of it?* / *Why not?* Answers are saved step by step in `collection_feedback`
(one row per resident per day; answering again keeps the latest answer). Reasons that need follow-up (truck did not
pass / did not stop / other) also create a resident report, so the office can reply from **Resident Reports**.
Replies are friendly and varied: confetti and a cheerful message only right after a resident confirms they disposed of
their garbage (once per day, never when old answers load), a light joke for "not today", and a kind, non-joking reply
when the truck missed them. **Reports & Analytics → Resident Collection Participation** shows the counts, percentages, reasons and a per-date
comparison for a chosen period. Resident answers are labelled *resident-reported*; only stops the driver (or office)
marked are counted as *driver-confirmed* collection.

Tables added by `server/migrations/003_feedback_and_driver_issues.sql`, `004_crew_members.sql` and
`005_schedule_photos_uploads.sql`, `006_schedule_exceptions.sql` (applied automatically on start; existing data is kept; 005 also sets the
saved schedule to Monday/Wednesday/Friday).

## Known limitations

- GPS is simulated (no device). Arrival estimates are estimates from the simulation.
- Route coordinates are demo points, drawn as straight lines between stops.
- "Call the Office" stays disabled until an admin enters the office number in Settings.
- SMS is not implemented. Email needs an SMTP server (see Configuration).
- `nodemailer` is pinned to 10.1.0; advisories about crafted addresses are fixed in 10.1.4+. CleanTrack only accepts
  plain addresses (letters, digits, `._%+-`), which avoids those cases; upgrade when convenient.
- Single server process with SQLite: right for one barangay, not for city-wide use.
- No audit log of administrative actions yet (a design is in `docs/SYSTEM-OVERVIEW.md`).
- Pending: the Supabase sign-in check with the three accounts' passwords (run by the owner: Phase 6 public checks
  passed live). Deferred: the Supabase admin password change and email sending. Full list: `docs/SYSTEM-OVERVIEW.md` section 9.
