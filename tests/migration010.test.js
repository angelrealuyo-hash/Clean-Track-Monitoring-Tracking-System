// Migration 010 (route schedules and route links) on a database in the
// pre-010 shape: every existing record is kept, old records stay readable
// with no route/schedule, nothing is guessed, and the app loads and saves it.
// Run with: npm test   (uses temporary database files)
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../server/db.js'
import { loadState, saveState } from '../server/repository.js'
import { normalizeSchedule } from '../src/data/schedule.js'
import { withoutLegacy } from '../src/store/fleet.js'

const MIGRATIONS = join(import.meta.dirname, '../server/migrations')
const dir = mkdtempSync(join(tmpdir(), 'cleantrack-m010-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const rows = (db, sql) => (db.raw ?? db).prepare(sql).all().map((r) => ({ ...r }))

// Migrations 001-009 only: the state of every install before this change.
function pre010Database(path) {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f < '010').sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'))
    db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(file, '2026-11-24T00:00:00Z')
  }
  return db
}

// Shaped like the real database: five trucks (TRK-01 on the demo route), two
// drivers, one resident, a finished run with an answer linked to it, reports,
// notifications (one about TRK-01), GPS points and truck sessions.
function addData(db) {
  db.exec(`
    INSERT INTO meta (key, value) VALUES ('seeded_at', '2026-10-26T06:28:23Z'), ('data_version', '400'), ('active_run_id', ''), ('saved_at', '2026-11-25T15:17:00Z'), ('admin_photo', '');
    INSERT INTO settings (key, value_json) VALUES ('simulationIntervalMs', '1000'), ('barangayName', '""');
    INSERT INTO trucks (id, plate_number, type, model, capacity_tons, fuel, odometer_km, driver_id, route_id, status, next_service_date) VALUES
      ('TRK-01', 'ABC-1024', 'Mini Compactor', '2022 Isuzu Elf N-Series', 5, 'Diesel Euro-4', 24380, 'DRV-01', 'RT-01', 'active', '2024-06-25'),
      ('TRK-02', 'ABC-765', 'Mini Compactor', '', 10, 'Diesel Euro-4', 0, NULL, NULL, 'active', NULL),
      ('TRK-03', 'ABC-890', 'Mini Compactor', '', 2, 'Diesel Euro-4', 0, NULL, NULL, 'active', NULL),
      ('TRK-04', 'ABC-890123', 'Dump Truck', '', 4, 'Diesel Euro-4', 0, NULL, NULL, 'active', '2026-11-24'),
      ('TRK-05', 'ABC-76545', 'Mini Compactor', '', 5, 'Diesel Euro-4', 0, NULL, NULL, 'active', NULL);
    INSERT INTO truck_sessions (truck_id, sim_status, started_at, paused_at, stopped_at, paused_ms, active_run_id) VALUES
      ('TRK-01', 'running', '2026-11-03T15:05:45.632Z', NULL, NULL, 744, NULL), ('TRK-02', 'idle', NULL, NULL, NULL, 0, NULL),
      ('TRK-03', 'idle', NULL, NULL, NULL, 0, NULL), ('TRK-04', 'idle', NULL, NULL, NULL, 0, NULL), ('TRK-05', 'idle', NULL, NULL, NULL, 0, NULL);
    INSERT INTO simulation_state (id, status, started_at, paused_at, stopped_at, paused_ms) VALUES (1, 'running', '2026-11-03T15:05:45.632Z', NULL, NULL, 744);
    INSERT INTO maintenance_records (truck_id, seq, date, type, odometer_km, notes) VALUES ('TRK-01', 0, '2024-05-18', 'Routine Inspection & Oil Change', NULL, 'Cleared municipal safety inspection.');
    INSERT INTO drivers (id, name, initials, phone, email, license, shift, status, photo, truck_id, active) VALUES
      ('DRV-01', 'Carlos Ortiz', 'CO', '+63 917 555 0142', 'driver.ortiz@cleantrack.ph', 'Class 2', 'morning', 'on-shift', NULL, 'TRK-01', 1),
      ('DRV-02', 'Mateo Reyes', 'MR', '+63 917 555 0143', NULL, 'Class 2', 'afternoon', 'standby', NULL, 'TRK-01', 1);
    INSERT INTO routes (id, name, short_name, start_time, coordinates_verified) VALUES ('RT-01', 'Barangay Collection Route (demo)', 'Purok 1-6 Loop', '06:00 AM', 0);
    INSERT INTO route_stops (id, route_id, seq, name, purok, households, lat, lng) VALUES
      ('STP-01', 'RT-01', 0, 'Truck Depot (Start)', 'Depot', 0, 14.6, 120.9862),
      ('STP-02', 'RT-01', 1, 'Demo Stop 1', 'Purok 1', 30, 14.6012, 120.9871),
      ('STP-10', 'RT-01', 2, 'Truck Depot (End)', 'Depot', 0, 14.6, 120.9862);
    INSERT INTO residents (id, name, initials, email, phone, address, purok, household_id, prefs_json, created_at, photo) VALUES
      ('RES-402', 'Maria Clara Santos', 'MS', 'maria.santos@email.com', '+63 917 555 0192', 'Demo address, Purok 2', 'Purok 2', 'HH-RIZAL-402', '{}', '2024-09-01T08:00:00', NULL);
    INSERT INTO collection_runs (id, date, status, started_at, ended_at, started_by, truck_id, driver_id, driver_name, route_id, route_name, stops_json, special) VALUES
      ('RUN-2026-11-25-01', '2026-11-25', 'completed', '2026-11-25T06:00:00Z', '2026-11-25T08:00:00Z', 'driver', 'TRK-01', 'DRV-01', 'Carlos Ortiz', 'RT-01', 'Barangay Collection Route (demo)', '[{"id":"STP-02","name":"Demo Stop 1","purok":"Purok 1","households":30}]', 0);
    INSERT INTO collection_records (run_id, stop_id, status, note, recorded_at, recorded_by, recorded_by_name, bags, sim_at) VALUES
      ('RUN-2026-11-25-01', 'STP-02', 'collected', '', '2026-11-25T06:10:00Z', 'driver', 'Carlos Ortiz', NULL, 60000);
    INSERT INTO collection_feedback (id, resident_id, resident_name, purok, date, run_id, will_dispose, truck_passed, disposed, reason, reason_text, report_id, submitted_at, updated_at) VALUES
      ('FB-RES-402-2026-11-25', 'RES-402', 'Maria Clara Santos', 'Purok 2', '2026-11-25', 'RUN-2026-11-25-01', 1, 1, 1, NULL, '', NULL, '2026-11-25T07:00:00Z', '2026-11-25T07:00:00Z'),
      ('FB-RES-402-2026-11-23', 'RES-402', 'Maria Clara Santos', 'Purok 2', '2026-11-23', NULL, 0, NULL, NULL, NULL, '', NULL, '2026-11-23T07:00:00Z', '2026-11-23T07:00:00Z');
    INSERT INTO reports (id, resident_id, resident_name, resident_phone, category, location, description, photo, sms_updates, status, submitted_at, admin_response) VALUES
      ('REP-2024-094', 'RES-402', 'Maria Clara Santos', '+63 917 555 0192', 'missed', 'Demo address', 'Bags left.', NULL, 1, 'in-progress', '2024-10-24T09:12:00', 'Driver will return.');
    INSERT INTO report_history (report_id, seq, at, text) VALUES ('REP-2024-094', 0, '2024-10-24T09:12:00', 'Report submitted by resident');
    INSERT INTO notifications (id, audience, priority, title, body, time, zone, kind, key, resident_id, link_json, photo, truck_id) VALUES
      ('N-001', 'resident', 'high', 'The garbage truck is coming', 'Truck TRK-01 is on its way.', '2026-11-25T06:05:00Z', 'Purok 1', 'proximity', 'near-TRK-01-x-Purok 1', NULL, NULL, NULL, 'TRK-01'),
      ('N-002', 'admin', 'medium', 'New resident report', 'x', '2026-11-25T06:06:00Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO location_history (recorded_at, lat, lng, status, source, run_id, event, truck_id) VALUES
      ('2026-11-25T06:01:00Z', 14.6, 120.9862, 'running', 'SIMULATED', 'RUN-2026-11-25-01', 'run/start', 'TRK-01');
    INSERT INTO accounts (id, role, ref_id, email, phone, password_hash, active, created_at) VALUES ('ACC-ADMIN', 'admin', 'ADMIN', 'admin@x', NULL, 'h', 1, '2026-10-26');
  `)
  const addDay = db.prepare('INSERT INTO schedules (day, seq, waste_type, time_window) VALUES (?,?,?,?)')
  normalizeSchedule().forEach((d, i) => addDay.run(d.day, i, d.wasteType, d.window))
}

