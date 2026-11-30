// S1: the public demo passwords (server/demoAccounts.js) never reach a
// PostgreSQL or demo-mode deployment. Demo mode applies the same rules as
// PostgreSQL, so this runs on temporary SQLite files (no database server).
// Run with: npm test
import { test, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { demoPasswords } from '../server/demoAccounts.js'
import { credentialProblem, publicPasswordAccounts, UnsafeCredentialsError } from '../server/credentials.js'
import { demoLoginEnabled, passwordMinimum, passwordProblem, strictCredentials } from '../server/security.js'

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-cred-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const KEYS = ['NODE_ENV', 'DATABASE_URL', 'CLEANTRACK_DEMO_MODE', 'CLEANTRACK_SECRET', 'CLEANTRACK_ADMIN_PASSWORD', 'CLEANTRACK_ADMIN_EMAIL', 'CLEANTRACK_DEMO_DRIVER_PASSWORD', 'CLEANTRACK_DEMO_RESIDENT_PASSWORD', 'CLEANTRACK_DEMO_LOGIN', 'SMTP_HOST']
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
const setEnv = (env) => {
  for (const k of KEYS) delete process.env[k]
  process.env.NODE_ENV = 'test'
  Object.assign(process.env, env)
}
afterEach(() => {
  for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
})

const SECRET = randomBytes(32).toString('hex')
const ADMIN_PW = 'Private-Admin-Pass-2026'
const DRIVER_PW = 'Private-Driver-Pass-2026'
const newDb = () => openDatabase(join(dir, `${randomBytes(6).toString('hex')}.db`))
const counts = (db) => ({
  accounts: db.raw.prepare('SELECT COUNT(*) n FROM accounts').get().n,
  seeded: Boolean(db.raw.prepare("SELECT 1 FROM meta WHERE key = 'seeded_at'").get()),
})
const PUBLIC = Object.values(demoPasswords)
const noPasswordIn = (message) => [...PUBLIC, ADMIN_PW, DRIVER_PW].every((p) => !message.includes(p))

async function serve(api) {
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, body, token) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json().catch(() => null) }
  }
  return { call, close: async () => (await new Promise((r) => server.close(r)), await api.close()) }
}

test('strict rules apply on PostgreSQL (DATABASE_URL) and in demo mode only', () => {
  setEnv({})
  assert.equal(strictCredentials(), false)
  assert.equal(passwordMinimum(), 6)
  setEnv({ CLEANTRACK_DEMO_MODE: 'true' })
  assert.equal(strictCredentials(), true)
  assert.equal(passwordMinimum(), 12)
  assert.match(passwordProblem('elevenchars'), /at least 12 characters/)
  assert.equal(passwordProblem('twelve-chars'), null)
  setEnv({ DATABASE_URL: 'postgres://cleantrack@127.0.0.1:1/never-connected' })
  assert.equal(strictCredentials(), true)
  setEnv({ DATABASE_URL: 'postgres://cleantrack@127.0.0.1:1/never-connected', CLEANTRACK_DEMO_LOGIN: 'true' })
  assert.equal(demoLoginEnabled(), false, 'password-free demo sign-in is development-only')
})

test('deployed passwords: at least 12 characters and never a public demo password', () => {
  setEnv({ CLEANTRACK_DEMO_MODE: 'true' })
  for (const p of PUBLIC) assert.match(credentialProblem(p), /at least 12 characters|public demo passwords/)
  assert.match(credentialProblem('short-pass'), /at least 12/)
  assert.equal(credentialProblem(ADMIN_PW), null)
})

test('demo mode: startup refuses without CLEANTRACK_SECRET, before anything is written', async () => {
  setEnv({ CLEANTRACK_DEMO_MODE: 'true', CLEANTRACK_ADMIN_PASSWORD: ADMIN_PW })
  const db = newDb()
  await assert.rejects(createApi({ db, tickMs: 0 }), /CLEANTRACK_SECRET is not set/)
  assert.deepEqual(counts(db), { accounts: 0, seeded: false })
})

