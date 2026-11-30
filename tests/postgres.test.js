// S1: CleanTrack on a real PostgreSQL database. Runs only through
//   npm run test:pg
// which starts a throwaway LOCAL PostgreSQL (Docker) and sets
// CLEANTRACK_TEST_PG_URL. Each test uses its own new database, dropped
// afterwards. Supabase or any non-local server is refused.
// Under `npm test` (no CLEANTRACK_TEST_PG_URL) the file is skipped.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import express from 'express'
import { openDatabase, SQLSTATE } from '../server/db.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openPostgres, PostgresSchemaError, POSTGRES_MIGRATIONS_DIR, supabaseMigrations } from '../server/dbPostgres.js'
import { findAccount, insertAccount, loadState, logLocation, recentLocations, saveState } from '../server/repository.js'
import { personnelError } from '../server/service.js'
import { queueEmail } from '../server/email.js'
import { createApi } from '../server/app.js'
import { hashPassword } from '../server/auth.js'
import { demoPasswords } from '../server/demoAccounts.js'
import { publicPasswordAccounts, UnsafeCredentialsError } from '../server/credentials.js'
import { POSTGRES_LOCKED_MESSAGE } from '../server/demoReset.js'

const BASE_URL = process.env.CLEANTRACK_TEST_PG_URL
const skip = BASE_URL ? false : 'PostgreSQL tests run with `npm run test:pg` (local throwaway database)'
if (BASE_URL) {
  const u = new URL(BASE_URL)
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname) || /supabase/i.test(BASE_URL)) throw new Error('Refused: PostgreSQL tests only run against a local database.')
}

const SECRET = randomBytes(32).toString('hex')
const ADMIN_PW = 'Private-Admin-Pass-2026'
const DRIVER_PW = 'Private-Driver-Pass-2026'
const RESIDENT_PW = 'Private-Resident-Pass-2026'
const ENV_KEYS = ['DATABASE_URL', 'CLEANTRACK_SECRET', 'CLEANTRACK_ADMIN_PASSWORD', 'CLEANTRACK_DEMO_DRIVER_PASSWORD', 'CLEANTRACK_DEMO_RESIDENT_PASSWORD', 'CLEANTRACK_DEMO_MODE', 'CLEANTRACK_DEMO_RESET', 'CLEANTRACK_DEMO_LOGIN', 'SMTP_HOST']
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

let admin // connection to the server's "postgres" database (creates/drops test databases)
const created = []
before(async () => {
  if (!BASE_URL) return
  admin = await openPostgres({ connectionString: BASE_URL, checkSchema: false, max: 2 })
})
after(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  if (!admin) return
  for (const name of created) await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  await admin.close()
})

/** A new, empty database; returns its connection string. */
async function newDatabase() {
  const name = `ct_test_${randomBytes(5).toString('hex')}`
  await admin.exec(`CREATE DATABASE "${name}"`)
  created.push(name)
  const u = new URL(BASE_URL)
  u.pathname = `/${name}`
  return u.toString()
}
/**
 * TEST DATABASES ONLY: deploys migration files the way the Supabase CLI does,
 * so these local databases look like a Supabase deployment. The history table
 * uses the CLI's own definition (supabase_migrations.schema_migrations:
 * version text PRIMARY KEY, statements text[], name text) and each file runs
 * with its history row in one transaction. (The CLI stores the file split
 * into statements; here the whole file is one element: the server reads only
 * `version`.) CleanTrack itself contains no code that writes this history.
 */
