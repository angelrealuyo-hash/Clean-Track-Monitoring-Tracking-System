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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { buildImport, checkTarget, executeImport, ImportRefused } from '../scripts/import-sqlite-to-supabase.mjs'
import { makeImportFixture } from './importFixture.js'
import { applySixRouteDemo } from '../server/demoSixRoutes.js'

const BASE_URL = process.env.CLEANTRACK_TEST_PG_URL
const skip = BASE_URL ? false : 'PostgreSQL tests run with `npm run test:pg` (local throwaway database)'
if (BASE_URL) {
  const u = new URL(BASE_URL)
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname) || /supabase/i.test(BASE_URL)) throw new Error('Refused: PostgreSQL tests only run against a local database.')
}

// A Wednesday morning in Manila: a collection day of the seeded demo route (Mon/Wed/Fri),
// so tests that start a trip pass on any calendar day (the server allows trips only on collection days).
const COLLECTION_DAY = new Date('2026-10-28T09:00:00+08:00')
const SECRET = randomBytes(32).toString('hex')
const ADMIN_PW = 'Private-Admin-Pass-2026'
const DRIVER_PW = 'Private-Driver-Pass-2026'
const RESIDENT_PW = 'Private-Resident-Pass-2026'
const ENV_KEYS = ['DATABASE_URL', 'CLEANTRACK_SECRET', 'CLEANTRACK_ADMIN_PASSWORD', 'CLEANTRACK_DEMO_DRIVER_PASSWORD', 'CLEANTRACK_DEMO_RESIDENT_PASSWORD', 'CLEANTRACK_DEMO_MODE', 'CLEANTRACK_DEMO_RESET', 'CLEANTRACK_DEMO_LOGIN', 'SMTP_HOST']
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

// Supabase's roles, so every test database deploys the migrations as on Supabase
// (the security migration then really revokes from anon and authenticated).
const SUPABASE_ROLES = ['anon', 'authenticated', 'service_role']
const BROWSER_ROLES = ['anon', 'authenticated']
const CLEANTRACK_TABLES = ['accounts', 'broadcasts', 'collection_feedback', 'collection_records', 'collection_runs', 'crew_members', 'driver_issues', 'drivers', 'email_log', 'location_history', 'maintenance_records', 'meta', 'notification_reads', 'notifications', 'report_history', 'reports', 'residents', 'route_schedules', 'route_stops', 'routes', 'schedule_exceptions', 'schedules', 'schema_migrations', 'settings', 'simulation_state', 'truck_sessions', 'trucks', 'uploads']
const IDENTITY_SEQUENCES = ['email_log_id_seq', 'location_history_id_seq', 'maintenance_records_id_seq', 'report_history_id_seq']
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] // + MAINTAIN on PostgreSQL 17+ (set in before())
const SEQUENCE_PRIVILEGES = ['USAGE', 'SELECT', 'UPDATE']
// pg_default_acl for the postgres role in schema public, exactly as recorded on the
// Supabase project (PostgreSQL 17.11, read-only audit). There are no global rows.
// ("m" = MAINTAIN, PostgreSQL 17+.)
const SUPABASE_DEFAULT_ACLS = {
  f: '{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}',
  r: '{postgres=arwdDxtm/postgres,anon=arwdDxtm/postgres,authenticated=arwdDxtm/postgres,service_role=arwdDxtm/postgres}',
  S: '{postgres=rwU/postgres,anon=rwU/postgres,authenticated=rwU/postgres,service_role=rwU/postgres}',
}
let pgVersion = 0 // server_version_num of the test server

