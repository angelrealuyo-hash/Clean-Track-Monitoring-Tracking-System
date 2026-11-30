// S1: the database adapter layer (server/db.js) and the backend changes made
// for PostgreSQL support, checked on SQLite and with plain unit tests.
// (The same behaviour on a real PostgreSQL database: tests/postgres.test.js,
// run with `npm run test:pg`.)
// Run with: npm test   (temporary databases only)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { DatabaseError, SQLSTATE, convertPlaceholders, createQueue, openDatabase, sqliteAdapter } from '../server/db.js'
import { assertSecureConnection, checkPostgresSchema, connectionTarget, InsecureConnectionError, openPostgres, parseBigint, PostgresSchemaError } from '../server/dbPostgres.js'
import parseConnectionString from 'pg-connection-string'
import { findAccount, insertAccount, loadState, saveState, tableRows } from '../server/repository.js'
import { personnelError } from '../server/service.js'
import { createApi } from '../server/app.js'
import { HttpError } from '../server/policy.js'
import { demoResetStatus, POSTGRES_LOCKED_MESSAGE, restoreActivity, withBaseline } from '../server/demoReset.js'

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-adapter-'))
after(() => rmSync(dir, { recursive: true, force: true }))
before(() => {
  delete process.env.SMTP_HOST
  delete process.env.DATABASE_URL
  delete process.env.CLEANTRACK_DEMO_MODE
})

// ---------- Placeholders and value types ----------

