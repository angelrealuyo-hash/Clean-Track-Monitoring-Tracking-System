// Demo Reset: only a marked demo database copy can be reset, never the main
// database, production, or a server with Supabase/PostgreSQL settings; the
// reset restores activity records to the demo starting point and keeps
// accounts, configuration and people.
// Run with: npm test   (temporary files; test clock)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-demoreset-'))
const MAIN = join(dir, 'main.db')
const DEMO_DIR = join(dir, 'demo')
const DEMO = join(DEMO_DIR, 'cleantrack-demo.db')
const BASE = join(DEMO_DIR, 'cleantrack-demo-baseline.db')
const ENV_KEYS = ['NODE_ENV', 'CLEANTRACK_DEMO_RESET', 'SUPABASE_URL', 'DATABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const restoreEnv = () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
}

// Wednesday (collection day), 09:00 in Manila.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T01:00:00Z') })

const servers = []
async function serve(dbPath, demoReset = {}) {
  const db = openDatabase(dbPath)
  const api = await createApi({ db, tickMs: 0, demoReset: { mainDbPath: MAIN, baselinePath: BASE, ...demoReset } })
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, { token, body } = {}) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  const login = async (role, identifier, password) => (await call('/auth/login', { body: { role, identifier, password } })).json.token
  const close = async () => {
    await new Promise((r) => server.close(r))
    await api.close()
    await db.close()
  }
  const s = { db, call, login, close, act: (token, type, payload) => call('/actions', { token, body: { type, payload } }) }
  servers.push(s)
  return s
}
const fileHash = (p) => {
  const db = new DatabaseSync(p, { readOnly: true })
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
  const h = createHash('sha256')
  for (const t of tables) h.update(t + JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all()))
  db.close()
  return h.digest('hex')
}
const rows = (db, t) => JSON.stringify((db.raw ?? db).prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())
const setup = (args = [], env = {}) =>
  spawnSync(process.execPath, ['scripts/demo-setup.mjs', ...args], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', DB_PATH: MAIN, CLEANTRACK_DEMO_DIR: DEMO_DIR, ...env } })

before(async () => {
  delete process.env.SMTP_HOST
  process.env.NODE_ENV = 'test'
  for (const k of ['SUPABASE_URL', 'DATABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CLEANTRACK_DEMO_RESET']) delete process.env[k]
  // The "main" database with some activity (a run and a report).
  const main = await serve(MAIN)
  const drv = await main.login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  assert.equal((await main.act(drv, 'run/start', {})).status, 200)
  await main.close()
  servers.length = 0
})
after(async () => {
  for (const s of servers) await s.close().catch(() => {})
  restoreEnv()
  mock.timers.reset()
  rmSync(dir, { recursive: true, force: true })
})

test('locked by default, and always on the main database', async () => {
  const before = fileHash(MAIN)
  const main = await serve(MAIN)
  const adm = await main.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  assert.deepEqual((await main.call('/admin/reset', { token: adm })).json, { allowed: false, reason: 'Demo Reset is locked to protect system data. No records were changed.' })
  let r = await main.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 403)
  assert.match(r.json.error, /locked to protect system data/)
  process.env.CLEANTRACK_DEMO_RESET = 'true'
  r = await main.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 403, 'switched on, but this is the main database')
  assert.match(r.json.error, /main database/)
  delete process.env.CLEANTRACK_DEMO_RESET
  await main.close()
  assert.equal(fileHash(MAIN), before, 'the main database is unchanged')
})

test('demo:setup copies the main database (read only) into a marked demo copy and a baseline', () => {
  const before = fileHash(MAIN)
  assert.equal(setup([], { NODE_ENV: 'production' }).status, 1, 'refused in production')
  assert.equal(setup([], { SUPABASE_URL: 'https://example.supabase.co' }).status, 1, 'refused with a Supabase setting')
  assert.equal(existsSync(DEMO), false)
  const out = setup()
  assert.equal(out.status, 0, out.stderr)
  assert.equal(setup().status, 1, 'an existing demo copy is not replaced without --replace')
  assert.equal(fileHash(MAIN), before, 'the main database is unchanged')
  const demo = new DatabaseSync(DEMO, { readOnly: true })
  const base = new DatabaseSync(BASE, { readOnly: true })
  assert.equal(demo.prepare("SELECT value FROM meta WHERE key='demo_database'").get().value, 'true')
  assert.equal(base.prepare("SELECT value FROM meta WHERE key='demo_baseline'").get().value, 'true')
  assert.equal(demo.prepare('SELECT COUNT(*) n FROM collection_runs').get().n, 0, 'activity cleared in the demo copy')
  const main = new DatabaseSync(MAIN, { readOnly: true })
  for (const t of ['accounts', 'trucks', 'routes', 'route_stops', 'residents', 'drivers', 'settings']) assert.equal(rows(demo, t), rows(main, t), `${t} copied as is`)
  for (const d of [demo, base, main]) d.close()
})

