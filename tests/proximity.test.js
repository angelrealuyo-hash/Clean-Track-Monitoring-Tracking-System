// Automatic "Garbage Truck is Near Your Area!" alerts (src/services/proximity.js,
// server/service.js). The next collection stop decides WHO is told (residents
// of the truck's route living in that stop's purok); the SIMULATED truck
// position decides WHEN (within 500 m). One alert per trip and area.
// Names, phone numbers, emails and coordinates below are TEST FIXTURES.
// Run with: npm test   (uses a temporary database file)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { setTransportForTests } from '../server/email.js'
import { manilaMoment } from '../src/utils/format.js'
import { checkProximity, distanceM, nextCollectionStop, proximityRadius, validLatLng, DEFAULT_PROXIMITY_M } from '../src/services/proximity.js'
import { notificationsForResident } from '../src/store/selectors.js'

// ---------- Pure rules ----------

test('distance: haversine metres (0.01° of latitude is about 1112 m)', () => {
  assert.equal(Math.round(distanceM({ lat: 14.6, lng: 120.9862 }, { lat: 14.61, lng: 120.9862 })), 1112)
  assert.equal(distanceM({ lat: 14.6, lng: 121 }, { lat: 14.6, lng: 121 }), 0)
  assert.ok(Math.abs(distanceM({ lat: 14.6, lng: 120.98 }, { lat: 14.6, lng: 120.99 }) - 1076) < 2, '0.01° of longitude at 14.6° N')
})

test('location checks: missing, out of range or 0,0 is not a location', () => {
  assert.equal(validLatLng(14.6, 121), true)
  for (const [lat, lng] of [[NaN, 121], [14.6, undefined], [91, 121], [14.6, 181], [0, 0], [null, null]]) assert.equal(validLatLng(lat, lng), false, `${lat},${lng}`)
  assert.equal(proximityRadius({}), DEFAULT_PROXIMITY_M, 'older data without the setting: 500 m')
  assert.equal(proximityRadius({ proximityRadiusM: 800 }), 800)
  assert.equal(proximityRadius({ proximityRadiusM: 5 }), DEFAULT_PROXIMITY_M, 'out of range: default')
})

const depot = (id) => ({ id, name: 'Depot', purok: 'Depot', households: 0, coords: [14.6, 120.9862] })
const pick = (id, purok, coords) => ({ id, name: id, purok, households: 10, coords })
const route = { id: 'RT-X', name: 'Test Route', stops: [depot('D1'), pick('S1', 'Purok 1', [14.6012, 120.9871]), pick('S2', 'Purok 2', [14.6034, 120.9886]), pick('S3', 'Purok 3', [14.6018, 120.9907]), depot('D2')] }
const at = (lat, lng, extra = {}) => ({ status: 'running', legIndex: 0, position: { lat, lng }, waitingAt: null, ...extra })

test('next collection stop: skips recorded (collected or missed) stops and depots', () => {
  assert.equal(nextCollectionStop(route, at(14.6, 120.9862)).id, 'S1')
  assert.equal(nextCollectionStop(route, at(14.6, 120.9862), { S1: { status: 'collected' } }).id, 'S2')
  assert.equal(nextCollectionStop(route, at(14.6, 120.9862), { S1: { status: 'collected' }, S2: { status: 'missed' } }).id, 'S3', 'a skipped (missed) stop is not announced')
  assert.equal(nextCollectionStop(route, at(14.6, 120.9862, { waitingAt: 'S2', legIndex: 2 })).id, 'S2')
  assert.equal(nextCollectionStop(route, at(14.6, 120.9862, { legIndex: 3 })), null, 'only the end depot is left')
})

