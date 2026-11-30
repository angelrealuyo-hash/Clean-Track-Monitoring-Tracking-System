// Demo Reset: puts a DEMO database's activity records back to its saved
// starting point (the baseline), so the system can be tested again and again.
//
// It is refused unless EVERY check below passes (refused by default):
//   1. not production (NODE_ENV is not 'production');
//   2. switched on for this server: CLEANTRACK_DEMO_RESET=true;
//   3. no Supabase / PostgreSQL connection settings in the environment
//      (Demo Reset never runs where a production database could be connected);
//   4. the database file is marked as a demo copy (meta demo_database = 'true',
//      written only by `npm run demo:setup`);
//   5. it is not the main database file (server/data/cleantrack.db);
//   6. the demo baseline file exists, is a demo baseline, has the same schema
//      version, and passes an integrity check.
// The server checks this on every request; hiding the button is not relied on.
// Demo Reset is SQLite-only: on a PostgreSQL database it is always refused
// (the PostgreSQL demo seed/reset comes in a later phase).
//
// What a reset changes:
//   - activity created while testing: collection runs and records, resident
//     feedback, driver problem reports, resident reports and their history,
//     notifications and read marks, broadcasts, the email log, the simulated
//     GPS history -> restored to the baseline;
//   - the route setup: routes, pickup points/depots and schedules -> restored
//     to the baseline; which route each truck and each resident has -> as in
//     the baseline (trucks/residents added later keep a route only if it still
//     exists and no baseline truck has it);
//   - every truck's simulation -> idle with no open route.
// What it never touches: accounts and passwords, the sign-in secret, truck and
//   driver records (other than the route assignment), maintenance, crew,
//   resident details, suspended dates, settings (Hagonoy map centre, office
//   phone, ID counters: new IDs never repeat), pictures.
// A new baseline is made only on request: npm run demo:setup -- --save-baseline.
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_DB_PATH } from './db.js'
import { isProduction } from './security.js'

// CLEANTRACK_DEMO_DIR moves the demo files (used by the tests); the safety
// checks below do not depend on where they are.
export const DEMO_DIR = resolve(process.env.CLEANTRACK_DEMO_DIR || resolve(DEFAULT_DB_PATH, '..', 'demo'))
export const DEMO_DB_PATH = resolve(DEMO_DIR, 'cleantrack-demo.db')
export const DEMO_BASELINE_PATH = resolve(DEMO_DIR, 'cleantrack-demo-baseline.db')
export const DEMO_MARK = 'demo_database'
export const BASELINE_MARK = 'demo_baseline'
export const CONFIRM_PHRASE = 'RESET DEMO DATA'

// Activity: cleared when a demo copy is made, restored from the baseline on a
// reset. Order does not matter (no foreign keys).
export const ACTIVITY_TABLES = [
  'collection_runs',
  'collection_records',
  'collection_feedback',
  'driver_issues',
  'reports',
  'report_history',
  'notifications',
  'notification_reads',
  'broadcasts',
  'email_log',
  'location_history',
]
// The route setup: kept when a demo copy is made, restored from the baseline
// on a reset (with the trucks' and residents' route assignments).
export const ROUTE_TABLES = ['routes', 'route_stops', 'route_schedules']
// Never changed by a reset, apart from trucks.route_id and residents.route_id
// (listed for the record and for the tests).
export const PRESERVED_TABLES = [
  'accounts',
  'trucks',
  'maintenance_records',
  'drivers',
  'crew_members',
  'residents',
  'schedules',
  'schedule_exceptions',
  'settings',
  'uploads',
  'schema_migrations',
]

// Environment settings that mean a Supabase / PostgreSQL database could be in use.
const PRODUCTION_DB_SETTINGS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL', 'SUPABASE_PROJECT_REF', 'DATABASE_URL', 'POSTGRES_URL', 'PGHOST', 'PGDATABASE']

export const LOCKED_MESSAGE = 'Demo Reset is locked to protect system data. No records were changed.'
export const POSTGRES_LOCKED_MESSAGE = 'Demo Reset is not available on a PostgreSQL database. No records were changed.'

/** The database file behind this connection (null for in-memory or PostgreSQL). */
export function databaseFile(db) {
  const file = db.location?.()
  return file ? resolve(file) : null
}

