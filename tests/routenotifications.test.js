// Phase D: messages for one route reach only that route's residents (in-app
// and email): pickup reminders (from 12 hours before the first collection, so
// a before-5:00 AM collection is announced the evening before), Pick Up
// Checks (on the day, an hour before) and office broadcasts to a route.
// Route names and times are TEST FIXTURES, not barangay data.
// Run with: npm test   (temporary in-memory database; emails are only logged)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { manilaMoment } from '../src/utils/format.js'

mock.timers.enable({ apis: ['Date'], now: manilaMoment('2026-12-01', '09:00') })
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
const tickAt = async (iso, hhmm) => {
  const t = manilaMoment(iso, hhmm)
  mock.timers.setTime(t)
  await api.service.tick(t)
}
const ctx = {}

test('setup: two routes with their own trucks, schedules and residents', async () => {
  const adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  ctx.adm = adm
  await ok(act(adm, 'truck/add', { id: 'TRK-02', plateNumber: 'X 2', type: 'Mini Compactor', capacityTons: 5, fuel: 'Diesel', status: 'active' }), 'truck')
  // RT-01 keeps only Purok 1 (one purok, one truck); RT-02 serves Purok 2.
  let s = (await call('/state', { token: adm })).json.data
  for (const stop of s.routes[0].stops.filter((x) => x.households > 0 && x.purok !== 'Purok 1')) await ok(act(adm, 'route/removeStop', { id: stop.id }), 'trim')
  s = await ok(act(adm, 'route/add', { name: 'Test Route Two' }), 'route')
  const rt2 = s.routes.find((r) => r.name === 'Test Route Two')
  await ok(act(adm, 'route/addStop', { afterId: rt2.stops[0].id, name: 'Corner B', purok: 'Purok 2', households: 10, coords: [14.601, 120.99] }), 'stop')
  await ok(act(adm, 'truck/assignRoute', { id: 'TRK-02', routeId: rt2.id }), 'assign')
  // RT-01: Wednesday evening only (its sample schedule removed). Route Two: Wednesday before dawn.
  await ok(act(adm, 'route/deleteSchedule', { id: 'SCH-DEMO' }), 'remove the sample schedule')
  await ok(act(adm, 'route/addSchedule', { routeId: 'RT-01', label: 'Evening', days: ['Wednesday'], startTime: '08:00 PM' }), 'evening')
  await ok(act(adm, 'route/addSchedule', { routeId: rt2.id, label: 'Early Morning', days: ['Wednesday'], startTime: '04:00 AM' }), 'early')
  const reg = async (name, phone, email, purok) => (await call('/auth/register', { body: { name, phone, email, street: 'Lot 1 Test St', purok, password: 'secret1' } })).json.token
  ctx.ana = await reg('Ana Uno', '0918 500 0001', 'ana@example.com', 'Purok 1') // will choose RT-01
  ctx.ben = await reg('Ben Dos', '0918 500 0002', 'ben@example.com', 'Purok 1') // chooses Route Two (lives in Purok 1)
  ctx.cy = await reg('Cy Tres', '0918 500 0003', 'cy@example.com', 'Purok 2') // no route chosen: follows Purok 2's truck (Route Two)
  const me = async (t) => (await call('/state', { token: t })).json.data.residents[0].id
  await ok(act(ctx.ana, 'resident/update', { id: await me(ctx.ana), patch: { routeId: 'RT-01' } }), 'ana')
  await ok(act(ctx.ben, 'resident/update', { id: await me(ctx.ben), patch: { routeId: rt2.id } }), 'ben')
  ctx.rt2 = rt2.id
})

const notes = async (token, prefix) => (await call('/state', { token })).json.data.notifications.filter((n) => n.key?.startsWith(prefix)).map((n) => n.key)

