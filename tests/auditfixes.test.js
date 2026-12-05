// System audit fixes: the office can set a new password for a resident who
// forgot theirs; residents cannot control the (simulated) truck; a route's
// short name is optional when editing.
// Run with: npm test   (temporary in-memory database)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

// A Wednesday (collection day), Manila morning.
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
const login = async (role, identifier, password) => call('/auth/login', { body: { role, identifier, password } })
const act = (token, type, payload) => call('/actions', { token, body: { type, payload } })

test('the office sets a new password for a resident; old password and old sessions stop working', async () => {
  const admin = (await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')).json.token
  const resident = (await login('resident', '0917 555 0192', 'resident123')).json.token
  const driver = (await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')).json.token
  const versionBefore = (await call('/state', { token: admin })).json.version

  // Only the office may do this; the password rules apply.
  assert.equal((await act(resident, 'resident/setPassword', { residentId: 'RES-402', password: 'hacked-pass' })).status, 403)
  assert.equal((await act(driver, 'resident/setPassword', { residentId: 'RES-402', password: 'hacked-pass' })).status, 403)
  assert.equal((await act(admin, 'resident/setPassword', { residentId: 'RES-402', password: '123' })).status, 400)
  assert.equal((await act(admin, 'resident/setPassword', { residentId: 'RES-402', password: 'x'.repeat(129) })).status, 400)
  assert.equal((await act(admin, 'resident/setPassword', { residentId: 'RES-402', password: '        ' })).status, 400)
  assert.equal((await act(admin, 'resident/setPassword', { residentId: 'RES-404', password: 'Fresh-Start-1' })).status, 404)
  assert.equal((await login('resident', '0917 555 0192', 'resident123')).status, 200, 'refused attempts changed nothing')

  const ok = await act(admin, 'resident/setPassword', { residentId: 'RES-402', password: 'Fresh-Start-1' })
  assert.equal(ok.status, 200)
  assert.ok(!JSON.stringify(ok.json).includes('Fresh-Start-1'), 'the password is not sent back')
  assert.ok(ok.json.version > versionBefore)
  const saved = JSON.stringify(db.raw.prepare('SELECT * FROM meta').all()) + JSON.stringify(db.raw.prepare('SELECT * FROM residents').all())
  assert.ok(!saved.includes('Fresh-Start-1'), 'the password is not stored in the shared data')

  assert.equal((await call('/state', { token: resident })).status, 401, "the resident's old session ended")
  assert.equal((await login('resident', '0917 555 0192', 'resident123')).status, 401, 'old password no longer works')
  const fresh = await login('resident', '0917 555 0192', 'Fresh-Start-1')
  assert.equal(fresh.status, 200, 'new password works')
  assert.equal((await call('/state', { token: fresh.json.token })).status, 200)
  assert.equal((await call('/state', { token: admin })).status, 200, "the office's own session continues")
  assert.equal((await call('/state', { token: driver })).status, 200, 'other accounts are not affected')
})

test('residents cannot start or stop the simulated truck (only the driver and the office)', async () => {
  const resident = (await login('resident', 'maria.santos@email.com', 'Fresh-Start-1')).json.token
  for (const type of ['sim/start', 'sim/pause', 'sim/stop', 'run/start']) assert.equal((await act(resident, type, {})).status, 403, type)
  const driver = (await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')).json.token
  assert.equal((await act(driver, 'sim/start', {})).status, 200)
})

test('a route short name is optional when editing; screens fall back to the route name', async () => {
  const admin = (await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')).json.token
  const route = (await call('/state', { token: admin })).json.data.routes[0]
  const res = await act(admin, 'route/update', { routeId: route.id, name: route.name, shortName: '', startTime: route.startTime })
  assert.equal(res.status, 200)
  assert.equal(res.json.data.routes.find((r) => r.id === route.id).shortName, '')
  assert.equal((await act(admin, 'route/update', { routeId: route.id, name: route.name, shortName: 'x'.repeat(41), startTime: route.startTime })).status, 400)
  assert.equal((await act(admin, 'route/update', { routeId: route.id, name: route.name, shortName: 'Purok Loop', startTime: route.startTime })).status, 200)
})

test('a route can be renamed without a start time (collection times come from its schedules)', async () => {
  const admin = (await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')).json.token
  const route = (await call('/state', { token: admin })).json.data.routes[0]
  const res = await act(admin, 'route/update', { routeId: route.id, name: 'Renamed Route', shortName: '' })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  const saved = res.json.data.routes.find((r) => r.id === route.id)
  assert.equal(saved.name, 'Renamed Route')
  assert.equal(saved.startTime, route.startTime, 'not sent: the saved start time stays')
  assert.equal((await act(admin, 'route/update', { routeId: route.id, name: route.name, shortName: '', startTime: '' })).status, 200, 'empty clears it')
  assert.equal((await act(admin, 'route/update', { routeId: route.id, name: route.name, shortName: '', startTime: 'noon' })).status, 400, 'an invalid time is still refused')
})