test('Demo Reset on the demo copy: activity and route setup back to the baseline; accounts, people and settings kept', async () => {
  process.env.CLEANTRACK_DEMO_RESET = 'true'
  const demo = await serve(DEMO)
  const adm = await demo.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const drv = await demo.login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  const res = await demo.login('resident', '0917 555 0192', 'resident123')
  assert.equal((await demo.call('/admin/reset', { token: adm })).json.allowed, true)
  // Only the office, and only with the typed confirmation.
  assert.equal((await demo.call('/admin/reset', { token: drv, body: { confirm: 'RESET DEMO DATA' } })).status, 403)
  assert.equal((await demo.call('/admin/reset', { token: res, body: { confirm: 'RESET DEMO DATA' } })).status, 403)
  assert.equal((await demo.call('/admin/reset', { body: { confirm: 'RESET DEMO DATA' } })).status, 401)
  assert.equal((await demo.call('/admin/reset', { token: adm, body: {} })).status, 400)
  assert.equal((await demo.call('/admin/reset', { token: adm, body: { confirm: 'reset' } })).status, 400)

  // Testing creates activity...
  assert.equal((await demo.act(drv, 'run/start', {})).status, 200)
  const stop = (await demo.call('/state', { token: drv })).json.data.route.stops.find((s) => s.households > 0)
  assert.equal((await demo.act(drv, 'collection/mark', { stopId: stop.id, status: 'collected' })).status, 200)
  assert.equal((await demo.act(res, 'report/add', { category: 'missed', location: 'Near the corner', description: 'Garbage was not collected today.' })).status, 200)
  assert.equal((await demo.act(adm, 'broadcast/add', { zone: 'All Puroks', subject: 'Test notice', message: 'A message sent while testing.' })).status, 200)
  // ...settings changed meanwhile must survive the reset...
  assert.equal((await demo.act(adm, 'settings/update', { mapCenter: [14.512741, 121.069923] })).status, 200)
  // ...while route setup changes made while testing go back to the baseline.
  const added = await demo.act(adm, 'route/add', { name: 'Route Added While Testing', depot: [14.2, 121.2] })
  assert.equal(added.status, 200)
  const tempRoute = added.json.data.routes.find((x) => x.name === 'Route Added While Testing')
  assert.equal((await demo.act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Extra', days: ['Sunday'], startTime: '07:00 AM' })).status, 200)
  assert.equal((await demo.act(adm, 'truck/add', { id: 'TRK-09', plateNumber: 'TST 909', type: 'Mini Compactor', capacityTons: 5, fuel: 'Diesel', status: 'active' })).status, 200)
  assert.equal((await demo.act(adm, 'truck/assignRoute', { id: 'TRK-09', routeId: tempRoute.id })).status, 200)
  assert.equal((await demo.act(adm, 'resident/assignRoute', { residentId: 'RES-402', routeId: tempRoute.id })).status, 200)
  const keep = ['accounts', 'maintenance_records', 'drivers', 'crew_members', 'schedules', 'schedule_exceptions', 'settings', 'schema_migrations']
  const kept = Object.fromEntries(keep.map((t) => [t, rows(demo.db, t)]))
  const withoutRoute = (t) => JSON.stringify(demo.db.raw.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map(({ route_id, ...rest }) => rest)) // eslint-disable-line no-unused-vars
  const keptTrucks = withoutRoute('trucks')
  const keptResidents = withoutRoute('residents')
  const secret = demo.db.raw.prepare("SELECT value FROM meta WHERE key='token_secret'").get().value
  assert.ok(demo.db.raw.prepare('SELECT COUNT(*) n FROM collection_runs').get().n > 0)

  const r = await demo.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 200, r.json?.error)
  assert.equal(r.json.restored.collection_runs, 0)
  const base = new DatabaseSync(BASE, { readOnly: true })
  for (const t of ['collection_runs', 'collection_records', 'reports', 'report_history', 'notifications', 'broadcasts', 'location_history', 'collection_feedback', 'driver_issues', 'routes', 'route_stops', 'route_schedules']) assert.equal(rows(demo.db, t), rows(base, t), `${t} restored to the baseline`)
  const routeOf = (d, t, id) => (d.raw ?? d).prepare(`SELECT route_id FROM "${t}" WHERE id = ?`).get(id)?.route_id ?? null
  for (const t of base.prepare('SELECT id FROM trucks').all()) assert.equal(routeOf(demo.db, 'trucks', t.id), routeOf(base, 'trucks', t.id), `${t.id}: route as in the baseline`)
  for (const r of base.prepare('SELECT id FROM residents').all()) assert.equal(routeOf(demo.db, 'residents', r.id), routeOf(base, 'residents', r.id), `${r.id}: route choice as in the baseline`)
  assert.equal(routeOf(demo.db, 'trucks', 'TRK-09'), null, 'a truck added later loses the route that no longer exists')
  assert.equal(r.json.restored.routes, base.prepare('SELECT COUNT(*) n FROM routes').get().n)
  base.close()
  for (const t of keep) assert.equal(rows(demo.db, t), kept[t], `${t} kept`)
  assert.equal(withoutRoute('trucks'), keptTrucks, 'truck records kept (TRK-09 too); only the route assignment changed')
  assert.equal(withoutRoute('residents'), keptResidents, 'resident details kept; only the route choice changed')
  assert.equal(demo.db.raw.prepare("SELECT value FROM meta WHERE key='token_secret'").get().value, secret, 'sign-in secret unchanged')
  assert.ok(demo.db.raw.prepare('SELECT * FROM truck_sessions').all().every((x) => x.sim_status === 'idle' && x.active_run_id === null), 'every truck idle, no open route')

  // Everyone stays signed in, the apps see the reset data, and work goes on.
  const st = (await demo.call('/state', { token: adm })).json.data
  assert.equal(st.runs.length, 0)
  assert.deepEqual(st.settings.mapCenter, [14.512741, 121.069923], 'Hagonoy map centre kept')
  assert.equal((await demo.call('/state', { token: res })).status, 200)
  assert.equal((await demo.act(drv, 'run/start', {})).status, 200, 'the driver can start again')
  assert.equal((await demo.act(drv, 'collection/mark', { stopId: stop.id, status: 'collected' })).status, 200)

  // Not twice in a row by accident.
  assert.equal((await demo.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })).status, 429)
  mock.timers.tick(11_000)
  assert.equal((await demo.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })).status, 200, 'works again later')
})