test('checkProximity: every condition that must stop an alert', () => {
  const state = { settings: { autoProximityAlerts: true, proximityRadiusM: 500 } }
  const truck = { id: 'T1', status: 'active' }
  const run = { id: 'RUN-1', date: '2026-12-02', routeId: 'RT-X', results: {} }
  const base = { state, truck, route, run, today: '2026-12-02', sim: at(14.6, 120.9862) }
  const ok = checkProximity(base)
  assert.equal(ok.send, true)
  assert.deepEqual([ok.stop.id, ok.purok, ok.eventId], ['S1', 'Purok 1', 'RUN-1:Purok 1'])
  assert.ok(ok.distanceM > 100 && ok.distanceM < 200)

  const no = (patch, why) => assert.equal(checkProximity({ ...base, ...patch }).send, false, why)
  no({ sim: at(14.62, 120.9862) }, 'more than 500 m away')
  no({ run: null }, 'no active collection session')
  no({ run: { ...run, date: '2026-12-01' } }, 'session left open from an earlier day')
  no({ run: { ...run, routeId: 'RT-OTHER' } }, 'truck rerouted: the session is for another route')
  no({ sim: { ...base.sim, status: 'paused' } }, 'simulation paused')
  no({ sim: { ...base.sim, status: 'stopped' } }, 'simulation stopped')
  no({ sim: { ...base.sim, status: 'completed' } }, 'route completed')
  no({ sim: { ...base.sim, position: { lat: NaN, lng: 121 } } }, 'invalid GPS')
  no({ sim: { ...base.sim, position: null } }, 'GPS unavailable')
  no({ truck: { ...truck, status: 'maintenance' } }, 'truck under maintenance')
  no({ truck: { ...truck, status: 'inactive' } }, 'truck inactive')
  no({ state: { settings: { autoProximityAlerts: false } } }, 'alerts turned off in Settings')
  no({ route: { ...route, stops: route.stops.map((s) => (s.id === 'S1' ? { ...s, coords: null } : s)) } }, 'next stop has no coordinates')
  no({ route: { ...route, stops: route.stops.map((s) => (s.id === 'S1' ? { ...s, coords: [0, 0] } : s)) } }, 'next stop at 0,0')
})

test('resident screens: a truck alert shows only in its purok, and only on its route', () => {
  const n = { id: 'N1', audience: 'resident', kind: 'proximity', zone: 'Purok 1', routeId: 'RT-X', title: 'near' }
  const r = (purok, routeId) => ({ id: 'R', purok, routeId, prefs: {} })
  assert.equal(notificationsForResident([n], r('Purok 1', 'RT-X'), 'RT-X').length, 1)
  assert.equal(notificationsForResident([n], r('Purok 1', 'RT-X')).length, 1, 'screens filtering their own data again')
  assert.equal(notificationsForResident([n], r('Purok 2', 'RT-X'), 'RT-X').length, 0, 'another purok on the same route')
  assert.equal(notificationsForResident([n], r('Purok 1', 'RT-Y'), 'RT-Y').length, 0, 'same purok, another route')
  assert.equal(notificationsForResident([n], { ...r('Purok 1', 'RT-X'), prefs: { truckNearby: false } }, 'RT-X').length, 0, 'turned off')
})

// ---------- The whole flow, on the server ----------