test('placeholders: ? becomes $1, $2, ... but never inside text, names or comments', () => {
  assert.equal(convertPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?'), 'SELECT * FROM t WHERE a = $1 AND b = $2')
  assert.equal(convertPlaceholders("SELECT '?', 'it''s ?', ? FROM t"), "SELECT '?', 'it''s ?', $1 FROM t")
  assert.equal(convertPlaceholders('SELECT "odd?name", ? FROM t'), 'SELECT "odd?name", $1 FROM t')
  assert.equal(convertPlaceholders('SELECT ? -- why?\n, ? /* what? */ , ?'), 'SELECT $1 -- why?\n, $2 /* what? */ , $3')
  assert.equal(convertPlaceholders('DO $$ BEGIN PERFORM ?; END $$; SELECT ?'), 'DO $$ BEGIN PERFORM ?; END $$; SELECT $1')
  assert.equal(convertPlaceholders('INSERT INTO t VALUES (?,?),(?,?)'), 'INSERT INTO t VALUES ($1,$2),($3,$4)')
  assert.equal(convertPlaceholders('SELECT 1'), 'SELECT 1')
})

test('bigint values: exact numbers within the safe range, else the text unchanged', () => {
  assert.equal(parseBigint('0'), 0)
  assert.equal(parseBigint('16090'), 16090)
  assert.equal(parseBigint('-744'), -744)
  assert.equal(parseBigint(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER)
  assert.equal(parseBigint('9007199254740993'), '9007199254740993', 'never rounded')
  assert.equal(parseBigint(null), null)
})

// ---------- SQLite adapter ----------

const freshAdapter = () => {
  const raw = new DatabaseSync(':memory:')
  raw.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, n INTEGER CHECK (n >= 0), big INTEGER, data BLOB)")
  raw.exec("CREATE TRIGGER t_limit BEFORE INSERT ON t WHEN NEW.name = 'blocked' BEGIN SELECT RAISE(ABORT, 'PERSONNEL_SHIFT_FULL'); END")
  return { raw, db: sqliteAdapter(raw) }
}

test('SQLite adapter: all / get / run / exec with parameters and types kept', async () => {
  const { db } = freshAdapter()
  assert.equal(db.dialect, 'sqlite')
  assert.deepEqual(await db.run('INSERT INTO t (name, n, big, data) VALUES (?, ?, ?, ?)', ['a', 1, 16090, Buffer.from([0, 255])]), { changes: 1 })
  await db.exec("INSERT INTO t (name, n) VALUES ('b', 2)")
  const row = await db.get('SELECT * FROM t WHERE name = ?', ['a'])
  assert.equal(row.big, 16090)
  assert.equal(typeof row.big, 'number')
  assert.deepEqual([...row.data], [0, 255])
  assert.deepEqual((await db.all('SELECT name FROM t ORDER BY name')).map((r) => r.name), ['a', 'b'])
  assert.equal(await db.get('SELECT * FROM t WHERE name = ?', ['none']), undefined)
  assert.deepEqual(await db.run('UPDATE t SET n = n + 1'), { changes: 2 })
  assert.equal(sqliteAdapter(db.raw), db, 'one adapter per connection')
})

test('SQLite adapter: transactions commit, roll back, and nest as savepoints', async () => {
  const { db } = freshAdapter()
  await db.transaction(async () => {
    await db.run("INSERT INTO t (name) VALUES ('kept')")
  })
  await assert.rejects(
    db.transaction(async () => {
      await db.run("INSERT INTO t (name) VALUES ('gone')")
      throw new Error('stop')
    }),
    /stop/,
  )
  await db.transaction(async () => {
    await db.run("INSERT INTO t (name) VALUES ('outer')")
    await assert.rejects(
      db.transaction(async () => {
        await db.run("INSERT INTO t (name) VALUES ('inner')")
        throw new Error('inner fails')
      }),
    )
  })
  assert.deepEqual((await db.all('SELECT name FROM t ORDER BY id')).map((r) => r.name), ['kept', 'outer'], 'the inner savepoint was undone, the outer kept')
})

test('SQLite adapter: queries from outside wait until a transaction has finished', async () => {
  const { db } = freshAdapter()
  let release
  const gate = new Promise((r) => (release = r))
  const tx = db.transaction(async () => {
    await db.run("INSERT INTO t (name) VALUES ('in-tx')")
    await gate
    throw new Error('rolled back')
  })
  // Started while the transaction is open: must not see or join it.
  const outside = db.all('SELECT name FROM t')
  await new Promise((r) => setTimeout(r, 20))
  release()
  await assert.rejects(tx)
  assert.deepEqual(await outside, [], 'the outside read ran after the rollback')
})

test('database errors keep their original code and get a portable code', async () => {
  const { db } = freshAdapter()
  await db.run("INSERT INTO t (name) VALUES ('dup')")
  const unique = await db.run("INSERT INTO t (name) VALUES ('dup')").catch((e) => e)
  assert.ok(unique instanceof DatabaseError)
  assert.equal(unique.code, SQLSTATE.UNIQUE)
  assert.equal(unique.errcode, 2067, 'SQLite extended code kept')
  assert.equal(unique.table, 't')
  assert.match(unique.message, /UNIQUE constraint failed: t\.name/, 'original message kept')
  const check = await db.run("INSERT INTO t (name, n) VALUES ('neg', -1)").catch((e) => e)
  assert.equal(check.code, SQLSTATE.CHECK)
  const raised = await db.run("INSERT INTO t (name) VALUES ('blocked')").catch((e) => e)
  assert.equal(raised.code, SQLSTATE.RAISED)
  assert.match(raised.message, /PERSONNEL_SHIFT_FULL/)
})

test('personnel rule errors map to the same answers on both databases (409 / 400, never 500)', async () => {
  const pg = (code, constraint, message) => new DatabaseError(message, { code, constraint, dialect: 'postgres' })
  const full = personnelError(pg(SQLSTATE.RAISED, null, 'PERSONNEL_SHIFT_FULL'))
  assert.ok(full instanceof HttpError)
  assert.equal(full.status, 409)
  assert.equal(personnelError(pg(SQLSTATE.UNIQUE, 'drivers_one_per_shift', 'duplicate key value violates unique constraint "drivers_one_per_shift"')).status, 409)
  assert.equal(personnelError(pg(SQLSTATE.CHECK, 'drivers_shift_check', 'new row for relation "drivers" violates check constraint "drivers_shift_check"')).status, 400)
  assert.equal(personnelError(pg(SQLSTATE.CHECK, 'crew_members_shift_check', 'violates check constraint')).status, 400)
  assert.equal(personnelError(pg(SQLSTATE.UNIQUE, 'trucks_one_route', 'duplicate key')), null, 'other errors are not personnel errors')
  assert.equal(personnelError(new Error('something else')), null)

  // Real SQLite errors from the personnel rules (migration 007).
  const db = openDatabase(':memory:')
  await (await createApi({ db, tickMs: 0 })).close()
  const shift = await db.run("UPDATE drivers SET shift = 'night' WHERE id = 'DRV-01'").catch((e) => e)
  assert.equal(personnelError(shift).status, 400, 'invalid shift -> 400')
  const second = await db.run("UPDATE drivers SET shift = 'morning' WHERE id = 'DRV-02'").catch((e) => e)
  assert.equal(second.code, SQLSTATE.UNIQUE)
  assert.equal(personnelError(second).status, 409, 'second morning driver -> 409')
})

test('migration files are read with the Supabase CLI rule: <digits>_<name>.sql, version compared as text', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { supabaseMigrations, SUPABASE_MIGRATION_FILE } = await import('../server/dbPostgres.js')
  // The same pattern as MIGRATE_FILE_PATTERN in the Supabase CLI source.
  assert.equal(String(SUPABASE_MIGRATION_FILE), String(/^([0-9]+)_(.*)\.sql$/u))
  assert.deepEqual(supabaseMigrations().map((m) => [m.version, m.name, m.file]), [
    ['20261126000000', 'cleantrack_schema', '20261126000000_cleantrack_schema.sql'],
    ['20261130000000', 'order_columns', '20261130000000_order_columns.sql'],
    ['20261130130000', 'revoke_browser_role_privileges', '20261130130000_revoke_browser_role_privileges.sql'],
  ])
  const d = mkdtempSync(join(dir, 'mig-'))
  for (const f of ['20270101000000_b.sql', '20261201000000_a_with_underscores.sql', 'README.md']) writeFileSync(join(d, f), '-- x')
  assert.deepEqual(supabaseMigrations(d).map((m) => [m.version, m.name]), [['20261201000000', 'a_with_underscores'], ['20270101000000', 'b']], 'sorted by version; non-.sql files ignored like the CLI')
  writeFileSync(join(d, 'notes.sql'), '-- not a migration name')
  assert.throws(() => supabaseMigrations(d), /does not follow Supabase's <version>_<name>.sql naming/, 'never skipped silently')
  const d2 = mkdtempSync(join(dir, 'mig-'))
  for (const f of ['20261201000000_one.sql', '20261201000000_two.sql']) writeFileSync(join(d2, f), '-- x')
  assert.throws(() => supabaseMigrations(d2), /share version 20261201000000/)
})

test('PostgreSQL startup check reads only Supabase history, refuses any mismatch, and never writes', async () => {
  const { SUPABASE_HISTORY_TABLE } = await import('../server/dbPostgres.js')
  const queries = []
  const fake = (versions) => ({
    get: async (sql) => (queries.push(sql), { t: versions ? SUPABASE_HISTORY_TABLE : null }),
    all: async (sql) => (queries.push(sql), (versions ?? []).map((version) => ({ version }))),
    run: async () => assert.fail('the check never writes'),
    exec: async () => assert.fail('the check never writes'),
    transaction: async () => assert.fail('the check never opens a transaction'),
  })
  const ALL = ['20261126000000', '20261130000000', '20261130130000']
  // No history table: nothing deployed.
  await assert.rejects(checkPostgresSchema(fake(null)), (e) => e instanceof PostgresSchemaError && /no Supabase migration history \(supabase_migrations\.schema_migrations\)/.test(e.message) && e.pending.length === 3)
  // A local migration not deployed.
  await assert.rejects(checkPostgresSchema(fake(['20261126000000', '20261130000000'])), (e) => e instanceof PostgresSchemaError && e.pending.join() === '20261130130000_revoke_browser_role_privileges.sql' && e.unknown.length === 0)
  // An unknown version in the history (database ahead of the code).
  await assert.rejects(checkPostgresSchema(fake([...ALL, '20261215000000'])), (e) => e instanceof PostgresSchemaError && e.unknown.join() === '20261215000000' && /never repair the history automatically/.test(e.message))
  // A version recorded under a different number is not "close enough".
  await assert.rejects(checkPostgresSchema(fake(['20261126000000', '2026113000000', '20261130130000'])), (e) => e.pending.length === 1 && e.unknown.join() === '2026113000000')
  // Exact match: accepted.
  assert.deepEqual(await checkPostgresSchema(fake(ALL)), { applied: 3 })
  assert.ok(queries.every((q) => /^SELECT /.test(q)), 'only SELECT statements')
  assert.ok(queries.every((q) => !/public\.schema_migrations|FROM schema_migrations/.test(q)), "CleanTrack's old history table is never consulted")
})

test('Demo Reset is locked on PostgreSQL, whatever the settings say', async () => {
  const saved = { ...process.env }
  try {
    process.env.NODE_ENV = 'test'
    process.env.CLEANTRACK_DEMO_RESET = 'true'
    const pgLike = { dialect: 'postgres', location: () => null, get: async () => assert.fail('no query'), all: async () => assert.fail('no query') }
    assert.deepEqual(await demoResetStatus(pgLike), { allowed: false, reason: POSTGRES_LOCKED_MESSAGE })
    await assert.rejects(withBaseline(pgLike, '/tmp/x.db', async () => assert.fail('must not run')), /not available on a PostgreSQL database/)
    await assert.rejects(restoreActivity(pgLike), /not available on a PostgreSQL database/)
  } finally {
    for (const k of ['NODE_ENV', 'CLEANTRACK_DEMO_RESET']) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
})

// ---------- Repository on SQLite ----------

test('emails are found without regard to upper/lower case', async () => {
  const db = openDatabase(':memory:')
  await insertAccount(db, { id: 'ACC-X', role: 'driver', refId: 'DRV-77', email: 'mixed.case@example.com', passwordHash: 'scrypt:x:y' })
  assert.equal((await findAccount(db, 'driver', 'Mixed.Case@EXAMPLE.com'))?.id, 'ACC-X')
  assert.equal((await findAccount(db, 'resident', 'mixed.case@example.com'))?.id, undefined, 'still per role')
})

test('trucks and routes keep their order (seq), whatever their IDs', async () => {
  const db = openDatabase(':memory:')
  await (await createApi({ db, tickMs: 0 })).close()
  const s = await loadState(db)
  const truck = (id) => ({ ...s.trucks[0], id, routeId: null, driverId: null, maintenance: [] })
  const route = (id) => ({ ...s.routes[0], id, stops: [], schedules: [] })
  const trucks = [truck('TRK-10'), truck('TRK-02'), ...s.trucks, truck('TRK-100')]
  const routes = [route('RT-9'), ...s.routes, route('RT-10')]
  await saveState(db, { ...s, trucks, routes, sessions: {} })
  const back = await loadState(db)
  assert.deepEqual(back.trucks.map((t) => t.id), trucks.map((t) => t.id))
  assert.deepEqual(back.routes.map((r) => r.id), routes.map((r) => r.id))
  assert.deepEqual(db.raw.prepare('SELECT id, seq FROM trucks ORDER BY seq').all().map((r) => [r.id, r.seq]), trucks.map((t, i) => [t.id, i]))
})

test('migration 011 keeps the existing display order (rowid order) and changes no record', () => {
  const path = join(dir, 'pre011.db')
  const db = openDatabase(path)
  const raw = db.raw
  // Back to the state before 011, with rows saved in a non-ID order.
  raw.exec("DELETE FROM trucks; DELETE FROM routes; DELETE FROM schema_migrations WHERE name = '011_order_columns.sql'")
  raw.exec('ALTER TABLE trucks DROP COLUMN seq; ALTER TABLE routes DROP COLUMN seq')
  raw.exec("INSERT INTO trucks (id, plate_number, type, status) VALUES ('TRK-03', 'C', 'Mini', 'active'), ('TRK-01', 'A', 'Mini', 'active'), ('TRK-02', 'B', 'Mini', 'active')")
  raw.exec("INSERT INTO routes (id, name) VALUES ('RT-05', 'Five'), ('RT-02', 'Two')")
  const before = JSON.stringify(raw.prepare('SELECT id, plate_number FROM trucks ORDER BY rowid').all())
  raw.close()
  const again = openDatabase(path).raw
  assert.deepEqual(again.prepare('SELECT id, seq FROM trucks ORDER BY seq').all().map((r) => [r.id, r.seq]), [['TRK-03', 0], ['TRK-01', 1], ['TRK-02', 2]])
  assert.deepEqual(again.prepare('SELECT id, seq FROM routes ORDER BY seq').all().map((r) => [r.id, r.seq]), [['RT-05', 0], ['RT-02', 1]])
  assert.equal(JSON.stringify(again.prepare('SELECT id, plate_number FROM trucks ORDER BY rowid').all()), before, 'records unchanged')
  assert.equal(again.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE name = '011_order_columns.sql'").get().n, 1)
  again.close()
})

// Counts the write statements a save sends (per table).
const countWrites = (db) => {
  const writes = []
  const run = db.run.bind(db)
  db.run = (sql, params) => {
    const m = /^(?:DELETE FROM|INSERT INTO) (\w+)/.exec(sql)
    if (m) writes.push(m[1])
    return run(sql, params)
  }
  return writes
}

test('saves rewrite only the tables that changed; without fingerprints everything is rewritten', async () => {
  const db = openDatabase(':memory:')
  await (await createApi({ db, tickMs: 0 })).close()
  const s = await loadState(db)
  const all = tableRows(s).tables.map((t) => t.table)

  const full = await saveState(db, s)
  assert.deepEqual(full.written, all, 'no fingerprints: every table')

  const next = { ...s, version: s.version + 1, broadcasts: [{ id: 'B-99', zone: 'All Puroks', subject: 'Test', message: 'Hello', channels: ['App'], sentAt: '2026-11-30T01:00:00.000Z' }, ...s.broadcasts] }
  const writes = countWrites(db)
  const part = await saveState(db, next, full.fingerprints)
  assert.deepEqual(part.written, ['broadcasts'])
  assert.deepEqual(writes, ['meta', 'broadcasts', 'broadcasts'], 'one meta upsert, one delete and ONE multi-row insert')
  const back = await loadState(db)
  assert.equal(back.broadcasts[0].id, 'B-99')
  assert.deepEqual(back.trucks, s.trucks, 'other tables untouched and still correct')

  const same = await saveState(db, { ...next, version: next.version + 1 }, part.fingerprints)
  assert.deepEqual(same.written, [], 'nothing changed: only the version is saved')
})

test('a failed save changes nothing, and the next save still writes the change', async () => {
  const db = openDatabase(':memory:')
  await (await createApi({ db, tickMs: 0 })).close()
  const s = await loadState(db)
  const ok = await saveState(db, s)
  const version = db.raw.prepare("SELECT value FROM meta WHERE key = 'data_version'").get().value
  const plate = s.trucks[0].plateNumber
  // Trucks change, then a later table fails (two notifications with one id).
  const bad = { ...s, trucks: [{ ...s.trucks[0], plateNumber: 'NEW-123' }], notifications: [s.notifications[0], s.notifications[0], ...s.notifications] }
  await assert.rejects(saveState(db, bad, ok.fingerprints), (e) => e.code === SQLSTATE.UNIQUE)
  assert.equal(db.raw.prepare("SELECT value FROM meta WHERE key = 'data_version'").get().value, version, 'version unchanged')
  assert.equal((await loadState(db)).trucks[0].plateNumber, plate, 'earlier tables rolled back too')
  // The caller kept the old fingerprints, so the truck change is not skipped.
  const good = await saveState(db, { ...s, trucks: [{ ...s.trucks[0], plateNumber: 'NEW-123' }] }, ok.fingerprints)
  assert.deepEqual(good.written, ['trucks'])
  assert.equal((await loadState(db)).trucks[0].plateNumber, 'NEW-123')
})

// ---------- Service queue ----------

test('queue: jobs run one at a time, in order, and errors do not stop it', async () => {
  const q = createQueue()
  const log = []
  const job = (n, ms, fail) => q.run(async () => {
    log.push(`start ${n}`)
    await new Promise((r) => setTimeout(r, ms))
    log.push(`end ${n}`)
    if (fail) throw new Error(`job ${n}`)
    return n
  })
  const results = await Promise.allSettled([job(1, 20), job(2, 1, true), job(3, 5)])
  assert.deepEqual(log, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3'])
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.equal(q.pending, 0)
})

test('simultaneous actions on one server are all saved (no false "another server" refusal)', async () => {
  const db = openDatabase(join(dir, 'concurrent.db'))
  const api = await createApi({ db, tickMs: 0 })
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  try {
    const base = `http://localhost:${server.address().port}/api`
    const post = (path, body, token) =>
      fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }))
    const token = (await post('/auth/login', { role: 'admin', identifier: 'admin@cleantrack.gov', password: 'SuperAdmin#2025' })).json.token
    const v0 = api.service.state.version
    const N = 12
    const results = await Promise.all(Array.from({ length: N }, (_, i) => post('/actions', { type: 'broadcast/add', payload: { zone: 'All Puroks', subject: `Notice ${i}`, message: 'Simultaneous test', channels: ['App'] } }, token)))
    assert.deepEqual(results.map((r) => r.status), Array(N).fill(200), JSON.stringify(results.find((r) => r.status !== 200)?.json))
    assert.equal(api.service.state.version, v0 + N, 'every action saved, one after the other')
    const subjects = (await loadState(db)).broadcasts.map((b) => b.subject)
    for (let i = 0; i < N; i++) assert.ok(subjects.includes(`Notice ${i}`), `Notice ${i} saved`)
    // A background job queued in between is also serialized.
    const [tick, again] = await Promise.all([api.service.tick(), post('/actions', { type: 'broadcast/add', payload: { zone: 'All Puroks', subject: 'After tick', message: 'Sent while a background job ran.', channels: ['App'] } }, token)])
    assert.equal(tick, undefined)
    assert.equal(again.status, 200)
  } finally {
    await new Promise((r) => server.close(r))
    await api.close()
  }
})

// ---------- Error logging never exposes personal data or secrets ----------

const SENSITIVE = {
  email: 'maria.private@example.test',
  hash: 'scrypt:0123456789abcdef0123456789abcdef:' + 'ab'.repeat(64),
  token: 'eyJyb2xlIjoiYWRtaW4iLCJyZWZJZCI6IkFETUlOIn0.c2lnbmF0dXJlLXZhbHVlLWhlcmU',
  password: 'Hunter2-Very-Private',
  url: 'postgres://cleantrack_user:Sup3rS3cret@db.example.test:5432/cleantrack',
}
const leaks = (text) => Object.entries(SENSITIVE).filter(([, v]) => text.includes(v) || text.includes('Sup3rS3cret')).map(([k]) => k)
// What the `pg` driver puts on a constraint error: the row, values and SQL context.
const fakePgError = (code = '23514', extra = {}) =>
  Object.assign(new Error(`invalid input syntax for type integer: "${SENSITIVE.password}"`), {
    code,
    severity: 'ERROR',
    constraint: 'accounts_role_check',
    table: 'accounts',
    detail: `Failing row contains (ACC-X, x, X, ${SENSITIVE.email}, null, ${SENSITIVE.hash}, 1, now).`,
    hint: `Check ${SENSITIVE.token}`,
    where: `SQL statement "INSERT INTO accounts VALUES ('${SENSITIVE.email}')"`,
    ...extra,
  })

test('PostgreSQL errors keep codes and names but never row values, SQL or hints', async () => {
  const { inspect } = await import('node:util')
  const { postgresError } = await import('../server/dbShared.js')
  const err = postgresError(fakePgError())
  assert.ok(err instanceof DatabaseError)
  assert.equal(err.code, '23514')
  assert.equal(err.constraint, 'accounts_role_check')
  assert.equal(err.table, 'accounts')
  assert.equal(err.originalCode, '23514')
  assert.equal(err.cause, undefined, 'the driver error (with detail/hint/where) is not kept')
  for (const k of ['detail', 'hint', 'where']) assert.equal(k in err, false, k)
  assert.match(err.message, /^PostgreSQL error 23514 \(integrity constraint violation\), constraint "accounts_role_check", table "accounts"$/)
  const everything = inspect(err, { depth: 10, showHidden: true }) + JSON.stringify(err) + String(err.stack)
  assert.deepEqual(leaks(everything), [], 'no sensitive value anywhere in the error object')
  // CleanTrack's own trigger messages (fixed words) are kept for the personnel rules.
  assert.equal(postgresError(fakePgError('P0001', { message: 'PERSONNEL_SHIFT_FULL', constraint: undefined })).message, 'PERSONNEL_SHIFT_FULL')
})

test('describeError: database errors by code and name; other errors scrubbed, extra fields never printed', async () => {
  const { describeError, scrub } = await import('../server/logSafe.js')
  const { postgresError } = await import('../server/dbShared.js')
  const db = describeError(postgresError(fakePgError()))
  assert.match(db, /code=23514/)
  assert.match(db, /constraint=accounts_role_check/)
  assert.deepEqual(leaks(db), [])
  // A URL error carries the whole connection string in `input`: never printed.
  let urlErr
  try {
    new URL(`http://[${SENSITIVE.url}`) // invalid: Node throws with the whole text in `input`
  } catch (e) {
    urlErr = e
  }
  assert.ok(String(urlErr.input).includes('Sup3rS3cret'), 'the raw error does hold the password')
  assert.deepEqual(leaks(describeError(urlErr)), [])
  const messy = new Error(`login ${SENSITIVE.email} failed with password=${SENSITIVE.password} via ${SENSITIVE.url}, hash ${SENSITIVE.hash}, token ${SENSITIVE.token}`)
  const line = describeError(messy)
  assert.deepEqual(leaks(line), [])
  assert.match(line, /\[email\].*password=\[redacted\].*postgres:\/\/\[redacted\].*\[password-hash\].*\[token\]/)
  assert.match(describeError(messy), /\n\s+at /, 'stack frames kept for debugging')
  assert.ok(!describeError(messy, { stack: false }).includes('\n'))
  assert.equal(scrub('nothing secret here'), 'nothing secret here')
})

test('the API error handler and the background job log no sensitive values (500 answer stays generic)', async (t) => {
  const { postgresError } = await import('../server/dbShared.js')
  const logged = []
  t.mock.method(console, 'error', (...args) => logged.push(args.map(String).join(' ')))
  const db = openDatabase(':memory:')
  const api = await createApi({ db, tickMs: 25 })
  const app = express()
  app.use('/api', api.router)
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s))
  })
  try {
    const base = `http://localhost:${server.address().port}/api`
    const token = (await (await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'admin', identifier: 'admin@cleantrack.gov', password: 'SuperAdmin#2025' }) })).json()).token
    // The next database read fails with a PostgreSQL-style error full of values.
    const all = db.all.bind(db)
    db.all = async () => {
      db.all = all
      throw postgresError(fakePgError())
    }
    // And the background job fails the same way.
    api.service.tick = async () => {
      throw postgresError(fakePgError())
    }
    const r = await fetch(`${base}/state`, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(r.status, 500)
    const body = await r.text()
    assert.deepEqual(leaks(body), [])
    assert.match(body, /Something went wrong on the server/)
    await new Promise((res) => setTimeout(res, 120))
    const apiLog = logged.find((l) => l.startsWith('CleanTrack API error:'))
    const tickLog = logged.find((l) => l.startsWith('CleanTrack tick failed:'))
    assert.ok(apiLog && tickLog, 'both paths logged')
    for (const l of [apiLog, tickLog]) {
      assert.match(l, /code=23514 constraint=accounts_role_check table=accounts/, 'useful for debugging')
      assert.deepEqual(leaks(l), [], l)
    }
    assert.deepEqual(leaks(logged.join('\n')), [])
  } finally {
    await new Promise((r) => server.close(r))
    await api.close()
  }
})

