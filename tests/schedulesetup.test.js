// Manual route and schedule setup: schedules can be deleted (checked by the
// server; past trips keep their records), a route without an active schedule
// has no collection days (no barangay-wide fallback), and routes can be
// removed and created again without touching trucks, people or history.
// Run with: npm test   (temporary in-memory database; test clock)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

const WED_0900 = Date.parse('2026-12-02T01:00:00Z') // Wednesday 09:00 Manila
const TUE_0900 = Date.parse('2026-12-01T01:00:00Z') // Tuesday 09:00 Manila
mock.timers.enable({ apis: ['Date'], now: WED_0900 })

let server, base, api, db
before(async () => {
  delete process.env.SMTP_HOST
  db = openDatabase(':memory:')
  api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  await new Promise((r) => (server = app.listen(0, r)))
  base = `http://localhost:${server.address().port}/api`
})
after(() => {
  api.close()
  server.close()
  mock.timers.reset()
})
const call = async (path, { token, body } = {}) => {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const login = async (role, identifier, password) => (await call('/auth/login', { body: { role, identifier, password } })).json.token
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })
const ok = async (p, what) => {
  const r = await p
  assert.equal(r.status, 200, `${what}: ${r.json?.error}`)
  return r.json.data
}
let adm, drv, res

test('delete a schedule: office only, checked by the server, not while its trip runs; history kept', async () => {
  adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  res = await login('resident', 'maria.santos@email.com', 'resident123')
  // A trip for the sample schedule (Wednesday morning).
  let s = await ok(act(drv, 'run/start', {}), 'start')
  const run = s.runs[0]
  assert.equal(run.scheduleId, 'SCH-DEMO')
  assert.equal((await act(drv, 'route/deleteSchedule', { id: 'SCH-DEMO' })).status, 403, 'drivers cannot')
  assert.equal((await act(res, 'route/deleteSchedule', { id: 'SCH-DEMO' })).status, 403, 'residents cannot')
  assert.equal((await act(adm, 'route/deleteSchedule', { id: 'SCH-99' })).status, 404)
  const busy = await act(adm, 'route/deleteSchedule', { id: 'SCH-DEMO' })
  assert.equal(busy.status, 409)
  assert.match(busy.json.error, /in progress/)
  await ok(act(adm, 'run/end', {}), 'end the trip')
  s = await ok(act(adm, 'route/deleteSchedule', { id: 'SCH-DEMO', routeId: 'RT-01' }), 'delete')
  assert.equal(s.routes[0].schedules.length, 0)
  assert.equal(s.runs.find((r) => r.id === run.id).scheduleId, 'SCH-DEMO', 'the past trip keeps its schedule link')
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM route_schedules WHERE id = 'SCH-DEMO'").get().n, 0, 'removed from the database')
})

test('no fallback: a route without an active schedule has no collection days', async () => {
  const s = (await call('/state', { token: adm })).json.data
  assert.equal(s.routes[0].schedules.length, 0)
  // Wednesday used to be a barangay-wide day; now nothing collects.
  const start = await act(drv, 'run/start', {})
  assert.equal(start.status, 409)
  assert.match(start.json.error, /has no collection schedule yet/)
  const answer = await act(res, 'feedback/submit', { willDispose: true })
  assert.equal(answer.status, 409)
  assert.match(answer.json.error, /no pickup days yet/)
  const susp = await act(adm, 'schedule/addException', { date: '2026-12-04', kind: 'suspended', reason: 'Test' })
  assert.equal(susp.status, 400, 'no route collects on Friday any more')
  assert.equal((await act(adm, 'schedule/update', { day: 'Monday', patch: { window: '07:00 AM - 11:00 AM' } })).status, 403, 'the weekly default schedule is gone')
  // An inactive schedule does not count either.
  let t = await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Tuesday', days: ['Tuesday'], startTime: '08:00 AM', endTime: '10:00 AM', active: false }), 'inactive')
  assert.equal((await act(drv, 'run/start', {})).status, 409)
  // Activated: only its own days.
  const id = t.routes[0].schedules[0].id
  t = await ok(act(adm, 'route/updateSchedule', { id, patch: { active: true } }), 'activate')
  assert.equal((await act(drv, 'run/start', {})).status, 409, 'Wednesday is not a Tuesday-schedule day')
  mock.timers.setTime(TUE_0900)
  await ok(act(drv, 'run/start', {}), 'Tuesday trip')
  await ok(act(adm, 'run/end', {}), 'end')
  mock.timers.setTime(WED_0900)
})

test('routes can be removed and created again; trucks, people, settings and history stay; IDs never repeat', async () => {
  const before = (await call('/state', { token: adm })).json.data
  const keep = ['accounts', 'drivers', 'residents', 'collection_runs', 'reports', 'notifications', 'location_history']
  const counts = () => Object.fromEntries(keep.map((t) => [t, db.raw.prepare(`SELECT COUNT(*) n FROM "${t}"`).get().n]))
  const c0 = counts()
  await ok(act(adm, 'settings/update', { mapCenter: [14.512742, 121.069922] }), 'map centre')
  // Cleanup as approved: unassign, then delete.
  for (const r of before.residents.filter((x) => x.routeId)) await ok(act(adm, 'resident/assignRoute', { residentId: r.id, routeId: null }), 'resident')
  await ok(act(adm, 'truck/assignRoute', { id: 'TRK-01', routeId: null }), 'unassign')
  let s = await ok(act(adm, 'route/delete', { id: 'RT-01' }), 'delete route')
  assert.equal(s.routes.length, 0)
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM route_stops').get().n + db.raw.prepare('SELECT COUNT(*) n FROM route_schedules').get().n, 0)
  assert.deepEqual(counts(), c0, 'accounts, drivers, residents and history unchanged')
  assert.equal(s.trucks.length, before.trucks.length, 'trucks stay')
  assert.deepEqual(s.settings.mapCenter, [14.512742, 121.069922], 'map centre stays')

  // Manual setup: route with a placed depot, a pickup point, a truck, a schedule.
  s = await ok(act(adm, 'route/add', { name: 'Hagonoy Test Route', depot: [14.1, 121.1] }), 'route')
  const route = s.routes[0]
  assert.notEqual(route.id, 'RT-01', 'a new route ID')
  s = await ok(act(adm, 'route/addStop', { afterId: route.stops[0].id, name: 'Test Corner', purok: 'Purok 1', households: 15, coords: [14.101, 121.101] }), 'pickup')
  s = await ok(act(adm, 'truck/assignRoute', { id: 'TRK-01', routeId: route.id }), 'truck')
  s = await ok(act(adm, 'route/addSchedule', { routeId: route.id, label: 'Morning', days: ['Monday', 'Wednesday', 'Friday'], startTime: '05:00 AM', endTime: '07:00 AM' }), 'schedule')
  const sched = s.routes[0].schedules[0]
  assert.notEqual(sched.id, 'SCH-DEMO')
  assert.ok(Number(sched.id.split('-')[1]) >= 2, 'schedule numbers keep counting up')
  // Edit, then saved and read back after a reload of the data.
  await ok(act(adm, 'route/updateSchedule', { id: sched.id, patch: { startTime: '04:30 AM' } }), 'edit')
  const reloaded = (await call('/state', { token: drv })).json.data
  assert.equal(reloaded.route.id, route.id)
  assert.equal(reloaded.route.schedules[0].startTime, '04:30 AM')
  await ok(act(drv, 'run/start', {}), 'the driver can start on a collection day of the new schedule')
})