let admin // connection to the server's "postgres" database (creates/drops test databases)
const created = []
const createdRoles = [] // roles this run created (dropped after the test databases)
before(async () => {
  if (!BASE_URL) return
  admin = await openPostgres({ connectionString: BASE_URL, checkSchema: false, max: 2 })
  pgVersion = Number((await admin.get("SELECT current_setting('server_version_num') AS v")).v)
  if (pgVersion >= 170000) TABLE_PRIVILEGES.push('MAINTAIN')
  for (const role of SUPABASE_ROLES) {
    if (await admin.get('SELECT 1 AS ok FROM pg_roles WHERE rolname = ?', [role])) continue
    await admin.exec(`CREATE ROLE ${role} NOLOGIN`)
    createdRoles.push(role)
  }
})
after(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  if (!admin) return
  for (const name of created) await admin.exec(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  for (const role of createdRoles.reverse()) await admin.exec(`DROP ROLE IF EXISTS ${role}`).catch((e) => console.warn(`  could not drop test role ${role} (${e.code})`))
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
// A copy of Supabase's automatic-RLS event trigger function (as found on the project).
const RLS_AUTO_ENABLE = `CREATE FUNCTION public.rls_auto_enable() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $f$
DECLARE
  cmd record;
  tbl name;
BEGIN
  FOR cmd IN
    SELECT * FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') AND object_type IN ('table', 'partitioned table')
  LOOP
    IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') THEN
      BEGIN
        SELECT c.relname INTO tbl FROM pg_catalog.pg_class c WHERE c.oid = cmd.objid;
        EXECUTE format('alter table if exists %I.%I enable row level security', cmd.schema_name, tbl);
      EXCEPTION WHEN OTHERS THEN
        RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
    END IF;
  END LOOP;
END;
$f$`

/**
 * TEST DATABASES ONLY: a database that starts like a new Supabase project, so
 * the security migration is tested against the privileges Supabase really grants:
 * - the objects' owner is a NON-superuser login role (like Supabase's postgres),
 *   which deploys the migrations and runs the server;
 * - default privileges give that role itself, anon, authenticated and service_role
 *   everything on its new tables, sequences and functions in public, plus USAGE
 *   on the schema: the same pg_default_acl rows (grantor, grantees, schema,
 *   object type) as recorded on the project (SUPABASE_DEFAULT_ACLS);
 * - a copy of Supabase's rls_auto_enable() + ensure_rls event trigger, owned by
 *   that role and executable by the browser roles (as on the project).
 * `versions` limits which migrations are deployed. `defaultsScope: 'global'`
 * records the default grants without a schema instead (not Supabase's setup: it
 * shows the migration also handles global grants). Returns
 * { owner, ownerUrl, db (owner connection), su (superuser connection, same database) }.
 */
async function supabaseLikeDatabase({ versions = null, defaultsScope = 'public' } = {}) {
  const owner = `ct_owner_${randomBytes(3).toString('hex')}`
  const pw = randomBytes(18).toString('hex')
  await admin.exec(`CREATE ROLE ${owner} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD '${pw}'`)
  createdRoles.push(owner)
  const name = `ct_test_${randomBytes(5).toString('hex')}`
  await admin.exec(`CREATE DATABASE "${name}" OWNER ${owner}`)
  created.push(name)
  const superUrl = new URL(BASE_URL)
  superUrl.pathname = `/${name}`
  const ownerUrl = new URL(superUrl)
  ownerUrl.username = owner
  ownerUrl.password = pw
  const su = await openPostgres({ connectionString: superUrl.toString(), checkSchema: false, max: 2 })
  const inSchema = defaultsScope === 'global' ? '' : 'IN SCHEMA public'
  const defaults = ['TABLES', 'SEQUENCES', 'FUNCTIONS'].map((kind) => `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} ${inSchema} GRANT ALL ON ${kind} TO ${owner}, anon, authenticated, service_role;`)
  await su.exec(`GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ${defaults.join('\n    ')}
    ${RLS_AUTO_ENABLE};
    ALTER FUNCTION public.rls_auto_enable() OWNER TO ${owner};
    GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO anon, authenticated, service_role;
    CREATE EVENT TRIGGER ensure_rls ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') EXECUTE FUNCTION public.rls_auto_enable();`)
  const db = await openPostgres({ connectionString: ownerUrl.toString(), checkSchema: false })
  await deployLikeSupabase(db, { versions })
  return { owner, ownerUrl: ownerUrl.toString(), db, su }
}

/** Privileges the given roles hold on public tables / sequences (only those granted). */
const tableGrants = (db, roles, tables) =>
  db.all("SELECT r AS role, t AS object, p AS privilege FROM unnest(?::text[]) r, unnest(?::text[]) t, unnest(?::text[]) p WHERE has_table_privilege(r, format('public.%I', t), p) ORDER BY 1, 2, 3", [roles, tables, TABLE_PRIVILEGES])
const sequenceGrants = (db, roles, sequences) =>
  db.all("SELECT r AS role, s AS object, p AS privilege FROM unnest(?::text[]) r, unnest(?::text[]) s, unnest(?::text[]) p WHERE has_sequence_privilege(r, format('public.%I', s), p) ORDER BY 1, 2, 3", [roles, sequences, SEQUENCE_PRIVILEGES])
/** Roles (of `roles`) that can EXECUTE `fn` (a regprocedure text such as 'public.crew_shift_limit()'). */
const executors = async (db, roles, fn) => (await db.all('SELECT r AS role FROM unnest(?::text[]) r WHERE has_function_privilege(r, ?::regprocedure, ?) ORDER BY 1', [roles, fn, 'EXECUTE'])).map((x) => x.role)
/** True when PUBLIC (every role) can EXECUTE `fn`, including through PostgreSQL's built-in default. */
const publicCanExecute = async (db, fn) =>
  (await db.get("SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = ?::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS yes", [fn])).yes
/** pg_default_acl rows as { 'type schema': acl } (schema '*' = global). */
const defaultAcls = async (db) =>
  Object.fromEntries(
    (await db.all("SELECT d.defaclobjtype::text AS type, coalesce(n.nspname, '*') AS schema, pg_get_userbyid(d.defaclrole) AS for_role, d.defaclacl::text AS acl FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace ORDER BY 1, 2")).map((r) => [`${r.for_role} ${r.type} ${r.schema}`, r.acl]),
  )
/**
 * A recorded Supabase ACL text with the postgres role replaced by `owner` (and no
 * MAINTAIN before PostgreSQL 17), as its sorted entries. PostgreSQL ignores the
 * order of ACL entries, and SQL commands cannot choose it (the owner's entry is
 * always placed last here, first on the project), so entries are compared as a set.
 */
const asFixture = (acl, owner) => {
  const text = acl.replace(/\bpostgres\b/g, owner)
  return aclSet(pgVersion >= 170000 ? text : text.replaceAll('arwdDxtm', 'arwdDxt'))
}
const aclSet = (acl) => (acl ? acl.slice(1, -1).split(',').sort().join(',') : acl)
const MIGRATION_3 = '20261130130000_revoke_browser_role_privileges.sql'

/** Runs `sql` as `role` inside a transaction that is always rolled back; returns the error (or null). */
async function asRole(db, role, sql) {
  const err = await db
    .transaction(async () => {
      await db.exec(`SET LOCAL ROLE ${role}`)
      await db.all(sql)
      throw Object.assign(new Error('rollback'), { code: 'NO_ERROR' })
    })
    .catch((e) => e)
  return err.code === 'NO_ERROR' ? null : err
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
    assert.deepEqual(supabaseMigrations().map((m) => m.version), ['20261126000000', '20261130000000', '20261130130000'])
    await deployLikeSupabase(db)
    const checked = await openPostgres({ connectionString: url })
    await checked.close()
    assert.deepEqual((await db.all('SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version')).map((r) => [r.version, r.name]), [
      ['20261126000000', 'cleantrack_schema'],
      ['20261130000000', 'order_columns'],
      ['20261130130000', 'revoke_browser_role_privileges'],
    ])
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
    assert.deepEqual(pendingErr.pending, ['20261130000000_order_columns.sql', '20261130130000_revoke_browser_role_privileges.sql'])
    assert.equal(await db.get("SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'trucks' AND column_name = 'seq'"), undefined, 'the check changed nothing')
    await deployLikeSupabase(db, { versions: ['20261130000000', '20261130130000'] })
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

// ---------- Browser-role privileges (security migration 20261130130000) ----------

test("security migration: Supabase's browser-role grants are removed; RLS, service_role and Supabase-managed objects untouched", { skip }, async () => {
  const { owner, ownerUrl, db, su } = await supabaseLikeDatabase({ versions: ['20261126000000', '20261130000000'] })
  try {
    // Before: the audit's finding is reproduced (Supabase defaults + PostgreSQL's PUBLIC EXECUTE).
    assert.equal((await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES)).length, 2 * 28 * TABLE_PRIVILEGES.length, `anon/authenticated hold all ${TABLE_PRIVILEGES.length} table privileges on all 28 tables`)
    assert.equal((await sequenceGrants(su, BROWSER_ROLES, IDENTITY_SEQUENCES)).length, 2 * 4 * 3, '... and all 3 on the 4 sequences')
    assert.deepEqual(await executors(su, BROWSER_ROLES, 'public.crew_shift_limit()'), BROWSER_ROLES)
    assert.equal(await publicCanExecute(su, 'public.crew_shift_limit()'), true)
    assert.equal(await asRole(su, 'anon', 'TRUNCATE accounts'), null, 'before: anon could TRUNCATE (RLS does not cover it)')
    const managed = () =>
      su.get(`SELECT (SELECT proacl::text FROM pg_proc WHERE oid = 'public.rls_auto_enable()'::regprocedure) AS acl,
                     (SELECT pg_get_functiondef('public.rls_auto_enable()'::regprocedure)) AS def,
                     (SELECT evtenabled::text || ':' || evtfoid::regprocedure::text FROM pg_event_trigger WHERE evtname = 'ensure_rls') AS event_trigger`)
    const managedBefore = await managed()

    await deployLikeSupabase(db, { versions: ['20261130130000'] })

    // After: no privilege at all for the browser roles on CleanTrack's objects.
    assert.deepEqual(await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES), [], 'no table privileges')
    assert.deepEqual(await sequenceGrants(su, BROWSER_ROLES, IDENTITY_SEQUENCES), [], 'no sequence privileges')
    assert.deepEqual(await executors(su, BROWSER_ROLES, 'public.crew_shift_limit()'), [], 'no EXECUTE on crew_shift_limit()')
    assert.equal(await publicCanExecute(su, 'public.crew_shift_limit()'), false, "PostgreSQL's default PUBLIC EXECUTE removed")
    // ... checked as the roles themselves: refused outright (42501), not just "zero rows".
    for (const role of BROWSER_ROLES)
      for (const sql of ['SELECT count(*) AS n FROM accounts', 'INSERT INTO meta (key, value) VALUES (\'x\', \'y\')', 'TRUNCATE accounts', "SELECT nextval('public.email_log_id_seq')", "SELECT setval('public.email_log_id_seq', 99)", 'SELECT public.crew_shift_limit()'])
        assert.equal((await asRole(su, role, sql))?.code, '42501', `${role}: ${sql}`)

    // Row level security unchanged.
    const rls = await su.all("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity")
    assert.equal(rls.length, 28, 'RLS still on all 28 tables')
    assert.equal((await su.get("SELECT count(*) AS n FROM pg_policies WHERE schemaname = 'public'")).n, 0, 'still no policies')
    // Not touched: service_role, the schema's USAGE, Supabase-managed objects.
    assert.equal((await tableGrants(su, ['service_role'], CLEANTRACK_TABLES)).length, 28 * TABLE_PRIVILEGES.length, 'service_role unchanged')
    assert.equal((await sequenceGrants(su, ['service_role'], IDENTITY_SEQUENCES)).length, 4 * 3)
    assert.deepEqual(await executors(su, ['service_role'], 'public.crew_shift_limit()'), ['service_role'])
    assert.equal((await su.get("SELECT has_schema_privilege('anon', 'public', 'USAGE') AS u")).u, true, 'schema USAGE unchanged')
    assert.deepEqual(await managed(), managedBefore, 'rls_auto_enable() (ACL, definition) and ensure_rls unchanged')
    assert.match(managedBefore.event_trigger, /^O:rls_auto_enable\(\)$/, 'ensure_rls still enabled')
    assert.equal(await publicCanExecute(su, 'public.rls_auto_enable()'), true, 'existing functions keep their PUBLIC EXECUTE (defaults apply to new objects only)')
    // The owner keeps every privilege, and the server's startup check accepts the database.
    assert.equal((await tableGrants(su, [owner], CLEANTRACK_TABLES)).length, 28 * TABLE_PRIVILEGES.length)
    assert.deepEqual(await executors(su, [owner], 'public.crew_shift_limit()'), [owner])
    await (await openPostgres({ connectionString: ownerUrl })).close()
    // Idempotent: running the file again changes nothing (and does not fail).
    const snapshot = async () => JSON.stringify([await defaultAcls(su), await su.all("SELECT relname, relacl::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S') ORDER BY 1"), await su.get("SELECT proacl::text FROM pg_proc WHERE oid = 'public.crew_shift_limit()'::regprocedure")])
    const once = await snapshot()
    await db.exec(readFileSync(join(POSTGRES_MIGRATIONS_DIR, MIGRATION_3), 'utf8'))
    assert.equal(await snapshot(), once, 'second run: identical privileges')
  } finally {
    await db.close()
    await su.close()
  }
})

for (const defaultsScope of ['public', 'global'])
test(`security migration: future tables, sequences and functions grant the browser roles nothing (default grants ${defaultsScope === 'public' ? "per schema, as on Supabase" : 'global'})`, { skip }, async () => {
  const { owner, db, su } = await supabaseLikeDatabase({ defaultsScope })
  try {
    assert.deepEqual(await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES), [], 'existing tables: nothing')
    // New objects created by the deploying role, as a later migration would.
    await db.exec(`CREATE TABLE public.future_table (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, v text);
      CREATE SEQUENCE public.future_seq;
      CREATE FUNCTION public.future_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE SCHEMA future_schema;
      CREATE FUNCTION future_schema.other_fn() RETURNS integer LANGUAGE sql AS 'SELECT 2';`)
    assert.deepEqual(await tableGrants(su, BROWSER_ROLES, ['future_table']), [], 'new table: nothing for anon/authenticated')
    assert.deepEqual(await sequenceGrants(su, BROWSER_ROLES, ['future_seq', 'future_table_id_seq']), [], 'new sequences: nothing')
    for (const fn of ['public.future_fn()', 'future_schema.other_fn()']) {
      assert.deepEqual(await executors(su, BROWSER_ROLES, fn), [], `${fn}: no EXECUTE for anon/authenticated`)
      assert.equal(await publicCanExecute(su, fn), false, `${fn}: no EXECUTE for PUBLIC`)
    }
    assert.equal((await asRole(su, 'anon', 'SELECT count(*) FROM public.future_table'))?.code, '42501')
    // The owner can use them; service_role keeps Supabase's defaults; ensure_rls still turns RLS on.
    assert.equal((await db.get('SELECT public.future_fn() AS v')).v, 1)
    await db.run("INSERT INTO public.future_table (v) VALUES ('ok')")
    assert.equal((await tableGrants(su, [owner], ['future_table'])).length, TABLE_PRIVILEGES.length)
    assert.equal((await tableGrants(su, ['service_role'], ['future_table'])).length, TABLE_PRIVILEGES.length, 'service_role defaults not changed')
    assert.equal((await su.get("SELECT relrowsecurity AS on FROM pg_class WHERE oid = 'public.future_table'::regclass")).on, true, 'ensure_rls enabled RLS on the new table')
  } finally {
    await db.close()
    await su.close()
  }
})