async function deployLikeSupabase(db, { versions = null } = {}) {
  await db.exec('CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text NOT NULL PRIMARY KEY); ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS statements text[]; ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS name text')
  for (const m of supabaseMigrations()) {
    if (versions && !versions.includes(m.version)) continue
    const sql = readFileSync(join(POSTGRES_MIGRATIONS_DIR, m.file), 'utf8')
    await db.transaction(async () => {
      await db.exec(sql)
      await db.run('INSERT INTO supabase_migrations.schema_migrations(version, name, statements) VALUES (?, ?, ?)', [m.version, m.name, [sql]])
    })
  }
}
/** A new database with the CleanTrack schema deployed (Supabase-style); returns { url, db }. */
async function migrated() {
  const url = await newDatabase()
  const db = await openPostgres({ connectionString: url, checkSchema: false })
  await deployLikeSupabase(db)
  return { url, db }
}
/** Deployment-like environment for the server (strict rules apply). */
function deployEnv(url, extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k]
  Object.assign(process.env, { DATABASE_URL: url, CLEANTRACK_SECRET: SECRET, CLEANTRACK_ADMIN_PASSWORD: ADMIN_PW, CLEANTRACK_DEMO_DRIVER_PASSWORD: DRIVER_PW, CLEANTRACK_DEMO_RESIDENT_PASSWORD: RESIDENT_PW, ...extra })
}
async function serve(api) {
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  const base = `http://localhost:${server.address().port}/api`
  const call = async (path, body, token) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const type = r.headers.get('content-type') ?? ''
    return { status: r.status, json: type.includes('json') ? await r.json() : null, bytes: type.startsWith('image/') ? Buffer.from(await r.arrayBuffer()) : null }
  }
  const login = async (role, identifier, password) => (await call('/auth/login', { role, identifier, password })).json?.token
  const act = (token, type, payload) => call('/actions', { type, payload }, token)
  return { api, call, login, act, close: async () => (await new Promise((r) => server.close(r)), await api.close()) }
}

// ---------- Schema and migrations ----------

