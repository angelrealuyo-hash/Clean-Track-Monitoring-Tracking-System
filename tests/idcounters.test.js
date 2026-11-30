// Permanent ID reservation: route (RT), stop (STP) and schedule (SCH) IDs are
// never issued twice, even after deletion. Counters live in the settings table
// ('idCounters'), survive restarts, start from the highest ID in use or in
// history, and a second server on the same file cannot issue a duplicate.
// Run with: npm test   (temporary database files; test clock)
import { test, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T01:00:00Z') }) // Wednesday 09:00 Manila
const dir = mkdtempSync(join(tmpdir(), 'cleantrack-ids-'))
const open = []
after(() => {
  for (const s of open) s.close()
  mock.timers.reset()
  rmSync(dir, { recursive: true, force: true })
})

async function start(file) {
  delete process.env.SMTP_HOST
  const db = openDatabase(file)
  const api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, { token, body } = {}) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  const admin = (await call('/auth/login', { body: { role: 'admin', identifier: 'admin@cleantrack.gov', password: 'SuperAdmin#2025' } })).json.token
  const act = (type, payload) => call('/actions', { token: admin, body: { type, payload } })
  const ok = async (p, what) => {
    const r = await p
    assert.equal(r.status, 200, `${what}: ${r.json?.error}`)
    return r.json.data
  }
  const handle = {
    db,
    act,
    ok,
    state: async () => (await call('/state', { token: admin })).json.data,
    close: () => {
      api.close()
      server.close()
      db.close()
      open.splice(open.indexOf(handle), 1)
    },
  }
  open.push(handle)
  return handle
}
const DEPOT = [14.2, 121.3] // test values only
const savedCounters = (file) => {
  const d = new DatabaseSync(file, { readOnly: true })
  const row = d.prepare("SELECT value_json FROM settings WHERE key = 'idCounters'").get()
  d.close()
  return row ? JSON.parse(row.value_json) : null
}
const num = (id) => Number(id.split('-').pop())

test('deleted IDs are never issued again (even when nothing refers to them)', async () => {
  const file = join(dir, 'deleted.db')
  const s = await start(file)
  // A route with no history at all: create it, give it a schedule and a stop, delete it.
  let d = await s.ok(s.act('route/add', { name: 'Temporary Route', depot: DEPOT }), 'add route')
  const temp = d.routes.find((r) => r.name === 'Temporary Route')
  d = await s.ok(s.act('route/addSchedule', { routeId: temp.id, days: ['Monday'], startTime: '07:00 AM' }), 'schedule')
  const tempSchedule = d.routes.find((r) => r.id === temp.id).schedules[0].id
  d = await s.ok(s.act('route/addStop', { afterId: temp.stops[0].id, name: 'Temporary Stop', purok: 'Purok 6', households: 5, coords: [14.21, 121.31] }), 'stop')
  const tempStops = d.routes.find((r) => r.id === temp.id).stops.map((x) => x.id)
  await s.ok(s.act('route/delete', { id: temp.id }), 'delete route')

  // Nothing refers to them any more, yet the next IDs are higher.
  d = await s.ok(s.act('route/add', { name: 'Next Route', depot: DEPOT }), 'add next route')
  const next = d.routes.find((r) => r.name === 'Next Route')
  assert.ok(num(next.id) > num(temp.id), `${next.id} after ${temp.id}`)
  for (const id of next.stops.map((x) => x.id)) assert.ok(!tempStops.includes(id) && num(id) > Math.max(...tempStops.map(num)), `${id} is new`)
  d = await s.ok(s.act('route/addSchedule', { routeId: next.id, days: ['Monday'], startTime: '07:00 AM' }), 'next schedule')
  const nextSchedule = d.routes.find((r) => r.id === next.id).schedules[0].id
  assert.notEqual(nextSchedule, tempSchedule)
  assert.ok(num(nextSchedule) > num(tempSchedule))
  const c = savedCounters(file)
  assert.equal(c.RT, num(next.id))
  assert.equal(c.SCH, num(nextSchedule))
  s.close()
})

test('IDs held by history stay reserved after the route is deleted', async () => {
  const file = join(dir, 'history.db')
  const s = await start(file)
  const historyRoute = (await s.state()).routes[0]
  // A run on the demo route (history keeps its route ID and a copy of its stops).
  await s.ok(s.act('run/start', { truckId: 'TRK-01' }), 'start run')
  await s.ok(s.act('run/end', { truckId: 'TRK-01' }), 'end run')
  for (const r of (await s.state()).residents.filter((x) => x.routeId)) await s.ok(s.act('resident/assignRoute', { residentId: r.id, routeId: null }), 'clear')
  await s.ok(s.act('truck/assignRoute', { id: 'TRK-01', routeId: null }), 'unassign')
  await s.ok(s.act('route/delete', { id: historyRoute.id }), 'delete')
  // Remove the counters row, so only history protects the IDs (like a database from before this fix).
  s.db.raw.prepare("DELETE FROM settings WHERE key = 'idCounters'").run()
  s.close()

  const again = await start(file) // restart: no counters row, history only
  const d = await again.ok(again.act('route/add', { name: 'After History', depot: DEPOT }), 'add')
  const route = d.routes.find((r) => r.name === 'After History')
  const runStops = d.runs.flatMap((r) => r.stops.map((x) => x.id))
  assert.notEqual(route.id, historyRoute.id)
  assert.ok(num(route.id) > num(historyRoute.id))
  for (const id of route.stops.map((x) => x.id)) assert.ok(!runStops.includes(id), `${id} is not a stop ID kept in run history`)
  assert.ok(savedCounters(file).RT >= num(route.id), 'the counters row is written again on the first new ID')
  again.close()
})