test("security migration: the fixture reproduces Supabase's recorded default privileges exactly; afterwards only the owner and service_role remain", { skip }, async () => {
  const { owner, db, su } = await supabaseLikeDatabase({ versions: ['20261126000000', '20261130000000'] })
  try {
    const rows = async () => Object.fromEntries(Object.entries(await defaultAcls(su)).map(([k, v]) => [k, aclSet(v)]))
    // Before: the same rows as the project's pg_default_acl (grantor, grantees, privileges, schema public, object type), no global rows.
    assert.deepEqual(await rows(), {
      [`${owner} S public`]: asFixture(SUPABASE_DEFAULT_ACLS.S, owner),
      [`${owner} f public`]: asFixture(SUPABASE_DEFAULT_ACLS.f, owner),
      [`${owner} r public`]: asFixture(SUPABASE_DEFAULT_ACLS.r, owner),
    })
    // ... and the deployed objects carry the same ACLs as on the project.
    const acls = await su.all("SELECT relkind::text AS kind, relacl::text AS acl FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S')")
    assert.deepEqual([...new Set(acls.filter((a) => a.kind === 'r').map((a) => aclSet(a.acl)))], [asFixture(SUPABASE_DEFAULT_ACLS.r, owner)], 'all 28 tables')
    assert.deepEqual([...new Set(acls.filter((a) => a.kind === 'S').map((a) => aclSet(a.acl)))], [asFixture(SUPABASE_DEFAULT_ACLS.S, owner)], 'all 4 sequences')

    await deployLikeSupabase(db, { versions: ['20261130130000'] })

    // After: per-schema rows keep only the owner and service_role; a global row removes PUBLIC's EXECUTE.
    const keep = (acl) => asFixture(acl, owner).split(',').filter((e) => !/^(anon|authenticated)=/.test(e)).join(',')
    assert.deepEqual(await rows(), {
      [`${owner} S public`]: keep(SUPABASE_DEFAULT_ACLS.S),
      [`${owner} f *`]: `${owner}=X/${owner}`,
      [`${owner} f public`]: keep(SUPABASE_DEFAULT_ACLS.f),
      [`${owner} r public`]: keep(SUPABASE_DEFAULT_ACLS.r),
    })
  } finally {
    await db.close()
    await su.close()
  }
})