test('production and Supabase/PostgreSQL settings always refuse, even with direct requests', async () => {
  const demo = servers.at(-1)
  const adm = await demo.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const tryReset = () => demo.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  const before = fileHash(DEMO)
  mock.timers.tick(11_000)
  for (const [k, v, why] of [
    ['NODE_ENV', 'production', /never available in production/],
    ['SUPABASE_URL', 'https://example.supabase.co', /Supabase\/PostgreSQL setting is present \(SUPABASE_URL\)/],
    ['DATABASE_URL', 'postgres://user:pw@db.example.com/postgres', /DATABASE_URL/],
    ['SUPABASE_SERVICE_ROLE_KEY', 'test-value', /SUPABASE_SERVICE_ROLE_KEY/],
  ]) {
    process.env[k] = v
    const r = await tryReset()
    assert.equal(r.status, 403, k)
    assert.match(r.json.error, why)
    if (k !== 'NODE_ENV') assert.ok(!JSON.stringify(r.json).includes(v), 'setting values are never shown')
    assert.equal((await demo.call('/admin/reset', { token: adm })).json.allowed, false)
    if (k === 'NODE_ENV') process.env.NODE_ENV = 'test'
    else delete process.env[k]
  }
  process.env.NODE_ENV = 'test'
  delete process.env.CLEANTRACK_DEMO_RESET
  assert.equal((await tryReset()).status, 403, 'switched off')
  process.env.CLEANTRACK_DEMO_RESET = 'true'
  assert.equal(fileHash(DEMO), before, 'nothing changed by the refused requests')
})

test('a copy without the demo mark, or a missing or wrong baseline, is refused', async () => {
  process.env.CLEANTRACK_DEMO_RESET = 'true'
  // Same data, but not marked as a demo copy.
  const unmarked = join(dir, 'unmarked.db')
  const src = new DatabaseSync(DEMO, { readOnly: true })
  src.exec(`VACUUM INTO '${unmarked}'`)
  src.close()
  const u = new DatabaseSync(unmarked)
  u.exec("DELETE FROM meta WHERE key='demo_database'")
  u.close()
  const s1 = await serve(unmarked)
  let adm = await s1.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  let r = await s1.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 403)
  assert.match(r.json.error, /not marked as a demo copy/)
  // Missing baseline.
  const s2 = await serve(DEMO, { baselinePath: join(dir, 'nope.db') })
  adm = await s2.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  r = await s2.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 403)
  assert.match(r.json.error, /starting point is missing/)
  // A "baseline" that is not one (e.g. the main database).
  const fake = join(dir, 'fake-baseline.db')
  copyFileSync(MAIN, fake)
  const s3 = await serve(DEMO, { baselinePath: fake })
  adm = await s3.login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  r = await s3.call('/admin/reset', { token: adm, body: { confirm: 'RESET DEMO DATA' } })
  assert.equal(r.status, 403)
  assert.match(r.json.error, /not a demo baseline/)
})

test('--save-baseline makes the demo copy\'s current data the new starting point', () => {
  const out = setup(['--save-baseline'])
  assert.equal(out.status, 0, out.stderr)
  const demo = new DatabaseSync(DEMO, { readOnly: true })
  const base = new DatabaseSync(BASE, { readOnly: true })
  assert.equal(rows(base, 'collection_runs'), rows(demo, 'collection_runs'))
  demo.close()
  base.close()
})
