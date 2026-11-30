// Phase 1 security: failed sign-in limits, password changes end other
// sessions, the token secret, production accounts, development-only demo
// sign-in, and no demo passwords in the website's code.
// Run with: npm test   (temporary databases; test clock)
import { test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { openDatabase, sqliteAdapter } from '../server/db.js'
import { createApi } from '../server/app.js'
import { signToken } from '../server/auth.js'
import { resolveSecret } from '../server/security.js'
import { createLoginLimiter } from '../server/loginLimiter.js'

const T0 = Date.parse('2026-12-02T01:00:00Z')
mock.timers.enable({ apis: ['Date'], now: T0 })
const dir = mkdtempSync(join(tmpdir(), 'cleantrack-auth-'))
const savedEnv = { ...process.env }
const restoreEnv = () => {
  for (const k of ['NODE_ENV', 'CLEANTRACK_SECRET', 'CLEANTRACK_DEMO_LOGIN', 'CLEANTRACK_ADMIN_PASSWORD', 'CLEANTRACK_ADMIN_EMAIL']) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
}

// A server that trusts X-Forwarded-For, so tests can act from different addresses.
async function startServer(env = {}) {
  restoreEnv()
  Object.assign(process.env, env)
  delete process.env.SMTP_HOST
  const db = openDatabase(join(dir, `${randomBytes(6).toString('hex')}.db`))
  const api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.set('trust proxy', true)
  app.use('/api', api.router)
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, { token, body, ip = '10.0.0.1' } = {}) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) }
  }
  const login = (role, identifier, password, ip) => call('/auth/login', { body: { role, identifier, password }, ip })
  const close = async () => {
    await new Promise((r) => server.close(r))
    await api.close()
  }
  return { api, db, call, login, close }
}

let srv
before(async () => {
  srv = await startServer()
})
after(async () => {
  await srv.close()
  restoreEnv()
  mock.timers.reset()
  rmSync(dir, { recursive: true, force: true })
})
const ADMIN = ['admin', 'admin@cleantrack.gov', 'SuperAdmin#2025']
const DRIVER = ['driver', 'driver.ortiz@cleantrack.ph', 'driver123']
const RESIDENT = ['resident', '0917 555 0192', 'resident123']

test('normal sign-in works for all three roles; wrong password and unknown account get the same answer', async () => {
  for (const [role, id, pw] of [ADMIN, DRIVER, RESIDENT]) {
    const r = await srv.login(role, id, pw, '10.1.0.1')
    assert.equal(r.status, 200, role)
    assert.ok(r.json.token)
    assert.ok(!JSON.stringify(r.json).includes(pw), 'password never returned')
  }
  const wrong = await srv.login('admin', 'admin@cleantrack.gov', 'nope', '10.1.0.2')
  const unknown = await srv.login('admin', 'nobody@cleantrack.gov', 'nope', '10.1.0.2')
  assert.equal(wrong.status, 401)
  assert.deepEqual(unknown, { ...unknown, status: 401 })
  assert.equal(wrong.json.error, unknown.json.error, 'does not reveal which accounts exist')
})

test('repeated failures lock the account temporarily; it opens again when the lock expires', async () => {
  const ip = '10.2.0.1'
  for (let i = 1; i <= 4; i++) assert.equal((await srv.login('driver', 'driver.ortiz@cleantrack.ph', `bad${i}`, ip)).status, 401)
  assert.equal((await srv.login('driver', 'driver.ortiz@cleantrack.ph', 'bad5', ip)).status, 401, '5th failure: still 401, now locked')
  const locked = await srv.login(...DRIVER, ip)
  assert.equal(locked.status, 429, 'even the right password waits during the lock')
  assert.match(locked.json.error, /Too many sign-in attempts\. Please wait 1 minute/)
  assert.equal(locked.headers.get('retry-after'), '60')
  // Same identifier written in upper case is the same account.
  assert.equal((await srv.login('driver', 'DRIVER.ORTIZ@cleantrack.ph', 'driver123', ip)).status, 429)

  mock.timers.setTime(T0 + 61_000)
  assert.equal((await srv.login(...DRIVER, ip)).status, 200, 'works after the lock expires')
  mock.timers.setTime(T0)
})

