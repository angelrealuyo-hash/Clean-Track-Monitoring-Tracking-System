// Phase B: collection days come from each route's own schedules (a route with
// no schedules follows the barangay-wide Mon/Wed/Fri); drivers' trips pick
// their schedule slot; the office's screens act on the truck they view.
// Route names and times are TEST FIXTURES, not barangay data.
// Run with: npm test   (uses a temporary in-memory database)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { collectionsOn, routeDaysLabel, isRouteCollectionDate, anyRouteCollects } from '../src/store/fleet.js'
import { forViewingTruck } from '../src/store/viewingTruck.js'
import { createInitialData } from '../src/store/initialData.js'
import { dataReducer } from '../src/store/dataReducer.js'
import { manilaMoment } from '../src/utils/format.js'

const TUE_0430 = manilaMoment('2026-12-01', '04:30') // Tuesday (not a barangay-wide day)
const WED_0900 = manilaMoment('2026-12-02', '09:00')
mock.timers.enable({ apis: ['Date'], now: WED_0900 })

let server, base, api
before(async () => {
  delete process.env.SMTP_HOST
  api = await createApi({ db: openDatabase(':memory:'), tickMs: 0 })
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
const login = async (role, identifier, password) => (await call('/auth/login', { body: { role, identifier, password } })).json?.token
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })
const ok = async (promise, label) => {
  const r = await promise
  assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`)
  return r.json.data
}

test('a route without schedules follows the barangay-wide days; with schedules, its own', () => {
  const s = createInitialData()
  const rt = s.routes[0]
  assert.deepEqual(collectionsOn(s, rt, '2026-12-02').map((c) => c.window), ['06:00 AM - 10:00 AM'], 'Wednesday: default window')
  assert.deepEqual(collectionsOn(s, rt, '2026-12-01'), [], 'Tuesday: none')
  assert.equal(routeDaysLabel(rt), 'Monday, Wednesday and Friday')
  const own = { ...rt, schedules: [
    { id: 'SCH-01', label: 'Evening', days: ['Tuesday'], startTime: '08:00 PM', endTime: null, active: true },
    { id: 'SCH-02', label: 'Early Morning', days: ['Tuesday', 'Saturday'], startTime: '04:00 AM', endTime: '06:00 AM', active: true },
    { id: 'SCH-03', label: 'Old', days: ['Wednesday'], startTime: '07:00 AM', endTime: null, active: false },
  ] }
  assert.deepEqual(collectionsOn(s, own, '2026-12-01').map((c) => [c.scheduleId, c.window]), [['SCH-02', '04:00 AM - 06:00 AM'], ['SCH-01', 'From 08:00 PM']])
  assert.equal(isRouteCollectionDate(s, own, '2026-12-02'), false, 'inactive schedules do not count; no fallback once a route has schedules')
  assert.equal(routeDaysLabel(own), 'Tuesday and Saturday')
  assert.equal(anyRouteCollects({ ...s, routes: [own] }, '2026-12-05'), true)
  assert.equal(anyRouteCollects({ ...s, routes: [own] }, '2026-12-03'), false)
})

test("the office's screens act on the truck they view", () => {
  let s = createInitialData()
  s = dataReducer(s, { type: 'truck/add', payload: { id: 'TRK-02', plateNumber: 'X 1', type: 'Mini Compactor', capacityTons: 5, fuel: 'Diesel', status: 'active' } })
  const viewing = { ...s, truck: s.trucks[1], route: { id: 'RT-09' } }
  assert.equal(forViewingTruck({ type: 'sim/start', payload: {} }, viewing).payload.truckId, 'TRK-02')
  assert.equal(forViewingTruck({ type: 'run/end' }, viewing).payload.truckId, 'TRK-02')
  assert.equal(forViewingTruck({ type: 'run/start', payload: { truckId: 'TRK-01' } }, viewing).payload.truckId, 'TRK-01', 'a named truck is kept')
  assert.equal(forViewingTruck({ type: 'crew/add', payload: { name: 'A' } }, viewing).payload.truckId, 'TRK-02', 'new people join the viewed truck')
  assert.equal(forViewingTruck({ type: 'route/update', payload: { name: 'x' } }, viewing).payload.routeId, 'RT-09')
  // Giving someone from another truck a shift on the viewed truck moves them; renaming does not.
  const moved = forViewingTruck({ type: 'driver/update', payload: { id: 'DRV-01', patch: { shift: 'morning' } } }, viewing)
  assert.equal(moved.payload.patch.truckId, 'TRK-02')
  assert.equal(forViewingTruck({ type: 'driver/update', payload: { id: 'DRV-01', patch: { name: 'New Name' } } }, viewing).payload.patch.truckId, undefined)
  assert.equal(forViewingTruck({ type: 'report/update', payload: { id: 'R' } }, viewing).payload.truckId, undefined, 'other actions untouched')
})

test("drivers start trips on their route's own days; the schedule slot is picked for them", async () => {
  const adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  // A route with no active schedule has no collection days (no fallback).
  await ok(act(adm, 'route/deleteSchedule', { id: 'SCH-DEMO' }), 'remove the sample schedule')
  mock.timers.setTime(WED_0900)
  const noSchedule = await act(drv, 'run/start', {})
  assert.equal(noSchedule.status, 409)
  assert.match(noSchedule.json.error, /has no collection schedule yet/)
  // RT-01 (TRK-01) gets its own schedules: Tuesday early morning and evening.
  await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Early Morning', days: ['Tuesday'], startTime: '04:00 AM' }), 'early')
  await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Evening', days: ['Tuesday'], startTime: '08:00 PM' }), 'evening')

  // Wednesday is not one of RT-01's days.
  mock.timers.setTime(WED_0900)
  const wed = await act(drv, 'run/start', {})
  assert.equal(wed.status, 409)
  assert.match(wed.json.error, /collects on Tuesday/)

  // Tuesday 04:30 Manila: allowed, and the first free slot (Early Morning) is used.
  mock.timers.setTime(TUE_0430)
  let s = await ok(act(drv, 'run/start', {}), 'Tuesday trip')
  const first = s.runs.find((r) => r.date === '2026-12-01')
  assert.equal(first.scheduleId, 'SCH-01')
  await ok(act(adm, 'run/end', {}), 'end')
  s = await ok(act(drv, 'run/start', {}), 'second Tuesday trip')
  assert.deepEqual(s.runs.filter((r) => r.date === '2026-12-01').map((r) => r.scheduleId).sort(), ['SCH-01', 'SCH-02'], 'then the Evening slot')
  await ok(act(adm, 'run/end', {}), 'end')
  const none = await act(drv, 'run/start', {})
  assert.equal(none.status, 409)
  assert.match(none.json.error, /already has a trip/)
})

test("pickup answers follow the resident's route days; suspensions need a day some route collects", async () => {
  const adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const res = (await call('/auth/register', { body: { name: 'Lina Cruz', phone: '0918 300 4001', street: 'Lot 2 Test St', purok: 'Purok 1', password: 'lina123' } })).json.token
  const me = (await call('/state', { token: res })).json.data.residents[0]
  await ok(act(res, 'resident/update', { id: me.id, patch: { routeId: 'RT-01' } }), 'choose RT-01')
  mock.timers.setTime(WED_0900)
  assert.equal((await act(res, 'feedback/submit', { willDispose: true })).status, 409, 'not one of RT-01 days')
  mock.timers.setTime(TUE_0430)
  await ok(act(res, 'feedback/submit', { willDispose: true }), 'Tuesday is')

  // Suspension dates: Tuesday 8 Dec (RT-01 collects) yes; Thursday 3 Dec (no route) no.
  await ok(act(adm, 'schedule/addException', { date: '2026-12-08', kind: 'suspended', reason: 'Test suspension' }), 'Tuesday suspension')
  const thu = await act(adm, 'schedule/addException', { date: '2026-12-03', kind: 'suspended', reason: 'Test' })
  assert.equal(thu.status, 400)
  assert.match(thu.json.error, /No route collects/)
})