test('reminders: the before-dawn route is told the evening before; each route only its own residents', async () => {
  await tickAt('2026-12-01', '15:00') // Tuesday 3 PM: nothing yet
  assert.deepEqual(await notes(ctx.ben, 'schedule-'), [])
  await tickAt('2026-12-01', '16:30') // Tuesday 4:30 PM: 12 h before Route Two's 04:00 AM
  assert.deepEqual(await notes(ctx.ben, 'schedule-'), [`schedule-2026-12-02-${ctx.rt2}`])
  assert.deepEqual(await notes(ctx.cy, 'schedule-'), [`schedule-2026-12-02-${ctx.rt2}`], 'no route chosen: follows their purok truck')
  assert.deepEqual(await notes(ctx.ana, 'schedule-'), [], "RT-01's evening collection is not announced yet")
  const benNote = (await call('/state', { token: ctx.ben })).json.data.notifications.find((n) => n.key?.startsWith('schedule-'))
  assert.match(benNote.title, /Garbage pickup tomorrow, From 04:00 AM/)

  await tickAt('2026-12-02', '08:30') // Wednesday 8:30 AM: 12 h before RT-01's 8:00 PM
  assert.deepEqual(await notes(ctx.ana, 'schedule-'), ['schedule-2026-12-02-RT-01'])
  assert.ok(!(await notes(ctx.ben, 'schedule-')).includes('schedule-2026-12-02-RT-01'), 'Route Two residents do not get RT-01 reminders')

  // Emails: logged only for each route's own residents (SMTP not configured: not sent).
  const log = (await call('/admin/email-log', { token: ctx.adm })).json.entries
  const to = (prefix) => log.filter((e) => e.event_key.startsWith(prefix)).map((e) => e.recipient).sort()
  // The demo resident Maria lives in Purok 2 (no route chosen): she follows Route Two too.
  assert.deepEqual(to(`schedule:2026-12-02:${ctx.rt2}:`), ['ben@example.com', 'cy@example.com', 'maria.santos@email.com'])
  assert.deepEqual(to('schedule:2026-12-02:RT-01:'), ['ana@example.com'])
  assert.ok(log.every((e) => e.status === 'not_configured'), 'no real email is sent')
})

test('Pick Up Check: on the collection day, an hour before, per route', async () => {
  await tickAt('2026-12-02', '02:30') // before Route Two's 03:00 check... (already Wednesday)
  await tickAt('2026-12-02', '03:05')
  assert.deepEqual(await notes(ctx.ben, 'pickup-check-'), [`pickup-check-2026-12-02-${ctx.rt2}`])
  assert.deepEqual(await notes(ctx.ana, 'pickup-check-'), [])
  await tickAt('2026-12-02', '19:05')
  assert.deepEqual(await notes(ctx.ana, 'pickup-check-'), ['pickup-check-2026-12-02-RT-01'])
  // Answering marks that route's check read.
  await ok(act(ctx.ana, 'feedback/submit', { willDispose: true }), 'answer')
  const n = (await call('/state', { token: ctx.ana })).json.data.notifications.find((x) => x.key === 'pickup-check-2026-12-02-RT-01')
  assert.equal(n.read, true)
})

test('office broadcast to one route: only its residents (app and email)', async () => {
  const s = await ok(act(ctx.adm, 'broadcast/add', { zone: `route:${ctx.rt2}`, subject: 'Route Two notice', message: 'Collection is delayed by one hour.', channels: ['App', 'Email'] }), 'broadcast')
  assert.equal(s.broadcasts[0].zone, 'Test Route Two')
  const sees = async (t) => (await call('/state', { token: t })).json.data.notifications.some((n) => n.title === 'Route Two notice')
  assert.equal(await sees(ctx.ben), true)
  assert.equal(await sees(ctx.cy), true)
  assert.equal(await sees(ctx.ana), false)
  const log = (await call('/admin/email-log', { token: ctx.adm })).json.entries.filter((e) => e.event_key.startsWith(`broadcast:${s.broadcasts[0].id}:`))
  assert.deepEqual(log.map((e) => e.recipient).sort(), ['ben@example.com', 'cy@example.com', 'maria.santos@email.com'], 'Maria: Purok 2, follows Route Two')
  assert.equal((await act(ctx.adm, 'broadcast/add', { zone: 'route:RT-99', subject: 'X notice', message: 'Ten letters at least.', channels: ['App'] })).status, 404)
})

test("screens filtering again (preferences) keep the server's route messages", async () => {
  const { notificationsForResident } = await import('../src/store/selectors.js')
  const resident = { id: 'RES-1', purok: 'Purok 2', routeId: null, prefs: {} }
  const list = [{ id: 'N1', audience: 'resident', zone: 'All Puroks', routeId: 'RT-02', kind: 'schedule', title: 'x' }]
  assert.equal(notificationsForResident(list, resident).length, 1, 'browser: no route given, server already filtered')
  assert.equal(notificationsForResident(list, resident, 'RT-02').length, 1, 'server: their route')
  assert.equal(notificationsForResident(list, resident, 'RT-01').length, 0, 'server: another route')
  assert.equal(notificationsForResident(list, resident, null).length, 0, 'server: no route at all')
  assert.equal(notificationsForResident(list, { ...resident, prefs: { scheduleReminders: false } }).length, 0, 'preferences still apply')
})