test('schema: refused until Supabase has deployed every migration; accepted once the history matches', { skip }, async () => {
  const url = await newDatabase()
  await assert.rejects(openPostgres({ connectionString: url }), (e) => e instanceof PostgresSchemaError && /no Supabase migration history/.test(e.message))
  const db = await openPostgres({ connectionString: url, checkSchema: false })
  try {
    assert.deepEqual(supabaseMigrations().map((m) => m.version), ['20261126000000', '20261130000000'])
    await deployLikeSupabase(db)
    const checked = await openPostgres({ connectionString: url })
    await checked.close()
    assert.deepEqual((await db.all('SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version')).map((r) => [r.version, r.name]), [['20261126000000', 'cleantrack_schema'], ['20261130000000', 'order_columns']])
    const tables = (await db.all("SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).map((r) => [r.tablename, r.rowsecurity])
    assert.equal(tables.length, 28, '28 CleanTrack tables')
    assert.ok(tables.every(([, rls]) => rls === true), 'row level security on every table')
    assert.equal((await db.get("SELECT count(*) AS n FROM pg_policies WHERE schemaname = 'public'")).n, 0, 'no policies (server-only access)')
    for (const t of ['trucks', 'routes']) assert.ok(await db.get("SELECT 1 AS ok FROM information_schema.columns WHERE table_name = ? AND column_name = 'seq'", [t]), `${t}.seq`)
  } finally {
    await db.close()
  }
})

test('schema: a pending migration or an unknown version stops the server; the old CleanTrack history is ignored', { skip }, async () => {
  const url = await newDatabase()
  const db = await openPostgres({ connectionString: url, checkSchema: false })
  try {
    await deployLikeSupabase(db, { versions: ['20261126000000'] })
    // Rows in CleanTrack's old table (public.schema_migrations) must not count as deployed.
    await db.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', ['20261130000000_order_columns.sql', 'now'])
    const pendingErr = await openPostgres({ connectionString: url }).catch((e) => e)
    assert.ok(pendingErr instanceof PostgresSchemaError)
    assert.deepEqual(pendingErr.pending, ['20261130000000_order_columns.sql'])
    assert.equal(await db.get("SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'trucks' AND column_name = 'seq'"), undefined, 'the check changed nothing')
    await deployLikeSupabase(db, { versions: ['20261130000000'] })
    const ok = await openPostgres({ connectionString: url })
    await ok.close()
    // A version the code does not know (database ahead of the code): refused, never ignored.
    await db.run('INSERT INTO supabase_migrations.schema_migrations(version, name) VALUES (?, ?)', ['20261215000000', 'from_a_newer_release'])
    const before = JSON.stringify(await db.all('SELECT * FROM supabase_migrations.schema_migrations ORDER BY version'))
    const unknownErr = await openPostgres({ connectionString: url }).catch((e) => e)
    assert.ok(unknownErr instanceof PostgresSchemaError)
    assert.deepEqual(unknownErr.unknown, ['20261215000000'])
    assert.equal(JSON.stringify(await db.all('SELECT * FROM supabase_migrations.schema_migrations ORDER BY version')), before, 'history untouched (no repair)')
  } finally {
    await db.close()
  }
})

test('schema: the startup check works with a read-only role (it never writes)', { skip }, async () => {
  const { url, db } = await migrated()
  const role = `ct_ro_${randomBytes(3).toString('hex')}`
  const pw = randomBytes(12).toString('hex')
  try {
    // A login that can only read, and whose transactions are read-only.
    await db.exec(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'; ALTER ROLE ${role} SET default_transaction_read_only = on; GRANT USAGE ON SCHEMA supabase_migrations TO ${role}; GRANT SELECT ON supabase_migrations.schema_migrations TO ${role}`)
    const u = new URL(url)
    u.username = role
    u.password = pw
    const ro = await openPostgres({ connectionString: u.toString() })
    try {
      await assert.rejects(ro.run("INSERT INTO supabase_migrations.schema_migrations(version) VALUES ('1')"), (e) => e.code === '25006' || e.code === '42501', 'this role really cannot write')
    } finally {
      await ro.close()
    }
  } finally {
    await db.exec(`REVOKE ALL ON supabase_migrations.schema_migrations FROM ${role}; REVOKE USAGE ON SCHEMA supabase_migrations FROM ${role}`)
    await db.close()
  }
})

test('row level security: a browser role (anon) reads nothing', { skip }, async () => {
  const { db } = await migrated()
  try {
    await insertAccount(db, { id: 'ACC-T', role: 'admin', refId: 'ADMIN', email: 'x@example.test', passwordHash: 'scrypt:a:b' })
    const role = `anon_${randomBytes(3).toString('hex')}`
    await db.exec(`CREATE ROLE ${role} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`)
    const seen = await db.transaction(async () => {
      await db.exec(`SET LOCAL ROLE ${role}`)
      return (await db.get('SELECT count(*) AS n FROM accounts')).n
    })
    assert.equal(seen, 0, 'Supabase-style grants + RLS with no policies: no rows')
    assert.equal((await db.get('SELECT count(*) AS n FROM accounts')).n, 1, 'the server (table owner) sees the row')
  } finally {
    await db.close()
  }
})

// ---------- Adapter behaviour ----------

test('adapter: placeholders, bigint as numbers, bytea, transactions and savepoints', { skip }, async () => {
  const { db } = await migrated()
  try {
    assert.equal(db.dialect, 'postgres')
    await db.run("INSERT INTO meta (key, value) VALUES (?, ?), ('q?', 'it''s ?')", ['k1', 'v1'])
    assert.deepEqual((await db.all("SELECT key, value FROM meta WHERE key IN (?, 'q?') ORDER BY key COLLATE \"C\"", ['k1'])).map((r) => [r.key, r.value]), [['k1', 'v1'], ['q?', "it's ?"]])
    assert.deepEqual(await db.run('UPDATE meta SET value = ? WHERE key = ?', ['v2', 'k1']), { changes: 1 })
    await db.run("INSERT INTO truck_sessions (truck_id, paused_ms) VALUES ('TRK-01', ?)", [Number.MAX_SAFE_INTEGER])
    const s = await db.get('SELECT paused_ms FROM truck_sessions')
    assert.equal(s.paused_ms, Number.MAX_SAFE_INTEGER)
    assert.equal(typeof s.paused_ms, 'number')
    await db.run("UPDATE truck_sessions SET paused_ms = 9007199254740993")
    assert.equal((await db.get('SELECT paused_ms FROM truck_sessions')).paused_ms, '9007199254740993', 'beyond the safe range: kept exactly as text')
    const count = await db.get('SELECT count(*) AS n FROM meta')
    assert.equal(typeof count.n, 'number')
    const bytes = Buffer.from([0, 1, 254, 255])
    await db.run("INSERT INTO uploads (id, kind, owner_id, mime, data, size, uploaded_by, created_at) VALUES ('u1', 'report', 'RES-1', 'image/png', ?, 4, 'resident:RES-1', 'now')", [bytes])
    assert.deepEqual((await db.get("SELECT data FROM uploads WHERE id = 'u1'")).data, bytes)
    await assert.rejects(db.transaction(async () => {
      await db.run("INSERT INTO meta (key, value) VALUES ('gone', 'x')")
      throw new Error('stop')
    }))
    await db.transaction(async () => {
      await db.run("INSERT INTO meta (key, value) VALUES ('outer', 'x')")
      await assert.rejects(db.transaction(async () => {
        await db.run("INSERT INTO meta (key, value) VALUES ('inner', 'x')")
        throw new Error('inner')
      }))
    })
    assert.deepEqual((await db.all("SELECT key FROM meta WHERE key IN ('gone', 'outer', 'inner')")).map((r) => r.key), ['outer'])
  } finally {
    await db.close()
  }
})

test('adapter: a transaction is invisible to other connections until it commits', { skip }, async () => {
  const { db } = await migrated()
  try {
    let release
    const gate = new Promise((r) => (release = r))
    const tx = db.transaction(async () => {
      await db.run("INSERT INTO meta (key, value) VALUES ('pending', 'x')")
      await gate
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(await db.get("SELECT value FROM meta WHERE key = 'pending'"), undefined, 'not visible outside yet')
    release()
    await tx
    assert.equal((await db.get("SELECT value FROM meta WHERE key = 'pending'")).value, 'x')
  } finally {
    await db.close()
  }
})

test('errors: codes and constraint names kept; personnel rules give 409 / 400 like SQLite', { skip }, async () => {
  const { db } = await migrated()
  try {
    await insertAccount(db, { id: 'A1', role: 'driver', refId: 'DRV-1', email: 'Case@Example.test', passwordHash: 'h' })
    const dup = await insertAccount(db, { id: 'A2', role: 'driver', refId: 'DRV-2', email: 'case@example.TEST', passwordHash: 'h' }).catch((e) => e)
    assert.equal(dup.code, SQLSTATE.UNIQUE)
    assert.equal(dup.constraint, 'accounts_email', 'emails unique per role, ignoring case')
    assert.equal((await findAccount(db, 'driver', 'CASE@example.test'))?.id, 'A1', 'found ignoring case')

    await db.run("INSERT INTO trucks (id, plate_number, type, status) VALUES ('TRK-01', 'P', 'Mini', 'active')")
    await db.run("INSERT INTO drivers (id, name, status, shift, truck_id, active) VALUES ('DRV-1', 'One', 'standby', 'morning', 'TRK-01', 1)")
    const shift = await db.run("INSERT INTO drivers (id, name, status, shift) VALUES ('DRV-9', 'Bad', 'standby', 'night')").catch((e) => e)
    assert.equal(shift.code, SQLSTATE.CHECK)
    assert.equal(shift.constraint, 'drivers_shift_check')
    assert.equal(personnelError(shift).status, 400, 'invalid shift -> 400, not 500')
    const second = await db.run("INSERT INTO drivers (id, name, status, shift, truck_id, active) VALUES ('DRV-2', 'Two', 'standby', 'morning', 'TRK-01', 1)").catch((e) => e)
    assert.equal(second.constraint, 'drivers_one_per_shift')
    assert.equal(personnelError(second).status, 409)
    for (let i = 1; i <= 3; i++) await db.run("INSERT INTO crew_members (id, name, role, truck_id, status, created_at, shift) VALUES (?, 'C', 'Helper', 'TRK-01', 'active', 'now', 'morning')", [`CRW-${i}`])
    const full = await db.run("INSERT INTO crew_members (id, name, role, truck_id, status, created_at, shift) VALUES ('CRW-4', 'C', 'Helper', 'TRK-01', 'active', 'now', 'morning')").catch((e) => e)
    assert.equal(full.code, SQLSTATE.RAISED)
    assert.equal(personnelError(full).status, 409)
  } finally {
    await db.close()
  }
})

test('the same data loads identically from SQLite and PostgreSQL (types, order, empty values)', { skip }, async () => {
  for (const k of ENV_KEYS) delete process.env[k]
  const lite = openDatabase(':memory:')
  await (await createApi({ db: lite, tickMs: 0 })).close() // development seed
  const base = await loadState(lite)
  // Extra rows that exercise ordering, empty values and big numbers.
  const run = { ...base.runs[0], id: 'RUN-2026-11-30-01', date: '2026-11-30', status: 'completed', startedAt: '2026-11-30T00:00:00.000Z', endedAt: '2026-11-30T03:00:00.000Z', startedBy: 'driver', truckId: base.trucks[0].id, routeId: base.routes[0].id, routeName: base.routes[0].name, stops: base.routes[0].stops, special: false, scheduleId: null, results: { [base.routes[0].stops[1].id]: { status: 'collected', note: '', at: '2026-11-30T01:00:00.000Z', by: 'driver', byName: 'X', bags: null, simAt: 16090 } } }
  const state = {
    ...base,
    trucks: [{ ...base.trucks[0], id: 'TRK-10', routeId: null, driverId: null, maintenance: [{ date: '2026-11-01', type: 'Oil', odometerKm: 1200, notes: '' }] }, ...base.trucks],
    runs: [run, ...(base.runs ?? [])],
    residents: [...base.residents, { ...base.residents[0], id: 'RES-500', email: '', phone: '0918 000 0000', createdAt: null }],
    sessions: { ...base.sessions, [base.trucks[0].id]: { simulation: { status: 'paused', startedAt: '2026-11-30T00:00:00.000Z', pausedAt: '2026-11-30T00:10:00.000Z', stoppedAt: null, pausedMs: 744 }, activeRunId: null } },
  }
  await saveState(lite, state)
  const { db } = await migrated()
  try {
    await saveState(db, state)
    // Accounts are not part of saveState: copy them so drivers' sign-in status matches.
    for (const x of await lite.all('SELECT * FROM accounts')) await insertAccount(db, { id: x.id, role: x.role, refId: x.ref_id, email: x.email, phone: x.phone, passwordHash: x.password_hash, active: x.active === 1 })
    // savedAt is the time of each save (two saves, two times); everything else must be equal.
    const a = { ...(await loadState(lite)), savedAt: null }
    const b = { ...(await loadState(db)), savedAt: null }
    assert.deepEqual(b, a)
    assert.equal(b.runs[0].results[base.routes[0].stops[1].id].simAt, 16090)
    assert.equal(b.sessions[base.trucks[0].id].simulation.pausedMs, 744)
    assert.deepEqual(b.trucks.map((t) => t.id), ['TRK-10', ...base.trucks.map((t) => t.id)], 'saved order, not ID order')
    assert.equal(b.residents.at(0).createdAt, null, 'residents without a sign-up time first, as on SQLite')
  } finally {
    await db.close()
  }
})

// ---------- The whole server on PostgreSQL ----------

test('server on PostgreSQL: secure seed, sign-in, actions, photos, restart', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url)
  let srv = await serve(await createApi({ db, tickMs: 0 }))
  try {
    assert.deepEqual(await publicPasswordAccounts(db), [], 'no public demo password in the new database')
    assert.equal(await srv.login('admin', 'admin@cleantrack.gov', demoPasswords.admin), undefined)
    const adm = await srv.login('admin', 'ADMIN@CleanTrack.gov', ADMIN_PW)
    assert.ok(adm, 'admin signs in (email in any case)')
    const drv = await srv.login('driver', 'driver.ortiz@cleantrack.ph', DRIVER_PW)
    const res = await srv.login('resident', '0917 555 0192', RESIDENT_PW)
    assert.ok(drv && res)
    assert.deepEqual((await srv.call('/auth/demo')).json, { enabled: false })

    assert.equal((await srv.act(drv, 'run/start', {})).status, 200)
    const state = (await srv.call('/state', null, adm)).json.data
    const stop = state.route.stops.find((s, i) => i > 0)
    assert.equal((await srv.act(drv, 'collection/mark', { stopId: stop.id, status: 'collected' })).status, 200)
    const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')
    const rep = await srv.act(res, 'report/add', { category: 'missed', location: 'Sample address, Purok 2', description: 'Test report', photo: png })
    assert.equal(rep.status, 200)
    const photo = rep.json.data.reports[0].photo
    assert.match(photo, /^upl:[0-9a-f]{32}$/)
    const img = await srv.call(`/images/${photo.slice(4)}`, null, res)
    assert.equal(img.status, 200)
    assert.deepEqual(img.bytes, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), 'bytea round trip')
    assert.ok((await recentLocations(db, 5)).every((r) => typeof r.id === 'number' && r.source === 'SIMULATED'))
    assert.equal((await srv.call('/admin/email-log', null, adm)).status, 200)

    const before = await loadState(db)
    await srv.close()
    // Restart: a new connection pool and server, the same data.
    const db2 = await openPostgres({ connectionString: url })
    srv = await serve(await createApi({ db: db2, tickMs: 0 }))
    assert.deepEqual(await loadState(db2), before)
    const adm2 = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    assert.equal((await srv.call('/state', null, adm2)).json.data.runs[0].results[stop.id].status, 'collected')
  } finally {
    await srv.close()
    await db.close().catch(() => {})
  }
})

test('server on PostgreSQL: simultaneous actions all saved; a stale second server gets 409', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url)
  const a = await serve(await createApi({ db, tickMs: 0 }))
  const dbB = await openPostgres({ connectionString: url })
  const b = await serve(await createApi({ db: dbB, tickMs: 0 }))
  try {
    const adm = await a.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    const v0 = a.api.service.state.version
    const N = 10
    const results = await Promise.all(Array.from({ length: N }, (_, i) => a.act(adm, 'broadcast/add', { zone: 'All Puroks', subject: `Notice ${i}`, message: 'Simultaneous test message.', channels: ['App'] })))
    assert.deepEqual(results.map((r) => r.status), Array(N).fill(200))
    assert.equal(a.api.service.state.version, v0 + N)
    assert.equal((await loadState(db)).broadcasts.filter((x) => x.subject.startsWith('Notice ')).length, N)
    // Server B loaded the data before A's saves: it must not overwrite them.
    const admB = await b.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    const stale = await b.act(admB, 'settings/update', { completionTarget: 70 })
    assert.equal(stale.status, 409)
    assert.match(stale.json.error, /another CleanTrack server/)
    assert.equal((await loadState(db)).broadcasts.filter((x) => x.subject.startsWith('Notice ')).length, N, 'nothing lost')
  } finally {
    await a.close()
    await b.close()
    await db.close().catch(() => {})
    await dbB.close().catch(() => {})
  }
})