test('repeated and simultaneous creation gives unique, increasing IDs', async () => {
  const file = join(dir, 'repeat.db')
  const s = await start(file)
  let d = await s.ok(s.act('route/add', { name: 'Busy Route', depot: DEPOT }), 'route')
  const route = d.routes.find((r) => r.name === 'Busy Route')
  // 15 pickup points and 6 schedules requested at the same time.
  const stopReqs = Array.from({ length: 15 }, (_, i) => s.act('route/addStop', { afterId: route.stops[0].id, name: `Point ${i + 1}`, purok: 'Purok 3', households: 5, coords: [14.2 + i / 1000, 121.3] }))
  const schedReqs = Array.from({ length: 6 }, (_, i) => s.act('route/addSchedule', { routeId: route.id, days: [['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][i]], startTime: '06:00 AM', endTime: '07:00 AM' }))
  const results = await Promise.all([...stopReqs, ...schedReqs])
  for (const r of results) assert.equal(r.status, 200, r.json?.error)
  d = await s.state()
  const busy = d.routes.find((r) => r.id === route.id)
  const stopIds = busy.stops.map((x) => x.id)
  const schedIds = busy.schedules.map((x) => x.id)
  assert.equal(new Set(stopIds).size, stopIds.length, 'no duplicate stop IDs')
  assert.equal(new Set(schedIds).size, 6, 'no duplicate schedule IDs')
  assert.equal(stopIds.length, 17)
  const c = savedCounters(file)
  assert.equal(c.STP, Math.max(...stopIds.map(num)), 'stop counter = highest stop issued')
  assert.equal(c.SCH, Math.max(...schedIds.map(num)), 'schedule counter = highest schedule issued')
  // In the database too: every stop ID once.
  assert.equal(s.db.raw.prepare('SELECT COUNT(*) n FROM route_stops').get().n, s.db.raw.prepare('SELECT COUNT(DISTINCT id) n FROM route_stops').get().n)
  s.close()
})

test('counters persist after a restart and keep increasing; the Settings page does not see them', async () => {
  const file = join(dir, 'restart.db')
  let s = await start(file)
  let d = await s.ok(s.act('route/add', { name: 'Route Before Restart', depot: DEPOT }), 'route')
  const first = d.routes.find((r) => r.name === 'Route Before Restart')
  await s.ok(s.act('route/delete', { id: first.id }), 'delete')
  const saved = savedCounters(file)
  assert.ok(!('idCounters' in d.settings), 'not part of the editable settings')
  // The counter cannot be set through Settings.
  d = await s.ok(s.act('settings/update', { idCounters: { RT: 1, STP: 1, SCH: 1 }, completionTarget: 85 }), 'settings')
  assert.deepEqual(savedCounters(file), saved)
  s.close()

  s = await start(file)
  assert.deepEqual(savedCounters(file), saved, 'loaded unchanged after restart')
  d = await s.ok(s.act('route/add', { name: 'Route After Restart', depot: DEPOT }), 'route after restart')
  const second = d.routes.find((r) => r.name === 'Route After Restart')
  assert.equal(num(second.id), saved.RT + 1, `continues after ${first.id} (deleted before the restart)`)
  assert.ok(second.stops.every((x) => num(x.id) > saved.STP))
  assert.ok(savedCounters(file).RT > saved.RT)
  s.close()
})

test('a second server on the same database file cannot issue a duplicate or overwrite changes', async () => {
  const file = join(dir, 'two-servers.db')
  const a = await start(file)
  const route = (await a.ok(a.act('route/add', { name: 'Shared Route', depot: DEPOT }), 'route')).routes.find((r) => r.name === 'Shared Route')
  const b = await start(file) // loads the same data, then A moves on
  const fromA = await a.ok(a.act('route/addSchedule', { routeId: route.id, days: ['Monday'], startTime: '06:00 AM', endTime: '07:00 AM' }), 'A adds a schedule')
  const aSchedule = fromA.routes.find((r) => r.id === route.id).schedules[0].id
  const fromB = await b.act('route/addSchedule', { routeId: route.id, days: ['Tuesday'], startTime: '06:00 AM', endTime: '07:00 AM' })
  assert.equal(fromB.status, 409, 'the stale server is refused')
  assert.match(fromB.json.error, /another CleanTrack server/)
  // (SCH-DEMO: the sample schedule a new test database's demo route comes with.)
  const rows = a.db.raw.prepare("SELECT id, days_json FROM route_schedules WHERE id <> 'SCH-DEMO'").all()
  assert.deepEqual(rows.map((r) => r.id), [aSchedule], "only A's schedule is saved; nothing was overwritten")
  // Any other change from the stale server is refused too (no silent overwrite).
  assert.equal((await b.act('settings/update', { completionTarget: 70 })).status, 409)
  b.close()
  // After a restart it sees the current data and continues with new IDs.
  const b2 = await start(file)
  const d = await b2.ok(b2.act('route/addSchedule', { routeId: route.id, days: ['Tuesday'], startTime: '06:00 AM', endTime: '07:00 AM' }), 'B after restart')
  const ids = d.routes.find((r) => r.id === route.id).schedules.map((x) => x.id)
  assert.equal(new Set(ids).size, 2)
  assert.ok(num(ids[1]) > num(aSchedule))
  b2.close()
  a.close()
})
