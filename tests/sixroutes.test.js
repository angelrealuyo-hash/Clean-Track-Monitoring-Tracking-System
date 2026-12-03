// Phase 5.4: the six-route demo fixture (server/demoSixRoutes.js) and the
// assignment rules it relies on. Route names other than M.L.Q. and Capistrano,
// all collection days, plates and drivers are DEMO data, not barangay records.
// Uses temporary in-memory databases. Run with: npm test
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { SIX_ROUTE_DEMO, applySixRouteDemo, sixRouteRefusal } from '../server/demoSixRoutes.js'
import { collectionsOn, hasNoSchedule, routeById, truckOfRoute } from '../src/store/fleet.js'
import { manilaMoment } from '../src/utils/format.js'

const WED = '2026-12-02' // a demo collection day, not a holiday
const TUE = '2026-12-01'
mock.timers.enable({ apis: ['Date'], now: manilaMoment(WED, '09:00') })

const ADMIN = { role: 'admin', refId: 'ADMIN', name: 'Office' }
async function fresh() {
  delete process.env.SMTP_HOST
  const api = await createApi({ db: openDatabase(':memory:'), tickMs: 0 })
  return api
}
// The parts of the data that must be identical every time (no timestamps).
const layout = (s) => ({
  routes: s.routes.map((r) => ({ id: r.id, name: r.name, stops: r.stops.map((x) => [x.id, x.name, x.purok]), schedules: (r.schedules ?? []).map((x) => [x.id, x.label, x.days.join(','), x.startTime, x.endTime, x.active]) })),
  trucks: s.trucks.map((t) => [t.id, t.plateNumber, t.routeId, t.driverId, t.status]),
  drivers: s.drivers.map((d) => [d.id, d.name, d.truckId, d.shift, d.active]),
  residents: s.residents.map((r) => [r.id, r.routeId]),
})

test('six routes, each with its own truck and a driver on duty', async () => {
  const api = await fresh()
  const counts = await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  const s = api.service.state
  assert.deepEqual(counts, { routes: 6, trucks: 6, schedules: 5 })
  assert.deepEqual(s.routes.map((r) => r.name), ['Barangay Collection Route (demo)', ...SIX_ROUTE_DEMO.routes.map((r) => r.name)])
  const routeIds = s.trucks.map((t) => t.routeId)
  assert.equal(new Set(routeIds).size, 6, 'every truck has a different route')
  assert.ok(s.routes.every((r) => truckOfRoute(s, r.id)), 'every route has a truck')
  for (const t of s.trucks) {
    const d = s.drivers.find((x) => x.id === t.driverId)
    assert.ok(d && d.truckId === t.id && d.active, `${t.id} has an active driver from its own roster`)
  }
  // Only M.L.Q. and Capistrano (and the demo route) have schedules; the rest have none.
  const byName = Object.fromEntries(s.routes.map((r) => [r.name, r]))
  for (const name of ['M.L.Q.', 'Capistrano']) {
    const times = collectionsOn(s, byName[name], WED).map((c) => c.startTime)
    assert.deepEqual(times, ['04:00 AM', '08:00 PM'], `${name}: before 5:00 AM and 8:00 PM, in time order`)
    assert.ok(byName[name].schedules.every((x) => x.label.includes('demo days')), 'unconfirmed days are labelled')
    assert.deepEqual(collectionsOn(s, byName[name], TUE), [], 'no collection on a non-demo day')
  }
  for (const r of s.routes.slice(3)) {
    assert.ok(hasNoSchedule(r), `${r.name} has no schedule (days not confirmed)`)
    assert.deepEqual(r.stops.map((x) => x.purok), ['Depot', 'Depot'], `${r.name}: no invented pickup points`)
  }
  assert.equal(s.residents[0].routeId, 'RT-01', 'the demo resident chose the demo route')
  await api.close()
})

test('the six-route demo is the same every time it is built', async () => {
  const a = await fresh()
  const b = await fresh()
  await applySixRouteDemo(a.service, { dialect: a.db.dialect })
  await applySixRouteDemo(b.service, { dialect: b.db.dialect })
  assert.deepEqual(layout(a.service.state), layout(b.service.state))
  await a.close()
  await b.close()
})