test('server on PostgreSQL: Demo Reset is locked; email events are logged once', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url, { CLEANTRACK_DEMO_RESET: 'true' })
  const srv = await serve(await createApi({ db, tickMs: 0 }))
  try {
    const adm = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    assert.deepEqual((await srv.call('/admin/reset', null, adm)).json, { allowed: false, reason: POSTGRES_LOCKED_MESSAGE })
    const version = srv.api.service.state.version
    const r = await srv.call('/admin/reset', { confirm: 'RESET DEMO DATA' }, adm)
    assert.equal(r.status, 403)
    assert.equal(srv.api.service.state.version, version, 'nothing saved')
    const email = { eventKey: 'test:once', to: 'someone@example.test', subject: 'S', body: 'B' }
    assert.equal(await queueEmail(db, email), true)
    assert.equal(await queueEmail(db, email), false, 'the same event is never queued twice')
  } finally {
    await srv.close()
  }
})

test('server on PostgreSQL: refuses to start with a public demo password; changes nothing', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url)
  await (await createApi({ db, tickMs: 0 })).close()
  // Someone sets a public demo password directly in the database.
  await db.run("UPDATE accounts SET password_hash = ? WHERE id = 'ACC-ADMIN'", [hashPassword(demoPasswords.admin)])
  const before = JSON.stringify(await db.all('SELECT * FROM accounts ORDER BY id'))
  const db2 = await openPostgres({ connectionString: url })
  const err = await createApi({ db: db2, tickMs: 0 }).catch((e) => e)
  await db2.close()
  assert.ok(err instanceof UnsafeCredentialsError)
  assert.deepEqual(err.accounts, ['ACC-ADMIN'])
  assert.equal(JSON.stringify(await db.all('SELECT * FROM accounts ORDER BY id')), before)
  // Without CLEANTRACK_SECRET a PostgreSQL server does not start either.
  delete process.env.CLEANTRACK_SECRET
  const db3 = await openPostgres({ connectionString: url })
  await assert.rejects(createApi({ db: db3, tickMs: 0 }), /CLEANTRACK_SECRET is not set/)
  await db3.close()
  await db.close()
})