test('locks grow for each further failure, but never last forever', async () => {
  const lim = createLoginLimiter()
  const keys = { account: 'acct:x', ip: 'ip:x' }
  for (let i = 0; i < 5; i++) lim.recordFailure(keys)
  assert.equal(lim.retryAfter(['acct:x']), 60_000)
  lim.recordFailure(keys)
  assert.equal(lim.retryAfter(['acct:x']), 120_000)
  for (let i = 0; i < 10; i++) lim.recordFailure(keys)
  assert.equal(lim.retryAfter(['acct:x']), 15 * 60_000, 'capped at 15 minutes')
  mock.timers.setTime(Date.now() + 15 * 60_000 + 1)
  assert.equal(lim.retryAfter(['acct:x', 'ip:x']), 0, 'temporary')
  mock.timers.setTime(T0)
})

test('a successful sign-in clears earlier failures; other accounts are not affected', async () => {
  const ip = '10.3.0.1'
  for (let i = 0; i < 4; i++) await srv.login('resident', '0917 555 0192', `bad${i}`, ip)
  assert.equal((await srv.login(...RESIDENT, ip)).status, 200)
  for (let i = 0; i < 4; i++) assert.equal((await srv.login('resident', '0917 555 0192', `bad${i}`, ip)).status, 401, 'counter started again')
  // Same resident, phone written differently: same counter (no bypass).
  assert.equal((await srv.login('resident', '+63 917 555 0192', 'bad', ip)).status, 401)
  assert.equal((await srv.login('resident', '09175550192', 'resident123', ip)).status, 429)
  // A different account from the same address still signs in.
  assert.equal((await srv.login(...ADMIN, ip)).status, 200)
})

test('changing identifiers does not get around the limit: the address is limited; other addresses are not', async () => {
  const attacker = '10.4.0.1'
  for (let i = 0; i < 20; i++) await srv.login('admin', `guess${i}@example.com`, 'x', attacker)
  const blocked = await srv.login(...ADMIN, attacker)
  assert.equal(blocked.status, 429, 'address locked after 20 failures on any accounts')
  assert.equal((await srv.login(...ADMIN, '10.4.0.2')).status, 200, 'another address is fine')
  mock.timers.setTime(T0 + 15 * 60_000 + 1)
  assert.equal((await srv.login(...ADMIN, attacker)).status, 200, 'address lock is temporary')
  mock.timers.setTime(T0)
})

test('change password: current password required and limited; other sessions end; this one continues', async () => {
  const ip = '10.5.0.1'
  const phoneA = (await srv.login(...DRIVER, ip)).json.token
  const phoneB = (await srv.login(...DRIVER, '10.5.0.2')).json.token
  assert.equal((await srv.call('/auth/password', { body: { current: 'x', next: 'newpass1' } })).status, 401, 'signed-in users only')
  assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: '12345' }, ip })).status, 400, 'too short')
  assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: 'x'.repeat(129) }, ip })).status, 400, 'too long')
  assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: '      ' }, ip })).status, 400, 'only spaces')
  assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: 'driver123' }, ip })).status, 400, 'must differ')
  for (let i = 0; i < 5; i++) assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: `bad${i}`, next: 'newpass1' }, ip })).status, 400)
  assert.equal((await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: 'newpass1' }, ip })).status, 429, 'guessing the current password is limited too')
  mock.timers.setTime(T0 + 61_000)
  const changed = await srv.call('/auth/password', { token: phoneA, body: { current: 'driver123', next: 'newpass1' }, ip })
  assert.equal(changed.status, 200)
  assert.ok(changed.json.token && !JSON.stringify(changed.json).includes('newpass1'))
  assert.equal((await srv.call('/state', { token: phoneB })).status, 401, 'the other phone is signed out')
  assert.equal((await srv.call('/state', { token: phoneA })).status, 401, 'the old token of this phone too')
  assert.equal((await srv.call('/state', { token: changed.json.token })).status, 200, 'this session continues with the new token')
  assert.equal((await srv.login(...DRIVER, '10.5.0.3')).status, 401, 'old password no longer works')
  assert.equal((await srv.login('driver', DRIVER[1], 'newpass1', '10.5.0.3')).status, 200)
  // Passwords are stored hashed (scrypt), never as given.
  const stored = srv.db.raw.prepare("SELECT password_hash FROM accounts WHERE ref_id = 'DRV-01'").get().password_hash
  assert.match(stored, /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/)
  mock.timers.setTime(T0)
})

test('tokens not tied to the current password (older tokens) are refused', async () => {
  const secret = srv.db.raw.prepare("SELECT value FROM meta WHERE key = 'token_secret'").get().value
  const legacy = signToken(secret, { role: 'admin', refId: 'ADMIN', name: 'x' })
  assert.equal((await srv.call('/state', { token: legacy })).status, 401)
})