test('the six-route demo refuses anything but a new demo database', async () => {
  const api = await fresh()
  await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  await assert.rejects(() => applySixRouteDemo(api.service, { dialect: api.db.dialect }), /freshly seeded/)
  const seed = { routes: [{ id: 'RT-01' }], trucks: [{ id: 'TRK-01' }], runs: [] }
  assert.equal(sixRouteRefusal(seed, { dialect: 'sqlite' }), null)
  assert.match(sixRouteRefusal(seed, { dialect: 'postgres' }), /PostgreSQL/)
  assert.equal(sixRouteRefusal(seed, { dialect: 'postgres', disposable: true }), null)
  // Imported-style data (several routes and trucks) is always refused.
  assert.match(sixRouteRefusal({ routes: [{ id: 'RT-09' }, { id: 'RT-10' }], trucks: [{ id: 'TRK-01' }, { id: 'TRK-02' }], runs: [] }, { dialect: 'sqlite' }), /freshly seeded/)
  const before = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    assert.match(sixRouteRefusal(seed, { dialect: 'sqlite' }), /production/)
  } finally {
    if (before === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = before
  }
  await api.close()
})

test('assignment rules: one truck per route, valid drivers, routes and schedules', async () => {
  const api = await fresh()
  await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  const run = (type, payload, user = ADMIN) => api.service.perform(user, { type, payload })
  const status = (p) => p.then(() => 200, (e) => e.status ?? 500)
  assert.equal(await status(run('truck/assignRoute', { id: 'TRK-03', routeId: 'RT-02' })), 409, 'a route already has a truck')
  assert.equal(await status(run('truck/assignRoute', { id: 'TRK-03', routeId: 'RT-99' })), 404, 'unknown route')
  assert.equal(await status(run('truck/assignDriver', { truckId: 'TRK-03', driverId: 'DRV-99' })), 400, 'unknown driver')
  const other = api.service.state.drivers.find((d) => d.truckId === 'TRK-02')
  assert.equal(await status(run('truck/assignDriver', { truckId: 'TRK-03', driverId: other.id })), 409, 'driver not on this truck roster')
  assert.equal(await status(run('route/addSchedule', { routeId: 'RT-99', days: ['Monday'], startTime: '06:00 AM' })), 404, 'schedule needs a real route')
  assert.equal(await status(run('route/addSchedule', { routeId: 'RT-02', days: ['Monday'], startTime: '04:00 AM' })), 409, 'same route, day and start time')
  assert.equal(await status(run('route/delete', { id: 'RT-02' })), 409, 'a route with a truck cannot be deleted')
  assert.equal(await status(run('resident/update', { id: 'RES-402', patch: { routeId: 'RT-99' } }, { role: 'resident', refId: 'RES-402' })), 404, 'resident route must exist')
  // The database refuses a second truck on one route even without the policy check.
  await assert.rejects(() => api.db.run("UPDATE trucks SET route_id = 'RT-02' WHERE id = 'TRK-03'"))
  await api.close()
})

test('residents choose any route; a purok that differs from the route is allowed (not blocked)', async () => {
  const api = await fresh()
  await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  const resident = { role: 'resident', refId: 'RES-402', name: 'Demo' }
  await api.service.perform(resident, { type: 'resident/update', payload: { id: 'RES-402', patch: { routeId: 'RT-05' } } })
  assert.equal(api.service.state.residents[0].routeId, 'RT-05')
  await api.service.perform(resident, { type: 'resident/update', payload: { id: 'RES-402', patch: { routeId: null } } })
  assert.equal(api.service.state.residents[0].routeId, null, 'a resident may clear their route')
  await api.close()
})

test('inactive schedules are not collection times; a route with none active has no collection days', async () => {
  const api = await fresh()
  await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  const mlq = () => routeById(api.service.state, 'RT-02')
  const [early, evening] = mlq().schedules
  await api.service.perform(ADMIN, { type: 'route/updateSchedule', payload: { id: early.id, patch: { active: false } } })
  assert.deepEqual(collectionsOn(api.service.state, mlq(), WED).map((c) => c.startTime), ['08:00 PM'])
  await api.service.perform(ADMIN, { type: 'route/updateSchedule', payload: { id: evening.id, patch: { active: false } } })
  assert.ok(hasNoSchedule(mlq()))
  await api.close()
})

test("a trip is 'special' only when it is not one of the route's own collection days", async () => {
  const api = await fresh()
  const run = (type, payload) => api.service.perform(ADMIN, { type, payload })
  const tripOn = (date) => api.service.state.runs.find((r) => r.date === date)
  // Wednesday: a day of RT-01's schedule -> a regular trip.
  mock.timers.setTime(manilaMoment(WED, '07:00'))
  await run('run/start', { truckId: 'TRK-01' })
  assert.equal(tripOn(WED).special, false)
  await run('run/end', { truckId: 'TRK-01' })
  // Tuesday without a Tuesday schedule -> an office-recorded special trip.
  mock.timers.setTime(manilaMoment(TUE, '07:00'))
  await run('run/start', { truckId: 'TRK-01' })
  assert.equal(tripOn(TUE).special, true)
  await run('run/end', { truckId: 'TRK-01' })
  // The route's own Thursday schedule makes Thursday a regular day (the old rule used Mon/Wed/Fri for every route).
  await run('route/addSchedule', { routeId: 'RT-01', label: 'Test', days: ['Thursday'], startTime: '07:00 AM' })
  mock.timers.setTime(manilaMoment('2026-12-03', '07:30'))
  await run('run/start', { truckId: 'TRK-01' })
  assert.equal(tripOn('2026-12-03').special, false)
  await run('run/end', { truckId: 'TRK-01' })
  mock.timers.setTime(manilaMoment(WED, '09:00'))
  await api.close()
})