test('saves on PostgreSQL send few statements (changed tables only)', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url)
  const srv = await serve(await createApi({ db, tickMs: 0 }))
  try {
    const adm = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    // The first save after loading rewrites everything (no fingerprints yet).
    await srv.act(adm, 'settings/update', { completionTarget: 80 })
    let statements = 0
    for (const m of ['get', 'all', 'run', 'exec']) {
      const orig = db[m].bind(db)
      db[m] = (...args) => (statements++, orig(...args))
    }
    const times = []
    for (let i = 0; i < 20; i++) {
      const t = performance.now()
      assert.equal((await srv.act(adm, 'broadcast/add', { zone: 'All Puroks', subject: `Speed ${i}`, message: 'Timing test message.', channels: ['App'] })).status, 200)
      times.push(performance.now() - t)
    }
    const perAction = statements / 20
    times.sort((x, y) => x - y)
    const p95 = times[Math.ceil(times.length * 0.95) - 1]
    console.log(`  PostgreSQL (local): ${perAction.toFixed(1)} queries per action (incl. sign-in check), p95 ${p95.toFixed(1)} ms`)
    assert.ok(perAction <= 12, `queries per action: ${perAction}`)
  } finally {
    await srv.close()
  }
})

test('location history keeps exact numbers', { skip }, async () => {
  const { db } = await migrated()
  try {
    await logLocation(db, { lat: 14.512742, lng: 121.069922, status: 'running', runId: 'RUN-1', event: 'test', truckId: 'TRK-01' })
    const [row] = await recentLocations(db, 1, 'TRK-01')
    assert.equal(row.lat, 14.512742)
    assert.equal(row.lng, 121.069922)
    assert.equal(typeof row.id, 'number')
  } finally {
    await db.close()
  }
})

