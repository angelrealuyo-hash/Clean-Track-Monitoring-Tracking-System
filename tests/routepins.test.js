// Route cleanup and new map pins: old routes can be deleted without losing
// history; new route / stop / schedule IDs never reuse an ID that history
// still refers to; depots are placed by the office (no guessed location);
// pins can be moved or typed as latitude/longitude; the map centre is a
// setting (empty by default); a shared purok is a reminder, not a block; the
// simulated truck follows the new route.
// Run with: npm test   (temporary in-memory database; test clock)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

// Wednesday (collection day), 09:00 in Manila.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T01:00:00Z') })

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
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const login = async (role, identifier, password) => (await call('/auth/login', { body: { role, identifier, password } })).json.token
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })
const ok = async (p, what) => {
  const r = await p
  assert.equal(r.status, 200, `${what}: ${r.json?.error}`)
  return r.json.data
}
const rows = (sql) => JSON.stringify(db.raw.prepare(sql).all())

let adm, drv
const DEPOT = [14.111111, 121.222222] // test values only (not a real place)

test('old routes are deleted the safe way; history stays exactly as it was', async () => {
  adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  // History on the demo route: a run (left open, like the stale live run) and a route message.
  let s = await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', days: ['Wednesday'], startTime: '11:00 AM', endTime: '12:00 PM' }), 'schedule')
  const oldScheduleId = s.routes[0].schedules[0].id
  s = await ok(act(drv, 'run/start', {}), 'start run')
  assert.equal(s.runs[0].scheduleId, oldScheduleId, 'the run refers to its schedule')
  s = await ok(act(adm, 'broadcast/add', { zone: 'route:RT-01', subject: 'Route notice', message: 'A message for this route only.' }), 'route message')
  assert.ok(s.notifications.some((n) => n.routeId === 'RT-01'), 'a route message refers to RT-01')

  // The cleanup steps, as approved: end the open run, unassign, delete.
  await ok(act(adm, 'run/end', { truckId: 'TRK-01' }), 'end the open run')
  const historyBefore = ['SELECT * FROM collection_runs', 'SELECT * FROM collection_records', 'SELECT * FROM collection_feedback', 'SELECT * FROM reports', 'SELECT * FROM notifications', 'SELECT * FROM location_history', 'SELECT * FROM drivers', 'SELECT * FROM accounts'].map(rows)
  for (const r of (await call('/state', { token: adm })).json.data.residents.filter((x) => x.routeId)) await ok(act(adm, 'resident/assignRoute', { residentId: r.id, routeId: null }), 'clear resident route')
  await ok(act(adm, 'truck/assignRoute', { id: 'TRK-01', routeId: null }), 'unassign truck')
  s = await ok(act(adm, 'route/delete', { id: 'RT-01' }), 'delete route')
  assert.equal(s.routes.length, 0)
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM routes').get().n + db.raw.prepare('SELECT COUNT(*) n FROM route_stops').get().n + db.raw.prepare('SELECT COUNT(*) n FROM route_schedules').get().n, 0)
  const historyAfter = ['SELECT * FROM collection_runs', 'SELECT * FROM collection_records', 'SELECT * FROM collection_feedback', 'SELECT * FROM reports', 'SELECT * FROM notifications', 'SELECT * FROM location_history', 'SELECT * FROM drivers', 'SELECT * FROM accounts'].map(rows)
  assert.deepEqual(historyAfter, historyBefore, 'runs, records, feedback, reports, notifications, GPS history, drivers and accounts unchanged')
  const run = s.runs[0]
  assert.equal(run.routeId, 'RT-01')
  assert.ok(run.routeName && run.stops.length > 0, 'the run keeps its route name and its copy of the stops')
  assert.equal(s.trucks.length, 1, 'the truck stays')
  // Every app still opens with no routes.
  const res = await login('resident', '0917 555 0192', 'resident123')
  for (const t of [adm, drv, res]) assert.equal((await call('/state', { token: t })).status, 200)
  test.oldScheduleId = oldScheduleId
})

test('a new route needs its depot placed (no guessed location); typed coordinates are checked', async () => {
  const none = await act(adm, 'route/add', { name: 'Hagonoy Route A' })
  assert.equal(none.status, 400)
  assert.match(none.json.error, /Place the depot/)
  for (const bad of [[91, 121], [14, 181], ['14.1', '121.2'], [14], null]) assert.equal((await act(adm, 'route/add', { name: 'Hagonoy Route A', depot: bad })).status, 400, JSON.stringify(bad))
  const s = await ok(act(adm, 'route/add', { name: 'Hagonoy Route A', depot: [14.1111114, 121.2222224] }), 'add route')
  const route = s.routes[0]
  assert.deepEqual(route.stops.map((x) => x.coords), [DEPOT, DEPOT], 'start and end depot at the placed spot (6 decimals)')
})

test('new IDs never reuse an ID that history refers to (route, stops, schedules)', async () => {
  const s = (await call('/state', { token: adm })).json.data
  const route = s.routes[0]
  const historyStops = new Set(s.runs.flatMap((r) => r.stops.map((x) => x.id)))
  assert.notEqual(route.id, 'RT-01', 'RT-01 is still used by the old runs')
  assert.equal(route.id, 'RT-02')
  for (const stop of route.stops) assert.ok(!historyStops.has(stop.id), `${stop.id} is not an old stop ID`)
  const p = await ok(act(adm, 'route/addStop', { afterId: route.stops[0].id, name: 'Pickup One', purok: 'Purok 1', households: 20, coords: [14.112, 121.223] }), 'add stop')
  const added = p.routes[0].stops.find((x) => x.name === 'Pickup One')
  assert.ok(!historyStops.has(added.id), 'new pickup point ID is new')
  const sc = await ok(act(adm, 'route/addSchedule', { routeId: route.id, days: ['Wednesday'], startTime: '08:00 AM', endTime: '11:00 AM' }), 'schedule')
  assert.notEqual(sc.routes[0].schedules[0].id, test.oldScheduleId ?? 'SCH-01')
})