// ---------- Remote PostgreSQL: encrypted and verified connections only ----------

const FAKE_PW = 'Example-Pass-Not-Real-123' // made-up values: nothing here connects anywhere
const remoteUrl = (query = '') => `postgresql://user.ref:${FAKE_PW}@db.example.invalid:5432/postgres${query}`
const withoutPgHost = (fn) => {
  const saved = process.env.PGHOST
  delete process.env.PGHOST
  try {
    return fn()
  } finally {
    if (saved !== undefined) process.env.PGHOST = saved
  }
}

test('remote PostgreSQL: only sslmode=verify-full is accepted; local servers are exempt', async () => {
  const { writeFileSync } = await import('node:fs')
  const ca = join(dir, 'example-ca.crt')
  writeFileSync(ca, 'not a real certificate')
  withoutPgHost(() => {
    // Accepted remote strings: and the driver really verifies them (an ssl object, rejectUnauthorized not false).
    for (const url of [remoteUrl('?sslmode=verify-full'), remoteUrl(`?sslmode=verify-full&sslrootcert=${ca}`), remoteUrl('?uselibpqcompat=true&sslmode=verify-full'), remoteUrl('?ssl=no-verify&sslmode=verify-full')]) {
      assert.deepEqual(assertSecureConnection(url), { local: false }, url.replace(FAKE_PW, '***'))
      const ssl = parseConnectionString(url).ssl
      assert.ok(ssl && typeof ssl === 'object' && ssl.rejectUnauthorized !== false, 'the driver verifies the certificate')
    }
    // Local servers: any SSL setting (the throwaway test databases).
    for (const url of ['postgres://u:p@localhost:5432/db', 'postgres://u:p@127.0.0.1:1/db', 'postgres://u:p@[::1]:5432/db', 'postgres://u:p@/db', '/var/run/postgresql db', 'socket:/var/run/postgresql?db=db', 'postgres://u@%2Fvar%2Frun%2Fpostgresql/db'])
      assert.deepEqual(assertSecureConnection(url), { local: true }, url)
    // Refused: no sslmode, every weaker mode, ssl= alone, and tricks the driver would follow.
    const refused = [
      ['no sslmode', remoteUrl()],
      ...['disable', 'allow', 'prefer', 'require', 'no-verify', 'verify-ca', 'VERIFY-FULL'].map((m) => [`sslmode=${m}`, remoteUrl(`?sslmode=${m}`)]),
      ['ssl=true without sslmode', remoteUrl('?ssl=true')],
      ['ssl=1 without sslmode', remoteUrl('?ssl=1')],
      ['verify-full then disable (the driver uses the last)', remoteUrl('?sslmode=verify-full&sslmode=disable')],
      ['localhost in the URL but ?host= points elsewhere', `postgres://u:${FAKE_PW}@localhost/db?host=db.example.invalid`],
    ]
    for (const [label, url] of refused) {
      const err = (() => {
        try {
          assertSecureConnection(url)
        } catch (e) {
          return e
        }
      })()
      assert.ok(err instanceof InsecureConnectionError, `refused: ${label}`)
      assert.match(err.message, /sslmode=verify-full/)
      for (const secret of [FAKE_PW, 'user.ref', 'db.example.invalid', url]) assert.ok(!err.message.includes(secret), `${label}: message shows no connection details`)
    }
    // Unreadable strings are refused without echoing them.
    for (const bad of ['', undefined, 42]) assert.throws(() => assertSecureConnection(bad), (e) => e instanceof InsecureConnectionError && /not a valid/.test(e.message))
  })
  // An empty host means PGHOST: a remote PGHOST is not "local".
  const saved = process.env.PGHOST
  process.env.PGHOST = 'db.example.invalid'
  try {
    assert.throws(() => assertSecureConnection('postgres://u:p@/db'), InsecureConnectionError)
  } finally {
    if (saved === undefined) delete process.env.PGHOST
    else process.env.PGHOST = saved
  }
})

