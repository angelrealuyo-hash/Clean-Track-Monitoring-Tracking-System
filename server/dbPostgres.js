// PostgreSQL adapter (the `pg` connection pool). Used only when the server
// environment sets DATABASE_URL. Server-side only: the connection string is
// never logged, printed or sent to the browser.
//
// - Queries use `?` placeholders (converted to $1, $2, ...).
// - BIGINT (int8) values come back as JavaScript numbers when they fit
//   exactly (Number.MAX_SAFE_INTEGER); larger values stay text, so no value
//   is ever silently changed. Other types: integer/double -> number,
//   bytea -> Buffer, text -> string, as with SQLite.
// - A transaction uses one pooled connection; every query made inside it (also
//   in helpers given this adapter) runs on that connection. The outermost
//   level takes a database-wide write lock first (like SQLite's BEGIN
//   IMMEDIATE), so two servers' saves can never interleave.
// - Migrations: Supabase is the ONLY migration authority for PostgreSQL. The
//   files in supabase/migrations are deployed by Supabase (its GitHub
//   integration or the Supabase CLI), which records each one in
//   supabase_migrations.schema_migrations. CleanTrack never applies,
//   records, repairs or reconciles migrations: openPostgres() only READS that
//   history and refuses to start unless it matches the files exactly
//   (checkPostgresSchema). `npm run db:status` shows the same comparison.
import { AsyncLocalStorage } from 'node:async_hooks'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseError, convertPlaceholders, postgresError } from './dbShared.js'
import { scrub } from './logSafe.js'

export const POSTGRES_MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations')
// Any fixed number: the key of CleanTrack's write lock (pg_advisory_xact_lock).
export const WRITE_LOCK_KEY = 762_201_126
// Another fixed number: held (session-level) by the one running CleanTrack server
// for its whole life, so a second server on the same database refuses to start.
export const INSTANCE_LOCK_KEY = 762_201_127

export class InstanceLockError extends Error {
  constructor() {
    super('Another CleanTrack server is already running on this PostgreSQL database. Stop it first: only one server may use a database (each runs the background job and live updates).')
    this.name = 'InstanceLockError'
  }
}

const INT8_OID = 20

/** int8 text -> number when exact, else the text unchanged. */
export function parseBigint(text) {
  if (text === null) return null
  const n = Number(text)
  return Number.isSafeInteger(n) && String(n) === String(text).replace(/^\+/, '') ? n : text
}

// ---------- Encrypted, verified connections to remote servers ----------
// A remote PostgreSQL connection must verify the server's certificate AND its
// name (sslmode=verify-full); otherwise the password and every query could be
// read or redirected on the way. Without sslmode the driver does not encrypt
// at all, and Supabase's dashboard copies connection strings without one.
// Local servers (localhost, 127.0.0.1, ::1, Unix sockets: the throwaway test
// databases) are exempt. Messages never contain the connection string.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

export class InsecureConnectionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InsecureConnectionError'
  }
}

/**
 * Where a connection string points, read with the same rules as the driver
 * (pg-connection-string): a ?host= parameter overrides the host, the last of
 * repeated parameters wins, Unix sockets are paths. Returns { host, params }.
 * Throws InsecureConnectionError (without the string) if it cannot be read.
 */
export function connectionTarget(connectionString) {
  const invalid = () => new InsecureConnectionError('DATABASE_URL is not a valid PostgreSQL connection string. Nothing was connected.')
  if (typeof connectionString !== 'string' || !connectionString) throw invalid()
  if (connectionString.charAt(0) === '/') return { host: connectionString.split(' ')[0], params: {} }
  let str = connectionString
  if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(str)) str = encodeURI(str).replace(/%25(\d\d)/g, '%$1')
  let url
  let dummyHost = false
  try {
    try {
      url = new URL(str, 'postgres://base')
    } catch {
      url = new URL(str.replace('@/', '@___DUMMY___/'), 'postgres://base')
      dummyHost = true
    }
  } catch {
    throw invalid()
  }
  const params = {}
  for (const [key, value] of url.searchParams.entries()) params[key] = value // the last one wins, as in the driver
  try {
    if (url.protocol === 'socket:') return { host: decodeURI(url.pathname), params }
    const hostname = (dummyHost ? '' : url.hostname).replace(/^\[(.+)\]$/, '$1')
    return { host: params.host || decodeURIComponent(hostname), params }
  } catch {
    throw invalid()
  }
}

/**
 * Throws InsecureConnectionError unless the connection string is for a local
 * server or uses sslmode=verify-full. Returns { local } when it is acceptable.
 * Checked before any connection is attempted (openPostgres).
 */