test('PostgreSQL rule: a per-schema REVOKE cannot cancel a global default grant (why the migration also revokes globally)', { skip }, async () => {
  const url = await newDatabase()
  const db = await openPostgres({ connectionString: url, checkSchema: false, max: 1 })
  const role = `ct_rule_${randomBytes(3).toString('hex')}`
  await admin.exec(`CREATE ROLE ${role} NOLOGIN`)
  createdRoles.push(role)
  const createAs = (sql) =>
    db.transaction(async () => {
      await db.exec(`SET LOCAL ROLE ${role}`)
      await db.exec(sql)
    })
  const anonSelects = async (table) => (await db.get("SELECT has_table_privilege('anon', ?, 'SELECT') AS yes", [`public.${table}`])).yes
  try {
    // A global grant (SELECT to anon) and PostgreSQL's built-in global PUBLIC EXECUTE...
    await db.exec(`GRANT CREATE ON SCHEMA public TO ${role};
      ALTER DEFAULT PRIVILEGES FOR ROLE ${role} GRANT SELECT ON TABLES TO anon;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${role} IN SCHEMA public REVOKE SELECT ON TABLES FROM anon;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${role} IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`)
    await createAs("CREATE TABLE public.rule_t1 (x int); CREATE FUNCTION public.rule_f1() RETURNS int LANGUAGE sql AS 'SELECT 1'")
    // ... survive per-schema REVOKEs:
    assert.equal(await anonSelects('rule_t1'), true, 'per-schema REVOKE did not cancel the global SELECT grant')
    assert.equal(await publicCanExecute(db, 'public.rule_f1()'), true, 'per-schema REVOKE did not cancel PUBLIC EXECUTE')
    assert.deepEqual(Object.keys(await defaultAcls(db)), [`${role} r *`], 'the per-schema REVOKEs left no row behind')
    // Global REVOKEs do remove them, for new objects only.
    await db.exec(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role} REVOKE SELECT ON TABLES FROM anon;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${role} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;`)
    await createAs("CREATE TABLE public.rule_t2 (x int); CREATE FUNCTION public.rule_f2() RETURNS int LANGUAGE sql AS 'SELECT 2'")
    assert.equal(await anonSelects('rule_t2'), false)
    assert.equal(await publicCanExecute(db, 'public.rule_f2()'), false)
    assert.equal(await anonSelects('rule_t1'), true, 'existing objects keep their privileges')
    assert.equal(await publicCanExecute(db, 'public.rule_f1()'), true)
  } finally {
    await db.close()
  }
})

test('security migration fails closed: if a browser-role grant would remain, it raises and changes nothing', { skip }, async () => {
  const { ownerUrl, db, su } = await supabaseLikeDatabase({ versions: ['20261126000000', '20261130000000'] })
  const grantor = `ct_grantor_${randomBytes(3).toString('hex')}`
  await admin.exec(`CREATE ROLE ${grantor} NOLOGIN`)
  createdRoles.push(grantor)
  try {
    // A grant to anon made by another role: the owner's REVOKE cannot remove it.
    await su.exec(`GRANT SELECT ON public.meta TO ${grantor} WITH GRANT OPTION`)
    await su.transaction(async () => {
      await su.exec(`SET LOCAL ROLE ${grantor}`)
      await su.exec('GRANT SELECT ON public.meta TO anon')
    })
    const grantsBefore = await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES)
    const aclsBefore = await defaultAcls(su)
    // Through the adapter (as deployLikeSupabase does): rejected, history and privileges unchanged.
    const err = await deployLikeSupabase(db, { versions: ['20261130130000'] }).catch((e) => e)
    assert.equal(err?.code, SQLSTATE.RAISED)
    assert.deepEqual((await su.all('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version')).map((r) => r.version), ['20261126000000', '20261130000000'])
    assert.deepEqual(await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES), grantsBefore, 'every revoke rolled back')
    assert.deepEqual(await defaultAcls(su), aclsBefore, 'default privileges unchanged')
    // The message the Supabase CLI would show names what would remain (plain driver, outside a transaction: still atomic).
    const pg = (await import('pg')).default
    const client = new pg.Client({ connectionString: ownerUrl })
    await client.connect()
    try {
      const raw = await client.query(readFileSync(join(POSTGRES_MIGRATIONS_DIR, MIGRATION_3), 'utf8')).catch((e) => e)
      assert.match(raw.message, /^Browser-role privileges would remain \(table public\.meta -> anon\); nothing was changed\.$/)
    } finally {
      await client.end()
    }
    assert.deepEqual(await tableGrants(su, BROWSER_ROLES, CLEANTRACK_TABLES), grantsBefore, 'still unchanged: the file is one atomic statement')
  } finally {
    await db.close()
    await su.close()
  }
})

test('server as a non-superuser owner after the security migration: seed, sign-in, actions, photos, crew limit, restart', { skip }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: COLLECTION_DAY }) // drivers start trips only on collection days
  const { ownerUrl, db, su } = await supabaseLikeDatabase()
  deployEnv(ownerUrl)
  let srv = await serve(await createApi({ db, tickMs: 0 }))
  let db2
  try {
    assert.deepEqual(await db.get('SELECT rolsuper AS superuser, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user'), { superuser: false, bypass: false }, 'an ordinary role that owns the tables')
    const adm = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    const drv = await srv.login('driver', 'driver.ortiz@cleantrack.ph', DRIVER_PW)
    const res = await srv.login('resident', '0917 555 0192', RESIDENT_PW)
    assert.ok(adm && drv && res, 'seeded accounts sign in')
    assert.equal((await srv.act(drv, 'run/start', {})).status, 200)
    const stop = (await srv.call('/state', null, adm)).json.data.route.stops.find((s, i) => i > 0)
    assert.equal((await srv.act(drv, 'collection/mark', { stopId: stop.id, status: 'collected' })).status, 200)
    const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')
    const rep = await srv.act(res, 'report/add', { category: 'missed', location: 'Sample address, Purok 2', description: 'Test report', photo: png })
    assert.equal(rep.status, 200)
    assert.equal((await srv.call(`/images/${rep.json.data.reports[0].photo.slice(4)}`, null, res)).status, 200, 'bytea upload readable')
    assert.equal((await srv.act(adm, 'broadcast/add', { zone: 'All Puroks', subject: 'Owner test', message: 'Owner role message.', channels: ['App'] })).status, 200)
    // The crew trigger still fires (its function is no longer executable by PUBLIC).
    await db.run("INSERT INTO trucks (id, plate_number, type, status) VALUES ('TRK-SEC', 'P', 'Mini', 'active')")
    for (let i = 1; i <= 3; i++) await db.run("INSERT INTO crew_members (id, name, role, truck_id, status, created_at, shift) VALUES (?, 'C', 'Helper', 'TRK-SEC', 'active', 'now', 'morning')", [`CRW-SEC-${i}`])
    const full = await db.run("INSERT INTO crew_members (id, name, role, truck_id, status, created_at, shift) VALUES ('CRW-SEC-4', 'C', 'Helper', 'TRK-SEC', 'active', 'now', 'morning')").catch((e) => e)
    assert.equal(full.code, SQLSTATE.RAISED, 'PERSONNEL_SHIFT_FULL still raised')
    // Restart through the normal startup check.
    const before = await loadState(db)
    await srv.close()
    db2 = await openPostgres({ connectionString: ownerUrl })
    srv = await serve(await createApi({ db: db2, tickMs: 0 }))
    assert.deepEqual(await loadState(db2), before)
    assert.ok(await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW))
  } finally {
    await srv.close()
    await db.close().catch(() => {})
    await db2?.close().catch(() => {}) // createApi closes only databases it opened itself
    await su.close()
  }
})

// ---------- Import tool (scripts/import-sqlite-to-supabase.mjs), on a fixture ----------

const importDir = BASE_URL ? mkdtempSync(join(tmpdir(), 'cleantrack-import-pg-')) : null
after(() => importDir && rmSync(importDir, { recursive: true, force: true }))
const IMPORT_PW = { 'ACC-ADMIN': 'Import-Admin-Pass-2026', 'ACC-DRV-01': 'Import-Driver-Pass-2026', 'ACC-RES-402': 'Import-Resident-Pass-2026' }
async function builtFixture(name) {
  const path = join(importDir, `${name}.db`)
  const source = await makeImportFixture(path)
  return { source, built: buildImport(path, { hashFor: (id) => hashPassword(IMPORT_PW[id]) }) }
}
const tableCounts = async (db, tables) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, Number((await db.get(`SELECT count(*) AS n FROM public."${t}"`)).n)])))

test('import tool: one transaction, verified before COMMIT; the server then starts on the imported data', { skip }, async () => {
  const { built } = await builtFixture('import-ok')
  const { url, db } = await migrated()
  let srv
  try {
    const { inserted } = await executeImport(db, built, { passwords: IMPORT_PW })
    assert.deepEqual(inserted, built.report.target, 'inserted = planned, per table')
    assert.deepEqual(await checkTarget(db, built, { passwords: IMPORT_PW }), [], 'every value, relationship and password checks out')
    const meta = (await db.all('SELECT key FROM meta ORDER BY key')).map((r) => r.key)
    assert.deepEqual(meta, ['admin_photo', 'data_version', 'saved_at', 'seeded_at'], 'meta: 4 keys; token_secret and active_run_id not imported')
    assert.deepEqual(await db.all("SELECT key FROM settings WHERE key IN ('barangayName', 'officePhone')"), [])
    assert.deepEqual(await tableCounts(db, ['collection_runs', 'collection_records', 'location_history', 'notifications']), { collection_runs: 0, collection_records: 0, location_history: 0, notifications: 0 })
    const hashesBefore = JSON.stringify(await db.all('SELECT id, password_hash FROM accounts ORDER BY id'))
    // The real server on the imported database: no re-seeding, private passwords only.
    deployEnv(url)
    srv = await serve(await createApi({ db, tickMs: 0 }))
    assert.equal(await srv.login('admin', 'admin@cleantrack.gov', demoPasswords.admin), undefined, 'the old public password no longer works')
    const adm = await srv.login('admin', 'admin@cleantrack.gov', IMPORT_PW['ACC-ADMIN'])
    const drv = await srv.login('driver', 'driver.ortiz@cleantrack.ph', IMPORT_PW['ACC-DRV-01'])
    const res = await srv.login('resident', '0917 555 0192', IMPORT_PW['ACC-RES-402'])
    assert.ok(adm && drv && res, 'all three accounts sign in with their new passwords')
    for (const token of [adm, drv, res]) assert.equal((await srv.call('/state', null, token)).status, 200)
    const state = (await srv.call('/state', null, adm)).json.data
    assert.equal(state.trucks.length, built.report.target.trucks)
    assert.equal(JSON.stringify(await db.all('SELECT id, password_hash FROM accounts ORDER BY id')), hashesBefore, 'no account seeded or changed at startup')
    assert.equal((await db.get("SELECT count(*) AS n FROM meta WHERE key = 'token_secret'")).n, 0, 'the server keeps using CLEANTRACK_SECRET (no stored secret)')
  } finally {
    if (srv) await srv.close()
    await db.close().catch(() => {})
  }
})

test('import tool: a second run is refused and changes nothing', { skip }, async () => {
  const { built } = await builtFixture('import-twice')
  const { db } = await migrated()
  try {
    await executeImport(db, built, { passwords: IMPORT_PW })
    const before = await tableCounts(db, built.tables.map((t) => t.table))
    const err = await executeImport(db, built, { passwords: IMPORT_PW }).catch((e) => e)
    assert.ok(err instanceof ImportRefused)
    assert.match(err.message, /already has CleanTrack data/)
    assert.deepEqual(await tableCounts(db, built.tables.map((t) => t.table)), before)
  } finally {
    await db.close()
  }
})

test('import tool: any failure rolls back everything (verification failure, database error)', { skip }, async () => {
  const { built } = await builtFixture('import-fail')
  const { db } = await migrated()
  const tables = built.tables.map((t) => t.table)
  const empty = Object.fromEntries(tables.map((t) => [t, 0]))
  try {
    // A password that does not match the planned hash: checks fail before COMMIT.
    const wrong = await executeImport(db, built, { passwords: { ...IMPORT_PW, 'ACC-ADMIN': 'Not-The-Planned-Pass-1' } }).catch((e) => e)
    assert.ok(wrong instanceof ImportRefused)
    assert.match(wrong.message, /ACC-ADMIN: the new password does not verify.*rolled back/)
    assert.deepEqual(await tableCounts(db, tables), empty, 'nothing kept')
    // A database error halfway (a duplicate primary key in the last planned rows).
    const trucks = built.tables.find((t) => t.table === 'trucks')
    const broken = { ...built, tables: built.tables.map((t) => (t.table === 'trucks' ? { ...t, rows: [...trucks.rows, trucks.rows[0]] } : t)) }
    const dup = await executeImport(db, broken, { passwords: IMPORT_PW }).catch((e) => e)
    assert.equal(dup.code, SQLSTATE.UNIQUE)
    assert.deepEqual(await tableCounts(db, tables), empty, 'nothing kept')
    // After both failures the import can still run.
    await executeImport(db, built, { passwords: IMPORT_PW })
    assert.equal((await db.get('SELECT count(*) AS n FROM accounts')).n, 3)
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

test('server on PostgreSQL: secure seed, sign-in, actions, photos, restart', { skip }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: COLLECTION_DAY }) // drivers start trips only on collection days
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

test('server on PostgreSQL: without barangayName/officePhone settings (planned import) the apps load and settings save; nothing is invented', { skip }, async () => {
  const { url, db } = await migrated()
  deployEnv(url)
  await (await createApi({ db, tickMs: 0 })).close() // secure seed
  await db.run("DELETE FROM settings WHERE key IN ('barangayName', 'officePhone')")
  const db2 = await openPostgres({ connectionString: url })
  const srv = await serve(await createApi({ db: db2, tickMs: 0 }))
  try {
    const adm = await srv.login('admin', 'admin@cleantrack.gov', ADMIN_PW)
    const drv = await srv.login('driver', 'driver.ortiz@cleantrack.ph', DRIVER_PW)
    const res = await srv.login('resident', '0917 555 0192', RESIDENT_PW)
    for (const token of [adm, drv, res]) assert.equal((await srv.call('/state', null, token)).status, 200)
    assert.equal((await srv.call('/state', null, adm)).json.data.settings.barangayName, undefined)
    assert.equal((await srv.act(adm, 'settings/update', { completionTarget: 80 })).status, 200)
    assert.deepEqual(await db.all("SELECT key FROM settings WHERE key IN ('barangayName', 'officePhone')"), [], 'no artificial setting written')
  } finally {
    await srv.close()
    await db2.close().catch(() => {})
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

// ---------- Phase 5.4: six-route demo fixture ----------

test('six-route demo on a disposable PostgreSQL: same layout as SQLite, kept after a restart; refused without "disposable"', { skip }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: COLLECTION_DAY })
  const { url, db } = await migrated()
  deployEnv(url)
  let api = await createApi({ db, tickMs: 0 })
  const layout = (s) => ({
    routes: s.routes.map((r) => [r.id, r.name, r.stops.length, (r.schedules ?? []).map((x) => [x.label, x.days.join(','), x.startTime, x.endTime, x.active])]),
    trucks: s.trucks.map((t) => [t.id, t.plateNumber, t.routeId, t.driverId]),
    drivers: s.drivers.map((d) => [d.id, d.name, d.truckId, d.shift]),
  })
  let db2
  try {
    await assert.rejects(() => applySixRouteDemo(api.service, { dialect: db.dialect }), /PostgreSQL/)
    await applySixRouteDemo(api.service, { dialect: db.dialect, disposable: true })
    const onPg = layout(api.service.state)
    assert.equal(onPg.routes.length, 6)
    assert.equal(new Set(onPg.trucks.map((x) => x[2])).size, 6)
    await api.close()
    db2 = await openPostgres({ connectionString: url })
    api = await createApi({ db: db2, tickMs: 0 })
    assert.deepEqual(layout(api.service.state), onPg, 'the same after a restart')
    // The database itself refuses a second truck on one route.
    await assert.rejects(() => db2.run("UPDATE trucks SET route_id = 'RT-02' WHERE id = 'TRK-03'"), (e) => e.code === SQLSTATE.UNIQUE)
    // The same layout as on SQLite.
    for (const k of ['DATABASE_URL']) delete process.env[k]
    const lite = await createApi({ db: openDatabase(':memory:'), tickMs: 0 })
    await applySixRouteDemo(lite.service, { dialect: 'sqlite' })
    assert.deepEqual(layout(lite.service.state), onPg)
    await lite.close()
  } finally {
    await api.close().catch(() => {})
    await db.close().catch(() => {})
    await db2?.close().catch(() => {})
  }
})

// ---------- Phase 6: one server per database ----------

test('one server per PostgreSQL database: a second server refuses to start; the lock ends with the first server', { skip }, async () => {
  const { url, db } = await migrated()
  await db.close()
  deployEnv(url)
  const { describeError } = await import('../server/logSafe.js')
  const first = await createApi({ tickMs: 0 }) // opens the database itself, like npm start
  let third
  try {
    const err = await createApi({ tickMs: 0 }).then(
      (api) => (api.close(), null),
      (e) => e,
    )
    assert.ok(err, 'the second server was refused')
    assert.equal(err.name, 'InstanceLockError')
    assert.match(describeError(err, { stack: false }), /Another CleanTrack server is already running/)
    assert.ok(!describeError(err, { stack: false }).includes(url), 'no connection string in the message')
    // The first server still works after the refused attempt.
    assert.equal(first.service.state.trucks.length > 0, true)
    // A server given its own adapter (tests, tools) does not take the lock.
    const extra = await openPostgres({ connectionString: url })
    const tool = await createApi({ db: extra, tickMs: 0 })
    await tool.close()
    await extra.close()
    await first.close()
    third = await createApi({ tickMs: 0 })
    assert.ok(third, 'after the first server stops, a new one starts')
  } finally {
    await first.close().catch(() => {})
    await third?.close().catch(() => {})
  }
})