test('connectionTarget reads host and sslmode exactly like the driver (pg-connection-string)', () => {
  const urls = [
    remoteUrl('?sslmode=verify-full'),
    remoteUrl('?sslmode=verify-full&sslmode=disable'),
    remoteUrl('?sslmode=disable&sslmode=verify-full'),
    `postgres://u:${FAKE_PW}@localhost/db?host=db.example.invalid`,
    'postgres://u:p@localhost:5432/db',
    'postgres://u:p@[::1]:5432/db',
    'postgres://u:p@/db',
    '/var/run/postgresql db',
    'socket:/var/run/postgresql?db=db',
    'postgres://u@%2Fvar%2Frun%2Fpostgresql/db',
    'postgresql://u:p%20q@db.example.invalid/my db?sslmode=verify-full',
  ]
  for (const url of urls) {
    const driver = parseConnectionString(url)
    const ours = connectionTarget(url)
    assert.equal(ours.host, driver.host ?? '', `host of ${url.replace(FAKE_PW, '***')}`)
    assert.equal(ours.params.sslmode, driver.sslmode, `sslmode of ${url.replace(FAKE_PW, '***')}`)
  }
})

test('openPostgres refuses an insecure remote connection string before connecting', async () => {
  const started = Date.now()
  const err = await openPostgres({ connectionString: remoteUrl('?sslmode=require') }).catch((e) => e)
  assert.ok(err instanceof InsecureConnectionError)
  assert.ok(!err.message.includes(FAKE_PW) && !err.message.includes('db.example.invalid'))
  assert.ok(Date.now() - started < 1000, 'refused immediately (no network attempt)')
})
