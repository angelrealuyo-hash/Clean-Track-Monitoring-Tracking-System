// The Supabase import tool (scripts/import-sqlite-to-supabase.mjs) without a
// database: the approved plan's numbers, the rules on a fixture, and every
// refusal that must happen before the source or any database is touched.
// The PostgreSQL side (insert, verify, rollback): tests/postgres.test.js.
// Run with: npm test   (temporary files only; never Supabase)
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { verifyPassword } from '../server/auth.js'
import { APPROVED_COUNTS, ImportRefused, RULES, buildImport } from '../scripts/import-sqlite-to-supabase.mjs'
import { makeImportFixture } from './importFixture.js'

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-import-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const SCRIPT = join(import.meta.dirname, '../scripts/import-sqlite-to-supabase.mjs')
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0)

test('approved plan (revision 2): 83 source rows, 61 imported, 22 excluded, 28 tables', () => {
  assert.equal(Object.keys(APPROVED_COUNTS.source).length, 28)
  assert.deepEqual(Object.keys(APPROVED_COUNTS.target).sort(), Object.keys(APPROVED_COUNTS.source).sort())
  assert.equal(sum(APPROVED_COUNTS.source), 83)
  assert.equal(sum(APPROVED_COUNTS.target), 61)
  for (const t of RULES.excludeTables) assert.equal(APPROVED_COUNTS.target[t], 0, `${t} excluded`)
  assert.equal(APPROVED_COUNTS.target.meta, RULES.metaKeys.length)
  assert.equal(APPROVED_COUNTS.target.settings, APPROVED_COUNTS.source.settings - RULES.excludeSettings.length)
  assert.ok(!RULES.metaKeys.includes('token_secret') && RULES.metaKeys.includes('seeded_at'))
  assert.equal(Object.keys(RULES.accountPasswords).length, APPROVED_COUNTS.target.accounts)
})

test('buildImport applies exactly the planned rules (fixture)', async () => {
  const path = join(dir, 'rules.db')
  const source = await makeImportFixture(path)
  const built = buildImport(path, { hashFor: (id) => `hash-for-${id}` })
  const rows = Object.fromEntries(built.tables.map((t) => [t.table, t.rows]))
  for (const t of RULES.excludeTables) assert.equal(rows[t].length, 0, `${t}: excluded`)
  assert.deepEqual(rows.meta.map((r) => r.key).sort(), [...RULES.metaKeys].sort(), 'only the 4 planned meta keys')
  assert.ok(built.report.excluded.includes('meta:token_secret') && built.report.excluded.includes('meta:active_run_id'))
  assert.ok(!rows.settings.some((r) => RULES.excludeSettings.includes(r.key)), 'barangayName/officePhone deferred')
  assert.equal(rows.settings.length, source.settings - 2)
  assert.ok(rows.accounts.every((r) => r.password_hash === `hash-for-${r.id}`), 'every account gets its new hash')
  assert.ok(rows.truck_sessions.every((r) => r.active_run_id === null), 'no session points to a run that is not imported')
  assert.ok(built.report.changed.some((c) => c.startsWith('truck_sessions:') && c.includes('-> NULL')))
  // Everything else is copied unchanged.
  const src = new DatabaseSync(path, { readOnly: true })
  for (const t of ['trucks', 'drivers', 'routes', 'route_stops', 'schedules', 'residents', 'simulation_state', 'schema_migrations'])
    assert.deepEqual(rows[t], src.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map((r) => ({ ...r })), `${t} unchanged`)
  const accountsSrc = src.prepare('SELECT * FROM accounts ORDER BY rowid').all()
  const withoutHash = (r) => {
    const copy = { ...r }
    delete copy.password_hash
    return copy
  }
  assert.deepEqual(rows.accounts.map(withoutHash), accountsSrc.map(withoutHash), 'accounts unchanged apart from the hash')
  src.close()
  assert.equal(built.report.target.collection_runs, 0)
  assert.equal(sum(built.report.source), sum(source))
})

test('buildImport refuses a source that differs from the approved plan, a missing seeded_at, or other accounts', async () => {
  const path = join(dir, 'refuse.db')
  await makeImportFixture(path)
  assert.throws(() => buildImport(path, { counts: APPROVED_COUNTS }), (e) => e instanceof ImportRefused && /differ from the approved plan/.test(e.message))
  const raw = new DatabaseSync(path)
  raw.exec("DELETE FROM meta WHERE key = 'seeded_at'")
  raw.close()
  assert.throws(() => buildImport(path), (e) => e instanceof ImportRefused && /meta\.seeded_at is missing/.test(e.message))
  const raw2 = new DatabaseSync(path)
  raw2.exec("INSERT INTO meta (key, value) VALUES ('seeded_at', 'x'); DELETE FROM accounts WHERE id = 'ACC-RES-402'")
  raw2.close()
  assert.throws(() => buildImport(path), (e) => e instanceof ImportRefused && /not the planned ones/.test(e.message))
})