// db: the server's database adapter; base: the baseline file (node:sqlite, read-only).
const metaValue = async (db, key) => (await db.get('SELECT value FROM meta WHERE key = ?', [key]))?.value ?? null
const migrations = async (db) => (await db.all('SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name).join(',')
const baseMetaValue = (base, key) => base.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null
const baseMigrations = (base) => base.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name).join(',')

/**
 * May this server reset this database? { allowed, reason }. `reason` is a
 * plain sentence for the office; it never contains secret values.
 */
export async function demoResetStatus(db, { baselinePath = DEMO_BASELINE_PATH, mainDbPath = DEFAULT_DB_PATH } = {}) {
  const no = (why) => ({ allowed: false, reason: why })
  if (isProduction()) return no('Demo Reset is never available in production.')
  if (db.dialect !== 'sqlite') return no(POSTGRES_LOCKED_MESSAGE)
  if (process.env.CLEANTRACK_DEMO_RESET !== 'true') return no(LOCKED_MESSAGE)
  const found = PRODUCTION_DB_SETTINGS.filter((k) => process.env[k])
  if (found.length) return no(`Demo Reset is off because a Supabase/PostgreSQL setting is present (${found.join(', ')}). It never runs where a production database could be connected.`)
  const file = databaseFile(db)
  if (!file) return no('Demo Reset only works on a demo database file.')
  if (file === resolve(mainDbPath)) return no('This is the main database (server/data/cleantrack.db). Demo Reset only works on the demo copy: run "npm run demo:setup", then "npm run dev:demo".')
  if ((await metaValue(db, DEMO_MARK)) !== 'true') return no('This database is not marked as a demo copy. Create one with "npm run demo:setup".')
  if (!existsSync(baselinePath) || !statSync(baselinePath).isFile()) return no('The demo starting point is missing. Run "npm run demo:setup" again.')
  let base
  try {
    base = new DatabaseSync(baselinePath, { readOnly: true })
    if (baseMetaValue(base, BASELINE_MARK) !== 'true') return no('The demo starting point file is not a demo baseline.')
    if (base.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') return no('The demo starting point file is damaged. Run "npm run demo:setup" again.')
    if (baseMigrations(base) !== (await migrations(db))) return no('The demo starting point is from another database version. Run "npm run demo:setup" again.')
  } catch {
    return no('The demo starting point could not be read. Run "npm run demo:setup" again.')
  } finally {
    base?.close()
  }
  return { allowed: true, reason: 'Demo database: activity records and the route setup can be reset to the demo starting point.' }
}

/**
 * Makes the baseline readable as `demo_baseline` while fn runs (SQLite cannot
 * attach a file inside a transaction, so this wraps the write transaction).
 */
export async function withBaseline(db, baselinePath, fn) {
  if (db.dialect !== 'sqlite') throw new Error(POSTGRES_LOCKED_MESSAGE)
  await db.run('ATTACH DATABASE ? AS demo_baseline', [baselinePath])
  try {
    return await fn()
  } finally {
    await db.exec('DETACH DATABASE demo_baseline')
  }
}

/**
 * Restores the activity tables from the attached baseline and sets every
 * truck's simulation to idle. Runs inside the caller's write transaction.
 * Returns { table: rows now } for the restored tables.
 */
export async function restoreActivity(db) {
  if (db.dialect !== 'sqlite') throw new Error(POSTGRES_LOCKED_MESSAGE)
  const counts = {}
  for (const t of [...ACTIVITY_TABLES, ...ROUTE_TABLES]) {
    await db.exec(`DELETE FROM main."${t}"`)
    await db.exec(`INSERT INTO main."${t}" SELECT * FROM demo_baseline."${t}"`)
    counts[t] = (await db.get(`SELECT COUNT(*) n FROM main."${t}"`)).n
  }
  // Route assignments as in the baseline. One truck per route (unique), so
  // baseline trucks are cleared first; a truck or resident added after the
  // baseline keeps its route only if it still exists and is not a baseline
  // truck's route.
  await db.exec('UPDATE main.trucks SET route_id = NULL WHERE id IN (SELECT id FROM demo_baseline.trucks)')
  await db.exec('UPDATE main.trucks SET route_id = NULL WHERE route_id IS NOT NULL AND (route_id NOT IN (SELECT id FROM main.routes) OR route_id IN (SELECT route_id FROM demo_baseline.trucks WHERE route_id IS NOT NULL))')
  await db.exec('UPDATE main.trucks SET route_id = (SELECT b.route_id FROM demo_baseline.trucks b WHERE b.id = main.trucks.id) WHERE id IN (SELECT id FROM demo_baseline.trucks)')
  await db.exec('UPDATE main.residents SET route_id = (SELECT b.route_id FROM demo_baseline.residents b WHERE b.id = main.residents.id) WHERE id IN (SELECT id FROM demo_baseline.residents)')
  await db.exec('UPDATE main.residents SET route_id = NULL WHERE route_id IS NOT NULL AND route_id NOT IN (SELECT id FROM main.routes)')
  counts.trucks_with_route = (await db.get('SELECT COUNT(*) n FROM main.trucks WHERE route_id IS NOT NULL')).n
  counts.residents_with_route = (await db.get('SELECT COUNT(*) n FROM main.residents WHERE route_id IS NOT NULL')).n
  // Pictures the restored records use come back too (none are removed).
  // (WHERE true: SQLite needs it before ON CONFLICT in INSERT ... SELECT.)
  await db.exec('INSERT INTO main.uploads SELECT * FROM demo_baseline.uploads WHERE true ON CONFLICT DO NOTHING')
  // A demo copy never sends (or re-sends) email from restored records.
  await db.exec("UPDATE main.email_log SET status = 'not_configured', next_attempt_at = NULL WHERE status IN ('queued', 'failed')")
  // Every truck back at the depot with no open route.
  await db.exec("UPDATE main.truck_sessions SET sim_status = 'idle', started_at = NULL, paused_at = NULL, stopped_at = NULL, paused_ms = 0, active_run_id = NULL")
  await db.exec("UPDATE main.simulation_state SET status = 'idle', started_at = NULL, paused_at = NULL, stopped_at = NULL, paused_ms = 0")
  await db.exec("INSERT INTO main.meta (key, value) VALUES ('active_run_id', '') ON CONFLICT (key) DO UPDATE SET value = ''")
  return counts
}