// Wednesday 2 Dec 2026, 08:00 Manila: inside the demo route's 06:00-10:00 AM
// Monday/Wednesday/Friday collection.
const WED_0800 = manilaMoment('2026-12-02', '08:00')
const FRI_0800 = manilaMoment('2026-12-04', '08:00')
mock.timers.enable({ apis: ['Date'], now: WED_0800 })

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-near-'))
let server, base, api, db
before(async () => {
  delete process.env.SMTP_HOST
  delete process.env.MAIL_FROM
  db = openDatabase(join(dir, 'test.db'))
  api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  await new Promise((r) => (server = app.listen(0, r)))
  base = `http://localhost:${server.address().port}/api`
})
after(async () => {
  api.close()
  await new Promise((r) => server.close(r))
  db.close()
  setTransportForTests(null)
  delete process.env.SMTP_HOST
  delete process.env.MAIL_FROM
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
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })
const ok = async (promise, label) => {
  const r = await promise
  assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`)
  return r.json.data
}
const state = async (token) => (await call('/state', { token })).json.data
const near = (s) => s.notifications.filter((n) => n.kind === 'proximity')
const officeAlerts = async (adm) => near(await state(adm)).filter((n) => n.audience === 'admin')
const emailRows = () => db.raw.prepare("SELECT * FROM email_log WHERE related_type = 'proximity' ORDER BY id").all()
const at0 = (ms) => mock.timers.setTime(ms)

const t = {}
test('setup: residents on the route, on another route, and one who turned alerts off', async () => {
  t.adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  t.drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  // Another route (its own truck-less route) serving Purok 4 only.
  let s = await ok(act(t.adm, 'route/add', { name: 'Other Route', depot: [14.55, 121.05] }), 'other route')
  t.other = s.routes.find((r) => r.name === 'Other Route').id
  await ok(act(t.adm, 'route/addStop', { routeId: t.other, afterId: s.routes.find((r) => r.id === t.other).stops[0].id, name: 'Far Corner', purok: 'Purok 4', households: 10, coords: [14.551, 121.051] }), 'other stop')
  // Demo Stop 1 (Purok 1) is moved about 1.1 km north of the depot, so the
  // truck starts out of range.
  await ok(act(t.adm, 'route/updateStop', { id: 'STP-02', patch: { name: 'Demo Stop 1', purok: 'Purok 1', households: 30, coords: [14.61, 120.9862] } }), 'move stop')

  const register = async (key, name, phone, purok, email) => {
    const r = await call('/auth/register', { body: { name, phone, email, street: 'Lot 1 Test St', purok, password: 'Near-Test-1' } })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    t[key] = { token: r.json.token, id: r.json.user.refId }
  }
  await register('ana', 'Ana Near', '0918 700 0001', 'Purok 1', 'ana.near@example.com') // chose RT-01
  await register('ben', 'Ben Near', '0918 700 0002', 'Purok 2', 'ben.near@example.com') // chose RT-01
  await register('cora', 'Cora Other', '0918 700 0003', 'Purok 1', 'cora.other@example.com') // chose the other route
  await register('dan', 'Dan Unchosen', '0918 700 0004', 'Purok 1', '') // no route yet: RT-01 serves Purok 1
  await register('eva', 'Eva Off', '0918 700 0005', 'Purok 1', 'eva.off@example.com') // chose RT-01, alerts off
  await ok(act(t.ana.token, 'resident/update', { id: t.ana.id, patch: { routeId: 'RT-01' } }), 'ana route')
  await ok(act(t.ben.token, 'resident/update', { id: t.ben.id, patch: { routeId: 'RT-01' } }), 'ben route')
  await ok(act(t.cora.token, 'resident/update', { id: t.cora.id, patch: { routeId: t.other } }), 'cora route')
  const eva = (await state(t.eva.token)).residents[0]
  await ok(act(t.eva.token, 'resident/update', { id: t.eva.id, patch: { routeId: 'RT-01', prefs: { ...eva.prefs, truckNearby: false } } }), 'eva route, alerts off')
})

test('6. no active collection session: a moving truck alone sends nothing', async () => {
  at0(WED_0800)
  await ok(act(t.drv, 'sim/start', {}), 'sim without a session')
  at0(WED_0800 + 4500) // within range of Demo Stop 1
  await api.service.tick()
  await api.service.checkProximity()
  assert.equal(near(await state(t.adm)).length, 0)
  await ok(act(t.drv, 'sim/stop', {}), 'stop')
})

test('1-2. more than 500 m away: nothing; inside 500 m: the right residents are told (in-app + email)', async () => {
  // A failing email provider: the in-app message must still go out.
  process.env.SMTP_HOST = 'smtp.test'
  process.env.MAIL_FROM = 'CleanTrack <no-reply@example.com>'
  setTransportForTests({ sendMail: async () => { throw new Error('Connection refused') } })

  at0(WED_0800)
  await ok(act(t.drv, 'run/start', {}), 'session')
  await ok(act(t.drv, 'sim/start', {}), 'truck starts at the depot')
  t.run1 = (await state(t.adm)).sessions['TRK-01'].activeRunId
  await api.service.checkProximity()
  assert.equal(near(await state(t.adm)).length, 0, '1. about 1.1 km away: no alert')

  at0(WED_0800 + 4500) // 75% of the way: about 280 m from Demo Stop 1
  await api.service.checkProximity()
  await api.service.idle()
  const office = await officeAlerts(t.adm)
  assert.equal(office.length, 1, '2. one alert')
  assert.equal(office[0].key, `near-office:${t.run1}:Purok 1`)
  assert.equal(office[0].truckId, 'TRK-01')
  assert.match(office[0].body, /TRK-01 .* came within \d+ m of Demo Stop 1 \(Purok 1\)/)
  assert.match(office[0].body, /Ana Near/)
  assert.match(office[0].body, /Dan Unchosen/)
  assert.doesNotMatch(office[0].body, /Cora|Eva|Ben/)
  assert.match(office[0].body, /Simulated GPS/)

  const seen = async (who) => near(await state(t[who].token))
  assert.equal((await seen('ana')).length, 1, 'Ana (Purok 1, chose the route)')
  assert.equal((await seen('ana'))[0].title, 'Garbage Truck is Near Your Area!')
  assert.match((await seen('ana'))[0].body, /approaching your collection area \(Purok 1\).*simulated/i)
  assert.equal((await seen('dan')).length, 1, 'Dan (Purok 1, no route chosen: served by RT-01)')
  assert.equal((await seen('ben')).length, 0, 'Ben lives in Purok 2: not yet')
  assert.equal((await seen('cora')).length, 0, '5. Cora is on another route')
  assert.equal((await seen('eva')).length, 0, 'Eva turned the alert off')
  // Unread until the resident reads it.
  assert.equal((await seen('ana'))[0].read, false)
  await ok(act(t.ana.token, 'notification/markRead', { id: (await seen('ana'))[0].id }), 'read')
  assert.equal((await seen('ana'))[0].read, true)

  // 9. Emails: only Ana (Dan has no email; Cora and Eva are not recipients).
  // The provider failed, yet the in-app message above was delivered.
  const rows = emailRows()
  assert.deepEqual(rows.map((r) => r.recipient), ['ana.near@example.com'])
  assert.equal(rows[0].event_key, `near:${t.run1}:Purok 1:${t.ana.id}`)
  assert.equal(rows[0].status, 'failed')
  assert.match(rows[0].last_error, /refused/)
})

test('3 and 8. staying inside 500 m, repeated and simultaneous GPS checks: no duplicate', async () => {
  const before = (await state(t.adm)).notifications.length
  at0(WED_0800 + 5000)
  await api.service.checkProximity()
  at0(WED_0800 + 7000) // arrived: waiting at the stop (0 m)
  await Promise.all([api.service.checkProximity(), api.service.checkProximity(), api.service.tick(), api.service.checkProximity()])
  await api.service.tick()
  assert.equal(near(await state(t.adm)).filter((n) => n.key?.includes(':Purok 1')).length, 2, 'still one residents message + one office record')
  assert.equal(emailRows().length, 1, 'still one email')
  const after = (await state(t.adm)).notifications.filter((n) => n.kind === 'proximity').length
  assert.ok((await state(t.adm)).notifications.length - before <= 2, 'only automatic reminders may have been added, no alert')
  assert.equal(after, 2)
})

test('4. the truck heads to a stop in another purok: only that purok is told; Purok 1 is not told again', async () => {
  at0(WED_0800 + 8000)
  await ok(act(t.drv, 'collection/mark', { stopId: 'STP-02', status: 'collected' }), 'Demo Stop 1')
  await ok(act(t.drv, 'collection/mark', { stopId: 'STP-03', status: 'collected' }), 'Demo Stop 2 (Purok 1 too)')
  at0(WED_0800 + 17000) // driving to Demo Stop 3 (Purok 2), well within 500 m
  await api.service.checkProximity()
  const office = await officeAlerts(t.adm)
  assert.deepEqual(office.map((n) => n.key).sort(), [`near-office:${t.run1}:Purok 1`, `near-office:${t.run1}:Purok 2`])
  assert.equal(near(await state(t.ben.token)).length, 1, 'Ben (Purok 2) is told now')
  assert.equal(near(await state(t.ana.token)).length, 1, 'Ana is not told twice')
  assert.equal(near(await state(t.cora.token)).length, 0, 'Cora still nothing')
})

test('6b. after the session ends, nothing more is sent (even near the next purok)', async () => {
  at0(WED_0800 + 21000)
  await ok(act(t.drv, 'collection/mark', { stopId: 'STP-04', status: 'collected' }), 'Demo Stop 3')
  await ok(act(t.drv, 'collection/mark', { stopId: 'STP-05', status: 'collected' }), 'Demo Stop 4')
  await ok(act(t.adm, 'run/end', { truckId: 'TRK-01' }), 'the office ends the session (stops left)')
  at0(WED_0800 + 40000) // the demo truck still drives on, towards Purok 3
  await api.service.checkProximity()
  assert.equal((await officeAlerts(t.adm)).length, 2, 'no Purok 3 alert without a session')
})

test('10. a new collection session: alerts start again for the new trip', async () => {
  at0(FRI_0800)
  await ok(act(t.drv, 'sim/stop', {}), 'stop the old truck run')
  await ok(act(t.drv, 'run/start', {}), 'new session')
  await ok(act(t.drv, 'sim/start', {}), 'truck from the depot')
  const run2 = (await state(t.adm)).sessions['TRK-01'].activeRunId
  assert.notEqual(run2, t.run1)
  await api.service.checkProximity()
  assert.equal((await officeAlerts(t.adm)).length, 2, 'out of range again at the depot')
  at0(FRI_0800 + 4500)
  await api.service.checkProximity()
  const office = await officeAlerts(t.adm)
  assert.ok(office.some((n) => n.key === `near-office:${run2}:Purok 1`), 'Purok 1 alert for the new trip')
  assert.equal(near(await state(t.ana.token)).length, 2, 'Ana gets one per trip')
  assert.equal(near(await state(t.cora.token)).length, 0)
  assert.deepEqual(
    emailRows().filter((r) => r.recipient === 'ana.near@example.com').map((r) => r.event_key),
    [`near:${t.run1}:Purok 1:${t.ana.id}`, `near:${run2}:Purok 1:${t.ana.id}`],
    'one email per trip (unique event per resident and trip)',
  )
  assert.ok(!emailRows().some((r) => /cora|eva/.test(r.recipient)), 'never another route, never someone who turned it off')
})

test('alerts survive a restart and are not sent again', async () => {
  const before = (await officeAlerts(t.adm)).map((n) => n.key).sort()
  // Same database, new service instance (as after a server restart).
  const again = await createApi({ db, tickMs: 0 })
  await again.service.checkProximity()
  assert.deepEqual(near(again.service.state).filter((n) => n.audience === 'admin').map((n) => n.key).sort(), before)
  again.close()
})

test('the alert distance is an admin setting (100 to 2000 m)', async () => {
  assert.equal((await act(t.adm, 'settings/update', { proximityRadiusM: 50 })).status, 400)
  assert.equal((await act(t.adm, 'settings/update', { proximityRadiusM: 2500 })).status, 400)
  assert.equal((await act(t.adm, 'settings/update', { proximityRadiusM: 'far' })).status, 400)
  const s = await ok(act(t.adm, 'settings/update', { proximityRadiusM: 750 }), 'save')
  assert.equal(s.settings.proximityRadiusM, 750)
  assert.equal((await act(t.drv, 'settings/update', { proximityRadiusM: 750 })).status, 403, 'office only')
})