test('hashes really verify with the given password (CleanTrack scrypt format)', async () => {
  const { hashPassword } = await import('../server/auth.js')
  const path = join(dir, 'hash.db')
  await makeImportFixture(path)
  const pw = { 'ACC-ADMIN': 'Fixture-Admin-Pass-1', 'ACC-DRV-01': 'Fixture-Driver-Pass-2', 'ACC-RES-402': 'Fixture-Resident-Pass-3' }
  const built = buildImport(path, { hashFor: (id) => hashPassword(pw[id]) })
  for (const r of built.tables.find((t) => t.table === 'accounts').rows) {
    assert.match(r.password_hash, /^scrypt:[0-9a-f]+:[0-9a-f]+$/)
    assert.ok(verifyPassword(pw[r.id], r.password_hash))
  }
})

// ---------- Command line: refusals before the source or a database is touched ----------

const run = (args, env = {}) => {
  const base = { ...process.env }
  for (const k of ['DATABASE_URL', 'PGHOST', 'CLEANTRACK_IMPORT_ADMIN_PASSWORD', 'CLEANTRACK_IMPORT_DRIVER_PASSWORD', 'CLEANTRACK_IMPORT_RESIDENT_PASSWORD']) delete base[k]
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}
const REMOTE = 'postgresql://user.ref:Example-Pass-Not-Real-123@db.example.invalid:5432/postgres?sslmode=verify-full'
const MISSING = join(dir, 'does-not-exist.db') // proves nothing reads the source before these checks
const GOOD = { CLEANTRACK_IMPORT_ADMIN_PASSWORD: 'Example-Admin-Pass-1', CLEANTRACK_IMPORT_DRIVER_PASSWORD: 'Example-Driver-Pass-2', CLEANTRACK_IMPORT_RESIDENT_PASSWORD: 'Example-Resident-Pass-3' }

test('CLI: refuses before touching the source or a database (arguments, host, passwords)', () => {
  const cases = [
    [['--execute'], {}, /Missing --source/],
    [['--source', MISSING, '--execute', '--verify'], {}, /either --execute or --verify/],
    [['--source', MISSING, '--bogus'], {}, /Unknown option/],
    [['--source', MISSING, '--execute'], {}, /DATABASE_URL is not set/],
    [['--source', MISSING, '--execute'], { DATABASE_URL: REMOTE }, /--expect-host is required/],
    [['--source', MISSING, '--execute', '--expect-host', 'other.example.invalid'], { DATABASE_URL: REMOTE }, /different host than --expect-host/],
    [['--source', MISSING, '--execute', '--expect-host', 'db.example.invalid'], { DATABASE_URL: REMOTE }, /CLEANTRACK_IMPORT_ADMIN_PASSWORD is not set/],
    [['--source', MISSING, '--execute', '--expect-host', 'db.example.invalid'], { DATABASE_URL: REMOTE, ...GOOD, CLEANTRACK_IMPORT_DRIVER_PASSWORD: 'short' }, /at least 12 characters/],
    [['--source', MISSING, '--execute', '--expect-host', 'db.example.invalid'], { DATABASE_URL: REMOTE, ...GOOD, CLEANTRACK_IMPORT_ADMIN_PASSWORD: 'SuperAdmin#2025' }, /at least 12 characters|public demo passwords/],
    [['--source', MISSING, '--execute', '--expect-host', 'db.example.invalid'], { DATABASE_URL: REMOTE, ...GOOD, CLEANTRACK_IMPORT_RESIDENT_PASSWORD: GOOD.CLEANTRACK_IMPORT_ADMIN_PASSWORD }, /must all be different/],
  ]
  for (const [args, env, expected] of cases) {
    const r = run(args, env)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.out, /Import refused/)
    assert.match(r.out, expected)
    for (const secret of ['Example-Pass-Not-Real-123', ...Object.values(GOOD), 'SuperAdmin#2025']) assert.ok(!r.out.includes(secret), `${args.join(' ')}: no password or connection string printed`)
  }
  // All arguments valid: only now is the source read, and a missing one is refused (still no database contact).
  const r = run(['--source', MISSING, '--execute', '--expect-host', 'db.example.invalid'], { DATABASE_URL: REMOTE, ...GOOD })
  assert.match(r.out, /Cannot read the source snapshot/)
})

test('CLI: refuses a source that is not the approved snapshot (SHA-256)', async () => {
  const path = join(dir, 'not-approved.db')
  await makeImportFixture(path)
  const r = run(['--source', path])
  assert.equal(r.status, 1)
  assert.match(r.out, /not the approved snapshot/)
})