test('pins can be moved: pickup points, the start depot alone, or both depots together', async () => {
  let route = (await call('/state', { token: adm })).json.data.routes[0]
  const pickup = route.stops.find((x) => x.name === 'Pickup One')
  let s = await ok(act(adm, 'route/updateStop', { id: pickup.id, patch: { name: 'Pickup One', purok: 'Purok 1', households: 20 } }), 'name-only edit')
  assert.deepEqual(s.routes[0].stops.find((x) => x.id === pickup.id).coords, [14.112, 121.223], 'a name-only edit keeps the pin')
  s = await ok(act(adm, 'route/updateStop', { id: pickup.id, patch: { name: 'Pickup One', purok: 'Purok 1', households: 20, coords: [14.1134567891, 121.2245678912] } }), 'move pickup')
  assert.deepEqual(s.routes[0].stops.find((x) => x.id === pickup.id).coords, [14.113457, 121.224568])
  assert.equal((await act(adm, 'route/updateStop', { id: pickup.id, patch: { name: 'Pickup One', purok: 'Purok 1', households: 20, coords: [100, 121] } })).status, 400)

  route = s.routes[0]
  const [start, end] = [route.stops[0], route.stops.at(-1)]
  s = await ok(act(adm, 'route/updateStop', { id: start.id, patch: { name: start.name, coords: [14.1, 121.2] } }), 'move start depot alone')
  assert.deepEqual(s.routes[0].stops[0].coords, [14.1, 121.2])
  assert.deepEqual(s.routes[0].stops.at(-1).coords, DEPOT, 'end depot stays without the option')
  s = await ok(act(adm, 'route/updateStop', { id: start.id, patch: { name: start.name, coords: [14.105, 121.205] }, moveEndDepot: true }), 'move both depots')
  assert.deepEqual([s.routes[0].stops[0].coords, s.routes[0].stops.at(-1).coords], [[14.105, 121.205], [14.105, 121.205]])
  s = await ok(act(adm, 'route/updateStop', { id: end.id, patch: { name: end.name, coords: [14.106, 121.206] }, moveEndDepot: true }), 'move end depot')
  assert.deepEqual(s.routes[0].stops[0].coords, [14.105, 121.205], 'the option only works from the start depot')
  // Drivers and residents cannot move pins.
  assert.equal((await act(drv, 'route/updateStop', { id: pickup.id, patch: { name: 'X', coords: [1, 1] } })).status, 403)
})

test('a purok on two routes is allowed (a reminder on screen, never a block)', async () => {
  let s = await ok(act(adm, 'route/add', { name: 'Hagonoy Route B', depot: DEPOT }), 'second route')
  const b = s.routes.find((r) => r.name === 'Hagonoy Route B')
  s = await ok(act(adm, 'route/addStop', { afterId: b.stops[0].id, name: 'Shared Purok Corner', purok: 'Purok 1', households: 10, coords: [14.114, 121.225] }), 'same purok on route B')
  const stop = s.routes.find((r) => r.id === b.id).stops.find((x) => x.name === 'Shared Purok Corner')
  const a = s.routes.find((r) => r.name === 'Hagonoy Route A')
  const other = a.stops.find((x) => x.name === 'Pickup One')
  await ok(act(adm, 'route/updateStop', { id: other.id, patch: { name: other.name, purok: 'Purok 1', households: 30 } }), 'edit keeps the shared purok')
  await ok(act(adm, 'route/updateStop', { id: stop.id, patch: { name: stop.name, purok: 'Purok 2', households: 10 } }), 'move to another purok')
})

test('the map centre is a setting: empty by default, verified values only', async () => {
  let s = (await call('/state', { token: adm })).json.data
  assert.equal(s.settings.mapCenter ?? null, null, 'no built-in location')
  s = await ok(act(adm, 'settings/update', { mapCenter: [14.1234567, 121.7654321] }), 'set centre')
  assert.deepEqual(s.settings.mapCenter, [14.123457, 121.765432])
  for (const bad of [[95, 121], [14, 200], ['x', 'y'], [14]]) assert.equal((await act(adm, 'settings/update', { mapCenter: bad })).status, 400)
  s = await ok(act(adm, 'settings/update', { mapCenter: null }), 'clear centre')
  assert.equal(s.settings.mapCenter, null)
  const res = await login('resident', '0917 555 0192', 'resident123')
  assert.equal((await act(res, 'settings/update', { mapCenter: [1, 1] })).status, 403)
})

test('the simulated truck follows the new route, starting from its depot', async () => {
  const s = (await call('/state', { token: adm })).json.data
  const a = s.routes.find((r) => r.name === 'Hagonoy Route A')
  await ok(act(adm, 'truck/assignRoute', { id: 'TRK-01', routeId: a.id }), 'assign the new route')
  await ok(act(drv, 'run/start', {}), 'driver starts the new route')
  await ok(act(drv, 'sim/start', {}), 'simulated truck starts')
  const log = (await call('/admin/locations?truck=TRK-01', { token: adm })).json
  const last = log.entries[0] // newest first
  assert.deepEqual([last.lat, last.lng], a.stops[0].coords, 'starts at the new depot, not at an old demo point')
  mock.timers.tick(60_000)
  const d = (await call('/state', { token: drv })).json.data
  assert.equal(d.route?.id ?? d.trucks?.[0]?.routeId, a.id)
})
