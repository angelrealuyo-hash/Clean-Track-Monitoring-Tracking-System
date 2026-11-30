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

const INT8_OID = 20

/** int8 text -> number when exact, else the text unchanged. */
export function parseBigint(text) {
  if (text === null) return null
  const n = Number(text)
  return Number.isSafeInteger(n) && String(n) === String(text).replace(/^\+/, '') ? n : text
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

  async close() {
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