test('logs: a real PostgreSQL error (row values in its detail) is logged by code and name only', { skip }, async (t) => {
  const { inspect } = await import('node:util')
  const { url, db } = await migrated()
  deployEnv(url)
  const email = 'private.person@example.test'
  const hash = hashPassword('Another-Private-Pass-1')
  // The real driver error: "Failing row contains (..., email, ..., hash, ...)".
  const real = await db.run('INSERT INTO accounts (id, role, ref_id, email, password_hash, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)', ['ACC-X', 'superuser', 'X', email, hash, 'now']).catch((e) => e)
  assert.equal(real.code, SQLSTATE.CHECK)
  assert.equal(real.constraint, 'accounts_role_check')
  const dump = inspect(real, { depth: 10, showHidden: true }) + JSON.stringify(real)
  assert.ok(!dump.includes(email) && !dump.includes(hash), 'no row values in the error object')

  const logged = []
  t.mock.method(console, 'error', (...args) => logged.push(args.map(String).join(' ')))
  const srv = await serve(await createApi({ db, tickMs: 0 }))
  try {
    const adm = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    // The next read hits the same real constraint error.
    const all = db.all.bind(db)
    db.all = async () => {
      db.all = all
      await db.run('INSERT INTO accounts (id, role, ref_id, email, password_hash, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)', ['ACC-Y', 'superuser', 'Y', email, hash, 'now'])
    }
    const r = await srv.call('/state', null, adm)
    assert.equal(r.status, 500)
    assert.ok(!JSON.stringify(r.json).includes(email))
    const line = logged.find((l) => l.startsWith('CleanTrack API error:'))
    assert.match(line, /DatabaseError \(postgres\) code=23514 constraint=accounts_role_check table=accounts/)
    const all2 = logged.join('\n')
    for (const secret of [email, hash, ADMIN_PW, SECRET, url, new URL(url).password]) assert.ok(!all2.includes(secret), 'nothing sensitive logged')
  } finally {
    await srv.close()
  }
})

test('logs: connection failures never show the connection string or password', { skip }, async () => {
  const u = new URL(BASE_URL)
  u.port = '1' // nothing listens there
  const err = await openPostgres({ connectionString: u.toString() }).catch((e) => e)
  assert.ok(err instanceof Error)
  assert.match(err.message, /Could not connect to PostgreSQL/)
  const { inspect } = await import('node:util')
  const dump = inspect(err, { depth: 10, showHidden: true })
  assert.ok(!dump.includes(u.password) && !dump.includes(u.toString()), 'no password or URL in the error')
})