export function assertSecureConnection(connectionString) {
  const { host, params } = connectionTarget(connectionString)
  // An empty host means PGHOST, or else localhost (the driver's default).
  const effectiveHost = host || process.env.PGHOST || 'localhost'
  if (LOCAL_HOSTS.has(effectiveHost) || effectiveHost.startsWith('/')) return { local: true }
  if (params.sslmode === 'verify-full') return { local: false }
  const mode = params.sslmode === undefined ? 'has no sslmode' : /^[a-z-]{1,20}$/.test(params.sslmode) ? `uses sslmode=${params.sslmode}` : 'uses an unsupported sslmode'
  throw new InsecureConnectionError(
    `Refusing to connect: a remote PostgreSQL connection must verify the server's certificate and name (sslmode=verify-full), but DATABASE_URL ${mode}. ` +
      "Add sslmode=verify-full&sslrootcert=<path to the server's CA certificate> (Supabase: Database settings, SSL Configuration). Nothing was connected.",
  )
}

export class PostgresSchemaError extends Error {
  constructor(message, { pending = [], unknown = [] } = {}) {
    super(message)
    this.name = 'PostgresSchemaError'
    this.pending = pending // local migrations missing from the database's history ("<version>_<name>")
    this.unknown = unknown // versions in the database's history with no local file
  }
}

// Supabase's migration history (created and written only by Supabase).
export const SUPABASE_HISTORY_TABLE = 'supabase_migrations.schema_migrations'
// The Supabase CLI's filename rule (MIGRATE_FILE_PATTERN in the CLI source):
// `<digits>_<name>.sql`; the version is the digits, compared as text.
export const SUPABASE_MIGRATION_FILE = /^([0-9]+)_(.*)\.sql$/u

/**
 * The local migrations as Supabase sees them: [{ version, name, file }] in
 * version order. A .sql file that does not follow Supabase's naming, or two
 * files with one version, is an error (never skipped silently).
 */
export function supabaseMigrations(dir = POSTGRES_MIGRATIONS_DIR) {
  const out = []
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql'))) {
    const m = SUPABASE_MIGRATION_FILE.exec(file)
    if (!m) throw new PostgresSchemaError(`supabase/migrations/${file} does not follow Supabase's <version>_<name>.sql naming. Nothing was checked.`)
    out.push({ version: m[1], name: m[2], file })
  }
  out.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
  for (let i = 1; i < out.length; i++)
    if (out[i].version === out[i - 1].version) throw new PostgresSchemaError(`Two migration files share version ${out[i].version} (${out[i - 1].file}, ${out[i].file}). Nothing was checked.`)
  return out
}

/** The versions in Supabase's migration history (sorted), or null when the history table does not exist. Read-only. */
export async function readSupabaseHistory(db) {
  const table = await db.get(`SELECT to_regclass('${SUPABASE_HISTORY_TABLE}') AS t`)
  if (!table?.t) return null
  return (await db.all(`SELECT version FROM ${SUPABASE_HISTORY_TABLE} ORDER BY version`)).map((r) => String(r.version))
}

/** Local files vs history: { applied, pending, unknown }. Exact version match only. */
export function compareMigrations(local, historyVersions) {
  const inHistory = new Set(historyVersions)
  const localVersions = new Set(local.map((m) => m.version))
  return {
    applied: local.filter((m) => inHistory.has(m.version)),
    pending: local.filter((m) => !inHistory.has(m.version)),
    unknown: historyVersions.filter((v) => !localVersions.has(v)),
  }
}

/**
 * Opens a pooled PostgreSQL adapter. `pool` may be given (tests); otherwise
 * one is created from `connectionString`. Checks Supabase's migration
 * history unless checkSchema is false (`npm run db:status`, which reports instead).
 */
export async function openPostgres({ connectionString, pool, checkSchema = true, max = 5, migrationsDir = POSTGRES_MIGRATIONS_DIR } = {}) {
  let ownPool = false
  if (!pool) {
    if (!connectionString) throw new Error('DATABASE_URL is not set.')
    assertSecureConnection(connectionString) // before any connection: remote servers need sslmode=verify-full
    const pg = (await import('pg')).default
    const types = { getTypeParser: (oid, format) => (oid === INT8_OID && format !== 'binary' ? parseBigint : pg.types.getTypeParser(oid, format)) }
    pool = new pg.Pool({ connectionString, max, types, application_name: 'cleantrack', idleTimeoutMillis: 30_000, connectionTimeoutMillis: 15_000 })
    // A broken idle connection must not crash the server; the pool replaces it.
    pool.on('error', (err) => console.error(`[CleanTrack] PostgreSQL connection error (${err.code ?? 'unknown'}).`))
    ownPool = true
  }
  const adapter = new PostgresAdapter(pool, ownPool)
  try {
    if (checkSchema) await checkPostgresSchema(adapter, migrationsDir)
  } catch (err) {
    await adapter.close().catch(() => {})
    if (err instanceof DatabaseError || err instanceof PostgresSchemaError) throw err
    // Connection problems (bad address, refused, invalid URL, ...): a clean
    // error without the original, whose fields may hold the connection string.
    throw new Error(`Could not connect to PostgreSQL (${err?.code ?? err?.name ?? 'error'}): ${scrub(err?.message ?? err)}`)
  }
  return adapter
}

