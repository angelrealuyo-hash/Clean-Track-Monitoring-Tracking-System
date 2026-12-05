// Phase A (backend): route schedules, residents' chosen routes, trips linked to
// a schedule, and route links on reports, answers and messages.
// Route names and times below are TEST FIXTURES, not barangay data.
// Run with: npm test   (uses a temporary database file)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { findSchedule, routeOfResident, routeRecords, scheduleStartMoment, schedulesOnDate, truckForResident, withoutLegacy } from '../src/store/fleet.js'
import { manilaMoment } from '../src/utils/format.js'

// Wednesday 2 Dec 2026 (a collection day; not a holiday), Manila time.
const WED_0430 = manilaMoment('2026-12-02', '04:30')
const WED_2030 = manilaMoment('2026-12-02', '20:30')
const THU_0430 = manilaMoment('2026-12-03', '04:30')
mock.timers.enable({ apis: ['Date'], now: WED_0430 })

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-sched-'))
const dbPath = join(dir, 'test.db')
let server, base, api, db
async function startServer() {
  db = openDatabase(dbPath)
  api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  await new Promise((r) => (server = app.listen(0, r)))
  base = `http://localhost:${server.address().port}/api`
}
async function stopServer() {
  api.close()
  await new Promise((r) => server.close(r))
  db.close()
}
before(async () => {
  delete process.env.SMTP_HOST
  await startServer()
  // These tests build the schedules themselves: start from a route with none
  // (a new test database's demo route comes with a sample schedule).
  const token = (await call('/auth/login', { body: { role: 'admin', identifier: 'admin@cleantrack.gov', password: 'SuperAdmin#2025' } })).json.token
  assert.equal((await call('/actions', { token, body: { type: 'route/deleteSchedule', payload: { id: 'SCH-DEMO' } } })).status, 200)
})
after(async () => {
  await stopServer()
  rmSync(dir, { recursive: true, force: true })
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
const admin = () => login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
const driver = () => login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })
const ok = async (promise, label) => {
  const r = await promise
  assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`)
  return r.json.data
}
const state = async (token) => (await call('/state', { token })).json.data
const route = (s, id) => s.routes.find((r) => r.id === id)

const ids = {}

test('one route with one schedule; a second route with different days', async () => {
  const adm = await admin()
  let s = await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Early Morning', days: ['Wednesday', 'Monday'], startTime: '04:00 AM' }), 'add')
  const early = route(s, 'RT-01').schedules[0]
  assert.deepEqual({ ...early, createdAt: undefined }, {
    id: 'SCH-01',
    label: 'Early Morning',
    days: ['Monday', 'Wednesday'], // calendar order
    startTime: '04:00 AM',
    endTime: null,
    active: true,
    createdAt: undefined,
  })
  ids.early = early.id

  s = await ok(act(adm, 'route/add', { name: 'Test Route Two' }), 'route 2')
  const rt2 = s.routes.find((r) => r.name === 'Test Route Two')
  ids.rt2 = rt2.id
  s = await ok(act(adm, 'route/addSchedule', { routeId: rt2.id, label: 'Morning', days: ['Tuesday', 'Thursday'], startTime: '06:00 AM', endTime: '09:00 AM' }), 'route 2 schedule')
  ids.rt2Sched = route(s, rt2.id).schedules[0].id
  // Different days per route, read for a given Manila date.
  assert.deepEqual(schedulesOnDate(route(s, 'RT-01'), '2026-12-02').map((x) => x.id), [ids.early], 'RT-01 on Wednesday')
  assert.deepEqual(schedulesOnDate(route(s, rt2.id), '2026-12-02'), [], 'route 2 has no Wednesday collection')
  assert.deepEqual(schedulesOnDate(route(s, rt2.id), '2026-12-03').map((x) => x.id), [ids.rt2Sched], 'route 2 on Thursday')
})

test('one route with several schedules: early morning and evening on the same days', async () => {
  const adm = await admin()
  const s = await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Evening', days: ['Monday', 'Wednesday'], startTime: '08:00 PM' }), 'evening')
  const evening = route(s, 'RT-01').schedules.find((x) => x.label === 'Evening')
  ids.evening = evening.id
  assert.notEqual(ids.evening, ids.early)
  assert.deepEqual(schedulesOnDate(route(s, 'RT-01'), '2026-12-02').map((x) => x.label), ['Early Morning', 'Evening'], 'earliest first')
  // Start moments are Manila times on the Manila date.
  assert.equal(scheduleStartMoment(evening, '2026-12-02'), Date.parse('2026-12-02T12:00:00Z'))
  assert.equal(scheduleStartMoment(route(s, 'RT-01').schedules[0], '2026-12-02'), Date.parse('2026-12-01T20:00:00Z'))
})

test('schedule validation: invalid input, unknown references, another route, clashes', async () => {
  const adm = await admin()
  const add = (p) => act(adm, 'route/addSchedule', { routeId: 'RT-01', days: ['Friday'], startTime: '10:00 AM', ...p })
  assert.equal((await add({ routeId: 'RT-99' })).status, 404, 'unknown route')
  assert.equal((await add({ days: [] })).status, 400, 'no days')
  assert.equal((await add({ days: ['Funday'] })).status, 400, 'bad day')
  assert.equal((await add({ startTime: undefined })).status, 400, 'start time required')
  for (const t of ['4:00 AM', '13:00 PM', '04:60 AM', '0400', 'noon']) assert.equal((await add({ startTime: t })).status, 400, `time ${t}`)
  assert.equal((await add({ endTime: '10:00 AM' })).status, 400, 'end = start')
  const clash = await add({ days: ['Wednesday'], startTime: '04:00 AM' })
  assert.equal(clash.status, 409, 'same start time on the same day')
  assert.match(clash.json.error, /already has a 04:00 AM collection on Wednesday/)
  // Overlapping windows are refused too, not only the same start time
  // (route 2 has Tuesday/Thursday 06:00 AM - 09:00 AM).
  const inside = await add({ routeId: ids.rt2, days: ['Tuesday'], startTime: '08:00 AM' })
  assert.equal(inside.status, 409, 'a start inside another window')
  assert.match(inside.json.error, /overlaps .*06:00 AM - 09:00 AM collection on Tuesday/)
  assert.equal((await add({ routeId: ids.rt2, days: ['Thursday'], startTime: '05:00 AM', endTime: '07:00 AM' })).status, 409, 'windows overlap')
  assert.equal((await add({ routeId: ids.rt2, days: ['Wednesday'], startTime: '08:00 AM' })).status, 200, 'other days do not clash')
  const after = await add({ routeId: ids.rt2, days: ['Tuesday'], startTime: '09:00 AM', endTime: '10:00 AM' })
  assert.equal(after.status, 200, 'a window that starts when the other ends is allowed')
  for (const x of route(after.json.data, ids.rt2).schedules.filter((x) => x.id !== ids.rt2Sched)) await ok(act(adm, 'route/deleteSchedule', { id: x.id, routeId: ids.rt2 }), 'clean up')

  assert.equal((await act(adm, 'route/updateSchedule', { id: 'SCH-99', patch: { label: 'x' } })).status, 404, 'unknown schedule')
  const other = await act(adm, 'route/updateSchedule', { id: ids.early, routeId: ids.rt2, patch: { label: 'x' } })
  assert.equal(other.status, 409, 'schedule belongs to another route')
  assert.match(other.json.error, /belongs to/)
  const drv = await driver()
  assert.equal((await act(drv, 'route/addSchedule', { routeId: 'RT-01', days: ['Friday'], startTime: '10:00 AM' })).status, 403, 'office only')
})

test('update, deactivate and reactivate a schedule; it stays on its route', async () => {
  const adm = await admin()
  let s = await ok(act(adm, 'route/updateSchedule', { id: ids.rt2Sched, routeId: ids.rt2, patch: { endTime: '', label: 'Morning run' } }), 'update')
  let x = findSchedule(s, ids.rt2Sched)
  assert.equal(x.route.id, ids.rt2)
  assert.equal(x.schedule.endTime, null)
  assert.equal(x.schedule.label, 'Morning run')
  assert.deepEqual(x.schedule.days, ['Tuesday', 'Thursday'], 'fields not sent stay')
  s = await ok(act(adm, 'route/updateSchedule', { id: ids.rt2Sched, patch: { active: false } }), 'deactivate')
  assert.equal(findSchedule(s, ids.rt2Sched).schedule.active, false)
  assert.deepEqual(schedulesOnDate(route(s, ids.rt2), '2026-12-03'), [], 'inactive schedules are not used')
  s = await ok(act(adm, 'route/updateSchedule', { id: ids.rt2Sched, patch: { active: true } }), 'reactivate')
  assert.equal(findSchedule(s, ids.rt2Sched).schedule.active, true)
})

test('residents: choose an existing route; unknown routes refused; others stay unassigned', async () => {
  const adm = await admin()
  const reg = async (name, phone, purok) => (await call('/auth/register', { body: { name, phone, street: 'Lot 1 Test St', purok, password: 'secret1' } })).json.token
  const ana = await reg('Ana Cruz', '0918 100 2001', 'Purok 1')
  const ben = await reg('Ben Reyes', '0918 100 2002', 'Purok 3')
  let s = await state(adm)
  const anaId = s.residents.find((r) => r.name === 'Ana Cruz').id
  const benId = s.residents.find((r) => r.name === 'Ben Reyes').id
  assert.ok(s.residents.every((r) => r.routeId === null), 'nobody has a route until they choose one')

  // The resident sees the routes to choose from (names only) and picks one.
  const view = await state(ana)
  assert.deepEqual(view.routeOptions.map((r) => r.id), ['RT-01', ids.rt2])
  assert.ok(view.routeOptions.every((r) => !('stops' in r)))
  assert.equal((await act(ana, 'resident/update', { id: anaId, patch: { routeId: 'RT-77' } })).status, 404, 'unknown route')
  await ok(act(ana, 'resident/update', { id: anaId, patch: { routeId: 'RT-01' } }), 'ana chooses RT-01')
  assert.equal((await act(ana, 'resident/update', { id: benId, patch: { routeId: 'RT-01' } })).status, 403, 'only their own profile')

  // The office can assign or clear a route; unknown routes are refused.
  assert.equal((await act(adm, 'resident/assignRoute', { residentId: benId, routeId: 'RT-77' })).status, 404)
  assert.equal((await act(adm, 'resident/assignRoute', { residentId: 'RES-999', routeId: 'RT-01' })).status, 404)
  assert.equal((await act(ben, 'resident/assignRoute', { residentId: benId, routeId: 'RT-01' })).status, 403, 'office only')

  s = await state(adm)
  const anaRec = s.residents.find((r) => r.id === anaId)
  assert.equal(anaRec.routeId, 'RT-01')
  assert.equal(routeOfResident(s, anaRec).id, 'RT-01')
  assert.equal(truckForResident(s, anaRec).id, 'TRK-01')
  assert.equal(s.residents.find((r) => r.id === benId).routeId, null, 'Ben still unassigned')
  assert.equal(s.residents.find((r) => r.id === 'RES-402').routeId, null, 'demo resident still unassigned')
  assert.equal((await state(ana)).residents[0].routeId, 'RT-01', "resident's own view shows the chosen route")

  // A route chosen by residents cannot be deleted.
  await ok(act(adm, 'resident/assignRoute', { residentId: benId, routeId: ids.rt2 }), 'ben -> route 2')
  const del = await act(adm, 'route/delete', { id: ids.rt2 })
  assert.equal(del.status, 409)
  assert.match(del.json.error, /1 resident\(s\) chose/)
  await ok(act(adm, 'resident/assignRoute', { residentId: benId, routeId: null }), 'clear')
  assert.equal((await state(adm)).residents.find((r) => r.id === benId).routeId, null)
  ids.ana = ana
})

test('two trips on the same day for one route: early morning and evening', async () => {
  const adm = await admin()
  const drv = await driver()

  // 04:30 Manila Wednesday (still Tuesday in UTC): the early-morning trip.
  mock.timers.setTime(WED_0430)
  let s = await ok(act(drv, 'run/start', { scheduleId: ids.early }), 'early trip')
  const early = s.runs.find((r) => r.scheduleId === ids.early)
  // Another schedule while this trip is open, or the same schedule again, is refused.
  assert.equal((await act(drv, 'run/start', { scheduleId: ids.evening })).status, 409, 'end the current trip first')
  await ok(act(adm, 'run/end', {}), 'end early trip')
  const again = await act(drv, 'run/start', { scheduleId: ids.early })
  assert.equal(again.status, 409, 'one trip per schedule per day')
  assert.match(again.json.error, /already has a trip today/)
  // A schedule of another route is refused.
  const otherRoute = await act(drv, 'run/start', { scheduleId: ids.rt2Sched })
  assert.equal(otherRoute.status, 409)
  assert.match(otherRoute.json.error, /belongs to Test Route Two/)
  assert.equal((await act(drv, 'run/start', { scheduleId: 'SCH-99' })).status, 404)

  // 20:30 Manila the same day: the evening trip.
  mock.timers.setTime(WED_2030)
  s = await ok(act(drv, 'run/start', { scheduleId: ids.evening }), 'evening trip')
  const evening = s.runs.find((r) => r.scheduleId === ids.evening)
  for (const run of [early, evening]) {
    assert.equal(run.date, '2026-12-02', 'both trips have the Manila date')
    assert.equal(run.truckId, 'TRK-01')
    assert.equal(run.routeId, 'RT-01')
    assert.equal(run.driverId, 'DRV-01')
    assert.ok(run.stops.length > 0)
  }
  assert.notEqual(early.id, evening.id)
  // Stop records go to the evening trip only.
  const stop = route(s, 'RT-01').stops.find((x) => x.households > 0)
  s = await ok(act(drv, 'collection/mark', { stopId: stop.id, status: 'collected' }), 'record stop')
  assert.equal(s.runs.find((r) => r.id === evening.id).results[stop.id].status, 'collected')
  assert.deepEqual(s.runs.find((r) => r.id === early.id).results, {})
  ids.eveningRun = evening.id

  // A driver cannot start a trip for a schedule not set for today (Thursday).
  await ok(act(adm, 'run/end', {}), 'end evening trip')
  mock.timers.setTime(THU_0430)
  const notToday = await act(drv, 'run/start', { scheduleId: ids.early })
  assert.equal(notToday.status, 409)
  mock.timers.setTime(WED_2030)
})

test('a trip without a schedule (as before) still works and stays readable', async () => {
  const adm = await admin()
  // Friday: the office starts a trip the way it always has (no schedule).
  mock.timers.setTime(manilaMoment('2026-12-04', '07:00'))
  const s = await ok(act(adm, 'run/start', {}), 'plain trip')
  const plain = s.runs.find((r) => r.date === '2026-12-04')
  assert.equal(plain.scheduleId, null)
  assert.equal(plain.routeId, 'RT-01')
  await ok(act(adm, 'collection/mark', { stopId: 'STP-02', status: 'missed', note: 'Road blocked' }), 'record')
  await ok(act(adm, 'run/end', {}), 'end')
  mock.timers.setTime(WED_2030)
})

test('reports, answers and messages carry the route, truck and trip', async () => {
  const adm = await admin()
  // Ana chose RT-01. Start a trip so today's reports link to it.
  mock.timers.setTime(WED_2030)
  const report = await ok(act(ids.ana, 'report/add', { category: 'missed', location: 'Lot 1 Test St' }), 'report')
  const r = report.reports[0]
  assert.equal(r.routeId, 'RT-01')
  assert.equal(r.truckId, 'TRK-01')
  assert.ok(r.runId, "linked to today's trip on that route")

  const fb = await ok(act(ids.ana, 'feedback/submit', { willDispose: true }), 'answer')
  assert.equal(fb.collectionFeedback[0].routeId, 'RT-01')

  // An unassigned resident's report has no route (never guessed).
  const ben = await login('resident', '0918 100 2002', 'secret1')
  const benReport = (await ok(act(ben, 'report/add', { category: 'other', location: 'Lot 1 Test St' }), 'ben report')).reports[0]
  assert.deepEqual([benReport.routeId, benReport.truckId, benReport.runId], [null, null, null])

  // "Truck is near" needs an active collection session: today's trips on this
  // route have ended, so a moving demo truck alone sends nothing
  // (tests/proximity.test.js covers the alerts and their route links).
  await ok(act(await driver(), 'sim/start', {}), 'sim')
  await api.service.tick()
  const s = await state(adm)
  assert.equal(s.notifications.filter((n) => n.kind === 'proximity').length, 0, 'no session, no alert')
  const rec = routeRecords(s, 'RT-01')
  assert.ok(rec.reports.length === 1 && rec.feedback.length === 1 && rec.notifications.length >= 1 && rec.runs.length === 3 && rec.residents.length === 1)
})

test('everything is saved: schedules, routes chosen, trip links survive a restart', async () => {
  const before = withoutLegacy(await state(await admin()))
  await stopServer()
  await startServer()
  const s = withoutLegacy(await state(await admin()))
  assert.deepEqual(s.routes, before.routes)
  const pick = (list) => list.map((r) => [r.id, r.routeId, r.householdId, r.purok])
  assert.deepEqual(pick(s.residents), pick(before.residents))
  assert.deepEqual(s.runs, before.runs)
  const links = (list) => list.map((r) => [r.id, r.routeId, r.truckId, r.runId, r.status])
  assert.deepEqual(links(s.reports), links(before.reports))
  assert.deepEqual(s.collectionFeedback, before.collectionFeedback)
  assert.deepEqual(s.notifications.map((n) => [n.id, n.routeId ?? null]), before.notifications.map((n) => [n.id, n.routeId ?? null]))
  // The database also refuses a second trip for the same schedule and day.
  assert.throws(() => db.raw.prepare('UPDATE collection_runs SET schedule_id = ? WHERE schedule_id = ?').run(ids.evening, ids.early), /UNIQUE/)
  // Demo Reset stays locked.
  assert.equal((await call('/admin/reset', { token: await admin(), body: {} })).status, 403)
})
