// Phase 5.5 hardening: sign-up limit per network address, basic security
// headers, and CLEANTRACK_TICK_MS (0 = background job off) in the real
// production entry point. Temporary SQLite databases only; DATABASE_URL and
// other database settings are removed from every child process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { openDatabase } from '../server/db.js'
import { createApi, tickMsFromEnv } from '../server/app.js'
import { createLoginLimiter } from '../server/loginLimiter.js'

const REPO = join(import.meta.dirname, '..')

test('CLEANTRACK_TICK_MS: unset = 15 s, 0 = off, at least 1000 ms otherwise; bad values refused', () => {
  assert.equal(tickMsFromEnv(undefined), 15_000)
  assert.equal(tickMsFromEnv(''), 15_000)
  assert.equal(tickMsFromEnv('0'), 0)
  assert.equal(tickMsFromEnv('1500'), 1500)
  for (const bad of ['abc', '-5', '999', '1500.5', 'NaN']) assert.throws(() => tickMsFromEnv(bad), /CLEANTRACK_TICK_MS/, bad)
})

async function serve(api) {
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  return { base: `http://localhost:${server.address().port}/api`, close: async () => (await new Promise((r) => server.close(r)), await api.close()) }
}

test('sign-ups are limited per network address; API responses carry basic security headers', async () => {
  delete process.env.SMTP_HOST
  const srv = await serve(await createApi({ db: openDatabase(':memory:'), tickMs: 0, signupLimiter: createLoginLimiter({ ipMax: 3 }) }))
  try {
    const register = (i) =>
      fetch(`${srv.base}/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `Demo Person${'x'.repeat(i)}`, phone: `0918 333 44${String(10 + i)}`, street: 'Lot 1 Demo St', purok: 'Purok 1', password: 'demo-pass-1' }) })
    assert.equal((await register(1)).status, 201)
    assert.equal((await register(1)).status, 409, 'a failed attempt still counts')
    assert.equal((await register(2)).status, 201)
    const locked = await register(3)
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers.get('retry-after')) > 0)
    assert.match((await locked.json()).error, /Too many sign-ups/)
    // Sign-in is not affected by the sign-up limit.
    const login = await fetch(`${srv.base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'admin', identifier: 'admin@cleantrack.gov', password: 'SuperAdmin#2025' }) })
    assert.equal(login.status, 200)
    for (const h of [['x-content-type-options', 'nosniff'], ['x-frame-options', 'DENY'], ['referrer-policy', 'same-origin']]) assert.equal(login.headers.get(h[0]), h[1], h[0])
  } finally {
    await srv.close()
  }
})

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

// Starts `node server/index.js` on a temporary SQLite file; resolves with its output once it is up (or has exited).
function startIndex(extraEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'cleantrack-index-'))
  const env = { ...process.env, NODE_ENV: 'production', DB_PATH: join(dir, 'test.db'), CLEANTRACK_SECRET: randomBytes(32).toString('hex'), CLEANTRACK_ADMIN_PASSWORD: randomBytes(12).toString('hex'), ...extraEnv }
  for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'SUPABASE_URL', 'SUPABASE_DB_URL', 'SMTP_HOST']) delete env[k]
  const child = spawn(process.execPath, ['server/index.js'], { cwd: REPO, env })
  let out = ''
  const done = new Promise((resolve) => {
    const check = () => /CleanTrack running|did not start/.test(out) && resolve()
    child.stdout.on('data', (d) => ((out += d), check()))
    child.stderr.on('data', (d) => ((out += d), check()))
    child.on('exit', () => resolve())
  })
  return {
    child,
    ready: done.then(() => out),
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r))
        child.kill('SIGTERM')
        await exited
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('production entry point: CLEANTRACK_TICK_MS=0 turns the background job off; pages carry security headers', async () => {
  const port = await freePort()
  const srv = startIndex({ PORT: String(port), CLEANTRACK_TICK_MS: '0' })
  try {
    const out = await srv.ready
    assert.match(out, /background job OFF/)
    assert.match(out, /CleanTrack running .*\(SQLite database\)/)
    const page = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(page.headers.get('referrer-policy'), 'same-origin')
    const api = await fetch(`http://127.0.0.1:${port}/api/auth/demo`)
    assert.deepEqual(await api.json(), { enabled: false })
  } finally {
    await srv.stop()
  }
})

test('production entry point: an invalid CLEANTRACK_TICK_MS stops startup with a clear message; the default keeps the job on', async () => {
  const bad = startIndex({ PORT: String(await freePort()), CLEANTRACK_TICK_MS: '50' })
  try {
    const out = await bad.ready
    assert.match(out, /did not start: .*CLEANTRACK_TICK_MS must be 0/)
    await new Promise((r) => (bad.child.exitCode !== null ? r() : bad.child.once('exit', r)))
    assert.equal(bad.child.exitCode, 1)
  } finally {
    await bad.stop()
  }
  const ok = startIndex({ PORT: String(await freePort()), CLEANTRACK_TICK_MS: '' })
  try {
    const out = await ok.ready
    assert.match(out, /CleanTrack running/)
    assert.doesNotMatch(out, /background job OFF/)
  } finally {
    await ok.stop()
  }
})