test('the resident view lists each route with the puroks of its pickup points; a different purok is only a warning', async () => {
  const { viewFor, routeMissesPurok } = await import('../src/store/view.js')
  const api = await fresh()
  await applySixRouteDemo(api.service, { dialect: api.db.dialect })
  const view = viewFor(api.service.state, { role: 'resident', refId: 'RES-402' })
  const rt1 = view.routeOptions.find((r) => r.id === 'RT-01')
  assert.deepEqual(rt1.puroks, ['Purok 1', 'Purok 2', 'Purok 3', 'Purok 4', 'Purok 5', 'Purok 6'])
  assert.ok(view.routeOptions.filter((r) => r.id !== 'RT-01').every((r) => r.puroks.length === 0), 'no pickup points on the new routes')
  assert.ok(view.routeOptions.every((r) => !('stops' in r)), 'no stop details are sent')
  assert.equal(routeMissesPurok(rt1, 'Purok 2'), false)
  assert.equal(routeMissesPurok({ puroks: ['Purok 1'] }, 'Purok 2'), true, 'different purok: warn')
  assert.equal(routeMissesPurok({ puroks: [] }, 'Purok 2'), false, 'no pickup points yet: nothing to compare')
  assert.equal(routeMissesPurok(undefined, 'Purok 2'), false)
  await api.close()
})

test('driver and resident IDs are never reissued, even after every record was deleted', async () => {
  const api = await fresh()
  const run = (type, payload) => api.service.perform(ADMIN, { type, payload })
  // Existing data: the next ID follows the highest one in use (unchanged behaviour), and is now remembered.
  await run('truck/add', { id: 'TRK-02', plateNumber: 'DEMO 002', type: 'Mini Compactor', model: '', capacityTons: 4, fuel: 'Diesel Euro-4', status: 'active' })
  await run('driver/add', { name: 'Demo Driver Three', phone: '0917 555 0170', license: 'Professional', shift: 'morning', truckId: 'TRK-02' })
  const added = api.service.state.drivers.find((d) => d.name === 'Demo Driver Three')
  assert.equal(added.id, 'DRV-03')
  assert.equal(api.service.state.idCounters.DRV, 3)
  // A data cleanup first records the highest IDs ever issued (older data, like the seeded RES-402, has no counter yet)...
  const counters = { ...api.service.state.idCounters, DRV: 3, RES: 402 }
  await api.db.run("UPDATE settings SET value_json = ? WHERE key = 'idCounters'", [JSON.stringify(counters)])
  // ...then removes every driver and resident straight from the database.
  await api.db.run("DELETE FROM accounts WHERE role IN ('driver', 'resident')")
  await api.db.run('UPDATE trucks SET driver_id = NULL')
  await api.db.run('DELETE FROM drivers')
  await api.db.run('DELETE FROM residents')
  await api.db.run('DELETE FROM reports')
  await api.db.run('DELETE FROM report_history')
  await api.db.run('DELETE FROM notifications')
  await api.service.replaceFromDatabase((d) => d)
  assert.equal(api.service.state.drivers.length, 0)
  assert.equal(api.service.state.residents.length, 0)
  await run('driver/add', { name: 'New Driver One', phone: '0917 555 0171', license: 'Professional', shift: 'morning', truckId: 'TRK-01' })
  const fresh1 = api.service.state.drivers[0]
  assert.notEqual(fresh1.id, 'DRV-01', 'a deleted driver ID is not reissued')
  assert.equal(fresh1.id, 'DRV-04')
  const user = await api.service.register({ name: 'New Resident', phone: '0918 555 0101', street: 'Lot 1 Demo St', purok: 'Purok 1', password: 'demo-pass-1' })
  assert.ok(Number(user.refId.split('-')[1]) > 402, `resident ${user.refId} is above the deleted RES-402`)
  assert.equal(api.service.state.idCounters.RES, Number(user.refId.split('-')[1]))
  await api.close()
})