test('demo mode: a new database needs a private admin password (never a public demo one)', async () => {
  for (const [pw, why] of [[undefined, /it is not set/], ['short-pw', /at least 12 characters/], [demoPasswords.admin, /at least 12 characters|public demo passwords/]]) {
    setEnv({ CLEANTRACK_DEMO_MODE: 'true', CLEANTRACK_SECRET: SECRET, ...(pw ? { CLEANTRACK_ADMIN_PASSWORD: pw } : {}) })
    const db = newDb()
    const err = await createApi({ db, tickMs: 0 }).catch((e) => e)
    assert.ok(err instanceof Error, 'refused')
    assert.match(err.message, /CLEANTRACK_ADMIN_PASSWORD/)
    assert.match(err.message, why)
    assert.ok(noPasswordIn(err.message), 'no password in the message')
    assert.deepEqual(counts(db), { accounts: 0, seeded: false }, 'nothing written (one transaction)')
  }
  // A public demo password for the optional demo driver account is refused too.
  setEnv({ CLEANTRACK_DEMO_MODE: 'true', CLEANTRACK_SECRET: SECRET, CLEANTRACK_ADMIN_PASSWORD: ADMIN_PW, CLEANTRACK_DEMO_DRIVER_PASSWORD: demoPasswords.resident })
  const db = newDb()
  await assert.rejects(createApi({ db, tickMs: 0 }), /CLEANTRACK_DEMO_DRIVER_PASSWORD is not usable/)
  assert.deepEqual(counts(db), { accounts: 0, seeded: false })
})

test('demo mode: accounts come only from private environment passwords; the public ones never work', async () => {
  setEnv({ CLEANTRACK_DEMO_MODE: 'true', CLEANTRACK_SECRET: SECRET, CLEANTRACK_ADMIN_PASSWORD: ADMIN_PW, CLEANTRACK_DEMO_DRIVER_PASSWORD: DRIVER_PW, CLEANTRACK_DEMO_LOGIN: 'true' })
  const db = newDb()
  const srv = await serve(await createApi({ db, tickMs: 0 }))
  try {
    assert.deepEqual(db.raw.prepare('SELECT id FROM accounts ORDER BY id').all().map((r) => r.id), ['ACC-ADMIN', 'ACC-DRV-01'], 'no resident account without its own password')
    assert.deepEqual(await publicPasswordAccounts(db), [])
    const admin = await srv.call('/auth/login', { role: 'admin', identifier: 'admin@cleantrack.gov', password: ADMIN_PW })
    assert.equal(admin.status, 200)
    assert.equal((await srv.call('/auth/login', { role: 'admin', identifier: 'admin@cleantrack.gov', password: demoPasswords.admin })).status, 401)
    assert.equal((await srv.call('/auth/login', { role: 'driver', identifier: 'driver.ortiz@cleantrack.ph', password: DRIVER_PW })).status, 200)
    assert.equal((await srv.call('/auth/login', { role: 'driver', identifier: 'driver.ortiz@cleantrack.ph', password: demoPasswords.driver })).status, 401)
    assert.deepEqual((await srv.call('/auth/demo')).json, { enabled: false }, 'password-free demo sign-in is off')
    assert.equal((await srv.call('/auth/demo', { role: 'admin' })).status, 404)
    // New passwords need 12 characters here.
    const reg = (password) => srv.call('/auth/register', { name: 'Test Resident', phone: '0918 777 1234', street: 'Lot 3 Sample St', purok: 'Purok 1', password })
    const short = await reg('eight-ch')
    assert.equal(short.status, 400)
    assert.match(short.json.error, /at least 12 characters/)
    assert.equal((await reg('a-private-passphrase')).status, 201)
    const change = await srv.call('/auth/password', { current: ADMIN_PW, next: 'short-one' }, admin.json.token)
    assert.equal(change.status, 400)
    assert.match(change.json.error, /12/)
  } finally {
    await srv.close()
  }
})

test('demo mode: an existing database with public demo passwords is refused and not changed', async () => {
  // Made in development mode: the demo accounts have the public passwords.
  setEnv({})
  const path = join(dir, 'dev-made.db')
  await (await createApi({ db: openDatabase(path), tickMs: 0 })).close()
  const db = openDatabase(path)
  const before = JSON.stringify(db.raw.prepare('SELECT * FROM accounts ORDER BY id').all()) + JSON.stringify(db.raw.prepare('SELECT * FROM meta ORDER BY key').all())
  setEnv({ CLEANTRACK_DEMO_MODE: 'true', CLEANTRACK_SECRET: SECRET })
  const err = await createApi({ db, tickMs: 0 }).catch((e) => e)
  assert.ok(err instanceof UnsafeCredentialsError)
  assert.deepEqual(err.accounts.sort(), ['ACC-ADMIN', 'ACC-DRV-01', 'ACC-RES-402'])
  assert.ok(noPasswordIn(err.message) && !/scrypt:/.test(err.message), 'no password or hash in the message')
  const now = JSON.stringify(db.raw.prepare('SELECT * FROM accounts ORDER BY id').all()) + JSON.stringify(db.raw.prepare('SELECT * FROM meta ORDER BY key').all())
  assert.equal(now, before, 'accounts and meta unchanged')
})
