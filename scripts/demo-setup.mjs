// Creates the DEMO database copy used for repeated testing with Demo Reset.
//
//   npm run demo:setup                    copy the main database's current data
//                                         (activity records cleared) into the demo copy
//   npm run demo:setup -- --keep-activity keep the current activity records in the copy
//   npm run demo:setup -- --replace       replace an existing demo copy
//   npm run demo:setup -- --save-baseline make the demo copy's CURRENT data the new
//                                         starting point that Demo Reset returns to
//   npm run demo:setup -- --six-routes    make a NEW demo copy with the six-route demo layout
//                                         (server/demoSixRoutes.js) instead of copying the main
//                                         database; add --replace to replace an existing copy
//   npm run dev:demo                      run the app on the demo copy (Demo Reset on)
//
// The main database (server/data/cleantrack.db, or DB_PATH) is only READ.
// Files: server/data/demo/cleantrack-demo.db and cleantrack-demo-baseline.db
// (git-ignored, like all of server/data). Accounts are copied as they are;
// nothing about sign-in changes.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_DB_PATH, openDatabase } from '../server/db.js'
import { createService } from '../server/service.js'
import { applySixRouteDemo } from '../server/demoSixRoutes.js'
import { ACTIVITY_TABLES, BASELINE_MARK, DEMO_BASELINE_PATH, DEMO_DB_PATH, DEMO_DIR, DEMO_MARK } from '../server/demoReset.js'

const args = new Set(process.argv.slice(2))
const fail = (msg) => {
  console.error(`demo:setup: ${msg}`)
  process.exit(1)
}
if (process.env.NODE_ENV === 'production') fail('refused in production.')
const supabase = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DB_URL', 'DATABASE_URL', 'POSTGRES_URL', 'PGHOST'].filter((k) => process.env[k])
if (supabase.length) fail(`refused: a Supabase/PostgreSQL setting is present (${supabase.join(', ')}).`)

const sqlString = (p) => `'${p.replace(/'/g, "''")}'`
const setMeta = (db, key, value) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)

function saveBaseline() {
  if (!existsSync(DEMO_DB_PATH)) fail('there is no demo copy yet. Run "npm run demo:setup" first.')
  const demo = new DatabaseSync(DEMO_DB_PATH, { readOnly: true })
  if (demo.prepare(`SELECT value FROM meta WHERE key = '${DEMO_MARK}'`).get()?.value !== 'true') fail('the demo file is not marked as a demo copy.')
  rmSync(DEMO_BASELINE_PATH, { force: true })
  demo.exec(`VACUUM INTO ${sqlString(DEMO_BASELINE_PATH)}`)
  demo.close()
  const base = new DatabaseSync(DEMO_BASELINE_PATH)
  base.exec(`DELETE FROM meta WHERE key = '${DEMO_MARK}'`)
  setMeta(base, BASELINE_MARK, 'true')
  setMeta(base, 'demo_baseline_saved_at', new Date().toISOString())
  const rows = ACTIVITY_TABLES.map((t) => `${t}=${base.prepare(`SELECT COUNT(*) n FROM "${t}"`).get().n}`).join(' ')
  base.close()
  console.log(`Demo starting point saved: ${DEMO_BASELINE_PATH}\n  activity records it restores: ${rows}`)
}

if (args.has('--save-baseline')) {
  saveBaseline()
  process.exit(0)
}

// --six-routes: a new SQLite demo database seeded like any new development
// database (accounts as in README "Demo accounts"; in CLEANTRACK_DEMO_MODE the
// admin password comes from CLEANTRACK_ADMIN_PASSWORD), then the six-route demo
// layout applied through the normal admin actions. The main database is not read.
if (args.has('--six-routes')) {
  if (existsSync(DEMO_DB_PATH) && !args.has('--replace')) fail(`a demo copy already exists (${DEMO_DB_PATH}). Use --replace to make a new one.`)
  mkdirSync(DEMO_DIR, { recursive: true })
  for (const ext of ['', '-wal', '-shm']) rmSync(DEMO_DB_PATH + ext, { force: true })
  const db = openDatabase(DEMO_DB_PATH)
  try {
    const service = await createService(db)
    const counts = await applySixRouteDemo(service, { dialect: db.dialect })
    await service.idle()
    console.log(`Six-route demo built: ${counts.routes} routes, ${counts.trucks} trucks, ${counts.schedules} schedules (demo data; see server/demoSixRoutes.js)`)
  } catch (err) {
    await db.close()
    for (const ext of ['', '-wal', '-shm']) rmSync(DEMO_DB_PATH + ext, { force: true })
    fail(err.message)
  }
  await db.close()
  const demo = new DatabaseSync(DEMO_DB_PATH)
  setMeta(demo, DEMO_MARK, 'true')
  setMeta(demo, 'demo_created_at', new Date().toISOString())
  setMeta(demo, 'demo_layout', 'six-routes')
  demo.close()
  saveBaseline()
  console.log('Run the app on it with: npm run dev:demo   (the main database is not used or changed)')
  process.exit(0)
}

const source = resolve(process.env.DB_PATH || DEFAULT_DB_PATH)
if (source === resolve(DEMO_DB_PATH)) fail('DB_PATH points at the demo copy; point it at the main database (or unset it).')
if (!existsSync(source)) fail(`main database not found: ${source}`)
if (existsSync(DEMO_DB_PATH) && !args.has('--replace')) fail(`a demo copy already exists (${DEMO_DB_PATH}). Use --replace to make a new one.`)

mkdirSync(DEMO_DIR, { recursive: true })
rmSync(DEMO_DB_PATH, { force: true })
for (const ext of ['-wal', '-shm']) rmSync(DEMO_DB_PATH + ext, { force: true })
// A consistent copy, even while the app is running; the main file is opened read-only.
const main = new DatabaseSync(source, { readOnly: true })
main.exec(`VACUUM INTO ${sqlString(DEMO_DB_PATH)}`)
main.close()

const demo = new DatabaseSync(DEMO_DB_PATH)
setMeta(demo, DEMO_MARK, 'true')
setMeta(demo, 'demo_created_at', new Date().toISOString())
if (!args.has('--keep-activity')) {
  for (const t of ACTIVITY_TABLES) demo.exec(`DELETE FROM "${t}"`)
  demo.exec("UPDATE truck_sessions SET sim_status = 'idle', started_at = NULL, paused_at = NULL, stopped_at = NULL, paused_ms = 0, active_run_id = NULL")
  demo.exec("UPDATE simulation_state SET status = 'idle', started_at = NULL, paused_at = NULL, stopped_at = NULL, paused_ms = 0")
  setMeta(demo, 'active_run_id', '')
}
demo.close()
console.log(`Demo copy created from ${source}\n  -> ${DEMO_DB_PATH}${args.has('--keep-activity') ? '' : ' (activity records cleared)'}`)
saveBaseline()
console.log('Run the app on it with: npm run dev:demo   (the main database is not used or changed)')
