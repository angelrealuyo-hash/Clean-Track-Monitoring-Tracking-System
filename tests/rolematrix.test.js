// Role × action matrix for the shared API (Phase 5.3): every action a role may
// not use is refused with 403 and changes nothing; cross-account access between
// two residents is refused; admin-only endpoints refuse drivers and residents.
// Uses a temporary in-memory database. Run with: npm test
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { ROLE_ACTIONS } from '../server/policy.js'

// A Wednesday (a collection day in the demo data), Philippine time.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-28T09:00:00+08:00') })

let server, base, api
before(async () => {
  delete process.env.SMTP_HOST
  api = await createApi({ db: openDatabase(':memory:'), tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  await new Promise((r) => (server = app.listen(0, r)))
  base = `http://localhost:${server.address().port}/api`
})
after(async () => {
  await api.close()
  server.close()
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
const act = (token, type, payload = {}) => call('/actions', { token, body: { type, payload } })
const version = async (token) => (await call('/state', { token })).json.version
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

// The intended permissions, written out so that widening a role is a visible change.
const EXPECTED = {
  driver: ['run/start', 'run/end', 'collection/mark', 'collection/clear', 'driver/reportIssue', 'driver/update', 'notification/markRead', 'notification/markAllRead', 'sim/start', 'sim/pause', 'sim/resume', 'sim/stop'],
  resident: ['report/add', 'feedback/submit', 'resident/update', 'notification/markRead', 'notification/markAllRead'],
}

test('the role table grants drivers and residents exactly the intended actions', () => {
  for (const role of ['driver', 'resident']) assert.deepEqual([...ROLE_ACTIONS[role]].sort(), [...EXPECTED[role]].sort(), role)
  for (const role of ['driver', 'resident']) for (const type of ROLE_ACTIONS[role]) assert.ok(ROLE_ACTIONS.admin.has(type) || ['driver/reportIssue', 'report/add', 'feedback/submit', 'resident/update'].includes(type), type)
})

test('every action outside a role is refused with 403 and saves nothing', async () => {
  const adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const tokens = { driver: await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123'), resident: await login('resident', 'maria.santos@email.com', 'resident123') }
  const all = new Set([...ROLE_ACTIONS.admin, ...ROLE_ACTIONS.driver, ...ROLE_ACTIONS.resident])
  const start = await version(adm)
  for (const role of ['driver', 'resident']) {
    for (const type of all) {
      if (ROLE_ACTIONS[role].has(type)) continue
      const r = await act(tokens[role], type, { id: 'X', truckId: 'TRK-01', routeId: 'RT-01' })
      assert.equal(r.status, 403, `${role} ${type}`)
    }
  }
  // Unknown actions are refused by the role check before anything else.
  for (const token of [adm, tokens.driver, tokens.resident]) assert.equal((await act(token, 'no/such-action')).status, 403)
  assert.equal(await version(adm), start, 'refused actions changed nothing')
})

test('admin-only endpoints refuse drivers and residents; no token is refused everywhere', async () => {
  const drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  const res = await login('resident', 'maria.santos@email.com', 'resident123')
  for (const path of ['/admin/email-log', '/admin/locations', '/admin/reset']) {
    assert.equal((await call(path, { token: drv })).status, 403, `driver ${path}`)
    assert.equal((await call(path, { token: res })).status, 403, `resident ${path}`)
    assert.equal((await call(path)).status, 401, `no token ${path}`)
  }
  assert.equal((await call('/admin/reset', { token: drv, body: { confirm: 'RESET' } })).status, 403)
  assert.equal((await call('/actions', { body: { type: 'report/add', payload: {} } })).status, 401)
  assert.equal((await call('/events?token=forged')).status, 401)
  assert.equal((await call('/images/0123456789abcdef0123456789abcdef')).status, 401)
})

test('one resident cannot read, edit or see the photos of another resident', async () => {
  const reg = await call('/auth/register', { body: { name: 'Lorna Demo', phone: '0918 111 2233', street: 'Lot 9 Demo St', purok: 'Purok 3', password: 'demo-pass-9' } })
  assert.equal(reg.status, 201)
  const b = reg.json.token
  const a = await login('resident', 'maria.santos@email.com', 'resident123')
  const added = await act(a, 'report/add', { category: 'missed', location: 'Demo address, Purok 2', photo: PNG })
  assert.equal(added.status, 200)
  const mine = added.json.data.reports.find((r) => r.residentId === 'RES-402' && r.photo?.startsWith('upl:'))
  assert.ok(mine, 'report with stored photo')
  const imageId = mine.photo.slice(4)
  assert.equal((await fetch(`${base}/images/${imageId}`, { headers: { Authorization: `Bearer ${a}` } })).status, 200, 'owner sees the photo')
  assert.equal((await fetch(`${base}/images/${imageId}`, { headers: { Authorization: `Bearer ${b}` } })).status, 403, 'other resident refused')
  const drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  assert.equal((await fetch(`${base}/images/${imageId}`, { headers: { Authorization: `Bearer ${drv}` } })).status, 403, 'driver refused')

  const stateB = (await call('/state', { token: b })).json.data
  assert.equal(stateB.residents.length, 1)
  assert.ok(stateB.reports.every((r) => r.residentId === reg.json.user.refId), 'B sees only their own reports')
  assert.equal((await act(b, 'resident/update', { id: 'RES-402', patch: { name: 'Taken Over' } })).status, 403)
  // A resident's report is always filed under their own account, whatever the request says.
  const forged = await act(b, 'report/add', { category: 'other', location: 'Demo address, Purok 3', residentId: 'RES-402' })
  assert.equal(forged.status, 200)
  assert.ok(forged.json.data.reports.every((r) => r.residentId === reg.json.user.refId))
})

test('a driver cannot act on another truck, change another driver or edit their own details', async () => {
  const drv = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
  const adm = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
  const added = await act(adm, 'truck/add', { id: 'TRK-02', plateNumber: 'DEMO 002', type: 'Mini Compactor', model: '', capacityTons: 4, fuel: 'Diesel', status: 'active' })
  assert.equal(added.status, 200, added.json?.error)
  const state = (await call('/state', { token: adm })).json.data
  const own = state.trucks.find((t) => t.driverId === 'DRV-01')
  const other = state.trucks.find((t) => t.id !== own?.id)
  assert.ok(own && other)
  for (const type of ['sim/start', 'sim/stop', 'run/start', 'collection/clearAll'])
    if (ROLE_ACTIONS.driver.has(type)) assert.equal((await act(drv, type, { truckId: other.id })).status, 403, type)
  const otherDriver = state.drivers.find((d) => d.id !== 'DRV-01')
  assert.equal((await act(drv, 'driver/update', { id: otherDriver.id, patch: { status: 'standby' } })).status, 403)
  for (const patch of [{ name: 'New Name' }, { phone: '0917 000 0000' }, { account: 'active' }, { truckId: other.id }, { password: 'abcdefgh' }])
    assert.equal((await act(drv, 'driver/update', { id: 'DRV-01', patch })).status, 403, Object.keys(patch)[0])
})

test('sign-up accepts only the configured puroks (the same list as Profile → Edit)', async () => {
  const bad = await call('/auth/register', { body: { name: 'Ana Demo', phone: '0918 222 3344', street: 'Lot 1 Demo St', purok: 'Purok 99', password: 'demo-pass-1' } })
  assert.equal(bad.status, 400)
  const missing = await call('/auth/register', { body: { name: 'Ana Demo', phone: '0918 222 3344', street: 'Lot 1 Demo St', password: 'demo-pass-1' } })
  assert.equal(missing.status, 400)
  const ok = await call('/auth/register', { body: { name: 'Ana Demo', phone: '0918 222 3344', street: 'Lot 1 Demo St', purok: 'Purok 6', password: 'demo-pass-1' } })
  assert.equal(ok.status, 201)
  // The new account can edit its profile with the purok it signed up with.
  assert.equal((await act(ok.json.token, 'resident/update', { id: ok.json.user.refId, patch: { purok: 'Purok 6' } })).status, 200)
})