class PostgresAdapter {
  dialect = 'postgres'
  // Byte-order text comparison, the same as SQLite (deterministic ORDER BY).
  collateC = ' COLLATE "C"'

  #pool
  #ownPool
  #tx = new AsyncLocalStorage()

  constructor(pool, ownPool) {
    this.#pool = pool
    this.#ownPool = ownPool
  }

  location() {
    return null
  }

  async #query(text, params) {
    const client = this.#tx.getStore()?.client ?? this.#pool
    try {
      return await client.query(params ? { text: convertPlaceholders(text), values: params } : text)
    } catch (err) {
      throw postgresError(err)
    }
  }

  async all(sql, params = []) {
    return (await this.#query(sql, params)).rows
  }

  async get(sql, params = []) {
    return (await this.#query(sql, params)).rows[0]
  }

  async run(sql, params = []) {
    const r = await this.#query(sql, params)
    return { changes: r.rowCount ?? 0 }
  }

  /** SQL without parameters (several statements allowed: migrations). */
  async exec(sql) {
    await this.#query(sql, null)
  }

  async transaction(fn) {
    const ctx = this.#tx.getStore()
    if (ctx) {
      const name = `sp${++ctx.depth}`
      await ctx.client.query(`SAVEPOINT ${name}`)
      try {
        const result = await fn()
        await ctx.client.query(`RELEASE SAVEPOINT ${name}`)
        return result
      } catch (err) {
        await ctx.client.query(`ROLLBACK TO SAVEPOINT ${name}`)
        await ctx.client.query(`RELEASE SAVEPOINT ${name}`)
        throw postgresError(err)
      } finally {
        ctx.depth--
      }
    }
    const client = await this.#pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK_KEY])
      const result = await this.#tx.run({ client, depth: 0 }, fn)
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        broken = true // the connection is unusable: do not return it to the pool
      }
      throw postgresError(err)
    } finally {
      client.release(broken)
    }
  }

  #instanceClient = null

  /**
   * Takes the one-server lock on a dedicated connection and keeps it until
   * close(). Throws InstanceLockError when another server holds it. Writes nothing;
   * the lock ends by itself if this process stops or its connection drops.
   */
  async holdInstanceLock() {
    if (this.#instanceClient) return
    const client = await this.#pool.connect()
    client.on('error', (err) => console.error(`[CleanTrack] The one-server lock connection was lost (${err.code ?? 'unknown'}).`))
    let ok = false
    try {
      ok = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [INSTANCE_LOCK_KEY])).rows[0].ok === true
    } catch (err) {
      client.release(true)
      throw postgresError(err)
    }
    if (!ok) {
      client.release()
      throw new InstanceLockError()
    }
    this.#instanceClient = client
  }

  async close() {
    if (this.#instanceClient) {
      const client = this.#instanceClient
      this.#instanceClient = null
      await client.query('SELECT pg_advisory_unlock($1)', [INSTANCE_LOCK_KEY]).catch(() => {})
      client.release(true) // never reuse the lock's connection
    }
    if (this.#ownPool) await this.#pool.end()
  }
}

const NEVER_REPAIR = 'CleanTrack never changes the schema or the migration history; deploy migrations only through Supabase, as an approved step, and never repair the history automatically.'

/**
 * Throws PostgresSchemaError unless Supabase's migration history matches the
 * files in supabase/migrations exactly: the history table exists, every local
 * version is in it (none pending), and it has no version without a local file
 * (none unknown). Strictly read-only: two SELECTs, no writes.
 */
export async function checkPostgresSchema(db, dir = POSTGRES_MIGRATIONS_DIR) {
  const local = supabaseMigrations(dir)
  const history = await readSupabaseHistory(db)
  if (history === null)
    throw new PostgresSchemaError(
      `This PostgreSQL database has no Supabase migration history (${SUPABASE_HISTORY_TABLE}), so the CleanTrack schema has not been deployed. ${NEVER_REPAIR}`,
      { pending: local.map((m) => m.file) },
    )
  const { pending, unknown } = compareMigrations(local, history)
  if (pending.length || unknown.length) {
    const parts = []
    if (pending.length) parts.push(`${pending.length} migration(s) not deployed: ${pending.map((m) => m.file).join(', ')}`)
    if (unknown.length) parts.push(`${unknown.length} version(s) in the database's history with no file in supabase/migrations (the database is ahead of this code or the history differs): ${unknown.join(', ')}`)
    throw new PostgresSchemaError(`The PostgreSQL migration history does not match this code: ${parts.join('; ')}. ${NEVER_REPAIR}`, { pending: pending.map((m) => m.file), unknown })
  }
  return { applied: local.length }
}