// Every table's rows, ORIGINAL columns only (columns added later are ignored).
function snapshot(db) {
  const out = {}
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name)
    out[name] = { cols, rows: db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r })) }
  }
  return out
}
const AUTO_IDS = { maintenance_records: 'id', report_history: 'id' } // renumbered by every save, as always
function assertOriginalDataKept(db, before, { skip = [], afterSave = false } = {}) {
  for (const [table, b] of Object.entries(before)) {
    if (skip.includes(table)) continue
    const cols = afterSave ? b.cols.filter((c) => c !== AUTO_IDS[table]) : b.cols
    const hash = (list) => createHash('sha256').update(list.map((r) => JSON.stringify(cols.map((c) => r[c]))).sort().join('\n')).digest('hex')
    const now = (db.raw ?? db).prepare(`SELECT * FROM "${table}"`).all()
    assert.equal(now.length, b.rows.length, `${table}: row count`)
    assert.equal(hash(now), hash(b.rows), `${table}: contents`)
  }
}

test('010 keeps every record, adds empty links, and guesses nothing', async () => {
  const path = join(dir, 'pre010.db')
  const old = pre010Database(path)
  addData(old)
  const before = snapshot(old)
  old.close()

  const db = openDatabase(path) // applies 010 (and the later 011)
  assert.deepEqual(rows(db, "SELECT name FROM schema_migrations WHERE name >= '010'").map((r) => r.name), ['010_route_schedules.sql', '011_order_columns.sql'])
  assertOriginalDataKept(db, before, { skip: ['schema_migrations'] })

  // New table, empty: no schedule is invented, not even for the demo route.
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM route_schedules').get().n, 0)
  // New columns: empty, except feedback already linked to a run (a recorded fact).
  assert.deepEqual(rows(db, 'SELECT id, route_id FROM residents'), [{ id: 'RES-402', route_id: null }], 'the resident is not given a route')
  assert.deepEqual(rows(db, 'SELECT id, schedule_id FROM collection_runs'), [{ id: 'RUN-2026-11-25-01', schedule_id: null }])
  assert.deepEqual(rows(db, 'SELECT id, route_id FROM notifications ORDER BY id'), [{ id: 'N-001', route_id: null }, { id: 'N-002', route_id: null }])
  assert.deepEqual(rows(db, 'SELECT id, route_id, truck_id, run_id FROM reports'), [{ id: 'REP-2024-094', route_id: null, truck_id: null, run_id: null }])
  assert.deepEqual(rows(db, 'SELECT id, route_id FROM collection_feedback ORDER BY id'), [
    { id: 'FB-RES-402-2026-11-23', route_id: null },
    { id: 'FB-RES-402-2026-11-25', route_id: 'RT-01' },
  ])
  for (const index of ['route_schedules_route', 'residents_route', 'collection_runs_one_per_schedule_day'])
    assert.ok(db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index)

  // The app reads the migrated data; old records simply have no schedule/route.
  const s = await loadState(db)
  assert.deepEqual(s.trucks.map((t) => [t.id, t.routeId, t.driverId]), [['TRK-01', 'RT-01', 'DRV-01'], ['TRK-02', null, null], ['TRK-03', null, null], ['TRK-04', null, null], ['TRK-05', null, null]])
  assert.deepEqual(s.routes.map((r) => [r.id, r.stops.length, r.schedules]), [['RT-01', 3, []]])
  assert.equal(s.residents[0].routeId, null)
  assert.equal(s.residents[0].householdId, 'HH-RIZAL-402', 'existing household ids are kept')
  assert.equal(s.runs[0].scheduleId, null)
  assert.equal(s.runs[0].results['STP-02'].status, 'collected')
  assert.deepEqual([s.reports[0].routeId, s.reports[0].truckId, s.reports[0].runId], [null, null, null])
  assert.equal(s.sessions['TRK-01'].simulation.status, 'running')
  assert.equal(s.truck.id, 'TRK-01', 'older screens: unchanged')

  // Saving and loading again changes nothing.
  await saveState(db, s)
  const again = await loadState(db)
  const strip = (x) => {
    const { version: _v, savedAt: _s, ...rest } = withoutLegacy(x)
    return rest
  }
  assert.deepEqual(strip(again), strip(s))
  assertOriginalDataKept(db, before, { skip: ['schema_migrations', 'meta'], afterSave: true })
  db.raw.close()

  // Opening again does not apply 010 a second time.
  const reopened = openDatabase(path)
  assert.equal(reopened.raw.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE name = '010_route_schedules.sql'").get().n, 1)
  reopened.raw.close()
})

test('010 on an empty database, then demo data is added as before', async () => {
  const db = openDatabase(join(dir, 'empty.db'))
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM route_schedules').get().n, 0)
  const cols = (t) => db.raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
  assert.ok(cols('residents').includes('route_id'))
  assert.ok(cols('collection_runs').includes('schedule_id'))
  assert.ok(['route_id', 'truck_id', 'run_id'].every((c) => cols('reports').includes(c)))
  assert.ok(cols('collection_feedback').includes('route_id'))
  assert.ok(cols('notifications').includes('route_id'))
  db.raw.close()
})