test('token secret: production requires a strong CLEANTRACK_SECRET; development keeps its stored one', async () => {
  const raw = new DatabaseSync(':memory:')
  raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const db = sqliteAdapter(raw)
  const quiet = { warn: () => {} }
  try {
    process.env.NODE_ENV = 'production'
    delete process.env.CLEANTRACK_SECRET
    await assert.rejects(() => resolveSecret(db, quiet), /CLEANTRACK_SECRET is not set/)
    for (const weak of ['short-secret', 'change-me-to-a-long-random-string']) {
      process.env.CLEANTRACK_SECRET = weak
      await assert.rejects(() => resolveSecret(db, quiet), (err) => /too short or a placeholder/.test(err.message) && !err.message.includes(weak), 'the value is never printed')
    }
    const good = randomBytes(32).toString('hex')
    process.env.CLEANTRACK_SECRET = good
    assert.equal(await resolveSecret(db, quiet), good)
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM meta').get().n, 0, 'production never stores a fallback secret')
    process.env.NODE_ENV = 'test'
    delete process.env.CLEANTRACK_SECRET
    const first = await resolveSecret(db, quiet)
    assert.equal(await resolveSecret(db, quiet), first, 'development: the stored secret stays the same (sessions survive)')
  } finally {
    restoreEnv()
  }
})

test('a new production database gets only an admin account from the environment, no demo accounts', async () => {
  const prodSecret = randomBytes(32).toString('hex')
  await assert.rejects(() => createApi({ db: (process.env.NODE_ENV = 'production', process.env.CLEANTRACK_SECRET = prodSecret, openDatabase(join(dir, 'prod-nopw.db'))), tickMs: 0 }), /CLEANTRACK_ADMIN_PASSWORD/)
  restoreEnv()
  const prod = await startServer({ NODE_ENV: 'production', CLEANTRACK_SECRET: prodSecret, CLEANTRACK_ADMIN_PASSWORD: 'Barangay-Admin-2026!', CLEANTRACK_DEMO_LOGIN: 'true' })
  try {
    assert.equal((await prod.login('admin', 'admin@cleantrack.gov', 'Barangay-Admin-2026!', '10.6.0.1')).status, 200)
    assert.equal((await prod.login(...ADMIN, '10.6.0.2')).status, 401, 'the public demo password does not exist here')
    assert.equal((await prod.login(...DRIVER, '10.6.0.3')).status, 401, 'no demo driver account')
    assert.equal(prod.db.raw.prepare('SELECT COUNT(*) n FROM accounts').get().n, 1)
    assert.deepEqual((await prod.call('/auth/demo')).json, { enabled: false }, 'demo sign-in is off in production even if the flag is set')
    assert.equal((await prod.call('/auth/demo', { body: { role: 'admin' } })).status, 404)
  } finally {
    await prod.close()
  }
})

test('demo sign-in: off by default; in development only when CLEANTRACK_DEMO_LOGIN=true', async () => {
  assert.deepEqual((await srv.call('/auth/demo')).json, { enabled: false })
  assert.equal((await srv.call('/auth/demo', { body: { role: 'admin' } })).status, 404)
  const dev = await startServer({ CLEANTRACK_DEMO_LOGIN: 'true' })
  try {
    assert.deepEqual((await dev.call('/auth/demo')).json, { enabled: true })
    const r = await dev.call('/auth/demo', { body: { role: 'driver' } })
    assert.equal(r.status, 200)
    assert.equal((await dev.call('/state', { token: r.json.token })).status, 200)
    assert.equal((await dev.call('/auth/demo', { body: { role: 'superuser' } })).status, 404)
  } finally {
    await dev.close()
    restoreEnv()
  }
})

test("the website's code holds no demo passwords", () => {
  const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]))
  const files = walk(join(import.meta.dirname, '../src')).filter((f) => /\.(js|jsx)$/.test(f))
  const secrets = ['SuperAdmin#2025', 'driver123', 'resident123']
  const leaks = files.filter((f) => secrets.some((x) => readFileSync(f, 'utf8').includes(x)))
  assert.deepEqual(leaks, [])
  assert.ok(!/password\s*:/.test(readFileSync(join(import.meta.dirname, '../src/data/users.js'), 'utf8')), 'users.js has no password fields')
})
