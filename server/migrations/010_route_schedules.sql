-- Route-specific collection schedules and route links (Barangay Hagonoy,
-- Taguig City: six routes, each with its own truck, driver and schedule;
-- collection days vary by route; some routes collect more than once a day).
--
-- ADDITIVE ONLY: no table, row or column is dropped or renamed. Nothing about
-- the real routes is created here: routes, schedules and residents' routes are
-- entered by the barangay through the app once confirmed. The existing
-- barangay-wide weekly schedule (`schedules`) stays in use until the screens
-- switch to route schedules.

-- 1. Collection schedules: several per route (e.g. an early-morning and an
--    evening collection). Times use the app's 12-hour format ('04:00 AM') and
--    are Philippine time (Asia/Manila).
CREATE TABLE route_schedules (
  id         TEXT PRIMARY KEY,                  -- stable id, e.g. SCH-01 (never reused)
  route_id   TEXT NOT NULL,                     -- the route (routes.id)
  seq        INTEGER NOT NULL,                  -- order within the route
  label      TEXT NOT NULL DEFAULT '',          -- e.g. 'Early Morning', 'Evening'
  days_json  TEXT NOT NULL,                     -- collection days, e.g. '["Monday","Thursday"]'
  start_time TEXT,                              -- required by the app
  end_time   TEXT,                              -- optional
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX route_schedules_route ON route_schedules (route_id, seq);

-- 2. The route a resident chose (NULL = not chosen yet; never guessed).
ALTER TABLE residents ADD COLUMN route_id TEXT;
CREATE INDEX residents_route ON residents (route_id);

-- 3. Which schedule a trip (collection run) was for. Older runs have none.
--    A route may have several trips a day, but one per schedule per day.
ALTER TABLE collection_runs ADD COLUMN schedule_id TEXT;
CREATE UNIQUE INDEX collection_runs_one_per_schedule_day ON collection_runs (schedule_id, date) WHERE schedule_id IS NOT NULL;

-- 4. Route links for records residents see or send.
ALTER TABLE notifications ADD COLUMN route_id TEXT;          -- route-targeted messages (truck_id: migration 009)
ALTER TABLE reports ADD COLUMN route_id TEXT;                -- the resident's route when reported
ALTER TABLE reports ADD COLUMN truck_id TEXT;                -- that route's truck
ALTER TABLE reports ADD COLUMN run_id TEXT;                  -- that day's trip, if any
ALTER TABLE collection_feedback ADD COLUMN route_id TEXT;    -- run_id already exists

-- Feedback already linked to a trip takes that trip's route (a recorded fact).
UPDATE collection_feedback
  SET route_id = (SELECT r.route_id FROM collection_runs r WHERE r.id = collection_feedback.run_id)
  WHERE route_id IS NULL AND run_id IS NOT NULL;
