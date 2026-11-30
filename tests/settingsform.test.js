// Missing or null optional settings (Barangay Name, Office Phone): the Admin
// Settings form and the server must cope, and nothing is invented.
// Run with: npm test   (in-memory database only)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { checkTextSettings, textSetting } from '../src/admin/settingsForm.js'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

test('textSetting: missing, null or non-text values show as an empty field', () => {
  assert.equal(textSetting(undefined), '')
  assert.equal(textSetting(null), '')
  assert.equal(textSetting(42), '')
  assert.equal(textSetting(' Sample '), ' Sample ', 'text is shown as stored')
})

test('checkTextSettings: never fails on missing or null values, and leaves unset settings unset', () => {
  for (const draft of [{}, { barangayName: null, officePhone: null }, { barangayName: undefined }]) {
    const { patch, errors } = checkTextSettings(draft, {})
    assert.deepEqual(errors, {}, JSON.stringify(draft))
    assert.deepEqual(patch, {}, 'not stored and left empty: nothing is written (no invented value)')
  }
  // Stored as null in the database: treated the same as missing.
  assert.deepEqual(checkTextSettings({ barangayName: '' }, { barangayName: null }).patch, {})
  // Typing only spaces into an unset setting still writes nothing.
  assert.deepEqual(checkTextSettings({ barangayName: '   ' }, {}).patch, {})
})

test('checkTextSettings: normal validation is unchanged when a value is supplied', () => {
  assert.deepEqual(checkTextSettings({ barangayName: '  Sample Barangay  ', officePhone: ' (02) 8123 4567 ' }, {}), {
    patch: { barangayName: 'Sample Barangay', officePhone: '(02) 8123 4567' },
    errors: {},
  })
  assert.match(checkTextSettings({ barangayName: 'Ab' }, {}).errors.barangayName, /at least 3 characters/)
  assert.match(checkTextSettings({ officePhone: 'call me' }, {}).errors.officePhone, /digits, spaces/)
  // A stored value that is cleared is saved as empty (unchanged behaviour).
  assert.deepEqual(checkTextSettings({ barangayName: '', officePhone: '' }, { barangayName: 'Old', officePhone: '123 4567' }).patch, { barangayName: '', officePhone: '' })
})

test('server: a database without barangayName/officePhone loads, saves other settings, and still has no such rows', async () => {
  delete process.env.SMTP_HOST
  const db = openDatabase(':memory:')
  await (await createApi({ db, tickMs: 0 })).close() // development seed (demo data)
  // The planned Supabase import leaves these two settings out until they are verified.
  await db.run("DELETE FROM settings WHERE key IN ('barangayName', 'officePhone')")
  const api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, { token, body } = {}) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  const login = async (role, identifier, password) => (await call('/auth/login', { body: { role, identifier, password } })).json?.token
  const keys = async () => (await db.all('SELECT key FROM settings ORDER BY key')).map((r) => r.key)
  try {
    const admin = await login('admin', 'admin@cleantrack.gov', 'SuperAdmin#2025')
    const driver = await login('driver', 'driver.ortiz@cleantrack.ph', 'driver123')
    const resident = await login('resident', '0917 555 0192', 'resident123')
    assert.ok(admin && driver && resident)
    // All three apps load their data.
    for (const token of [admin, driver, resident]) {
      const state = await call('/state', { token })
      assert.equal(state.status, 200)
      assert.equal(state.json.data.settings.barangayName, undefined, 'not invented')
    }
    // The Admin page saves the other settings: accepted, and no barangayName row appears.
    const saved = await call('/actions', { token: admin, body: { type: 'settings/update', payload: { completionTarget: 80, autoPickupCheck: false } } })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.data.settings.completionTarget, 80)
    assert.ok(!(await keys()).includes('barangayName') && !(await keys()).includes('officePhone'), 'no artificial setting written')
    // Role rules unchanged: a driver or resident cannot change settings.
    for (const token of [driver, resident]) assert.equal((await call('/actions', { token, body: { type: 'settings/update', payload: { completionTarget: 60 } } })).status, 403)
    // Entering a value later works as before (validated, trimmed).
    assert.equal((await call('/actions', { token: admin, body: { type: 'settings/update', payload: { barangayName: 'Ab' } } })).status, 400)
    const named = await call('/actions', { token: admin, body: { type: 'settings/update', payload: { barangayName: '  Test Value  ' } } })
    assert.equal(named.status, 200)
    assert.equal(named.json.data.settings.barangayName, 'Test Value')
  } finally {
    await new Promise((r) => server.close(r))
    await api.close()
  }
})
