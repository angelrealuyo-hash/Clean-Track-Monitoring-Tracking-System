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
// - The schema is NEVER changed at startup: openPostgres() refuses to start
//   when a migration in supabase/migrations has not been applied. Migrations
//   run only through `npm run db:migrate` (migratePostgres).
import { AsyncLocalStorage } from 'node:async_hooks'
import { readdirSync, readFileSync } from 'node:fs'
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
  constructor(message, missing = []) {
    super(message)
    this.name = 'PostgresSchemaError'
    this.missing = missing
  }
}

/** Migration files (sorted) that the database must have applied. */
export function postgresMigrationFiles(dir = POSTGRES_MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
}

/**
 * Opens a pooled PostgreSQL adapter. `pool` may be given (tests); otherwise
 * one is created from `connectionString`. Checks the schema unless
 * checkSchema is false (the migration command).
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

/** Throws PostgresSchemaError unless every migration file has been applied. Read-only. */
export async function checkPostgresSchema(db, dir = POSTGRES_MIGRATIONS_DIR) {
  const required = postgresMigrationFiles(dir)
  const table = await db.get("SELECT to_regclass('public.schema_migrations') AS t")
  if (!table?.t)
    throw new PostgresSchemaError('The PostgreSQL database has no CleanTrack schema yet. Apply it with "npm run db:migrate" (see docs/SUPABASE.md). The server never changes the schema by itself.', required)
  const applied = new Set((await db.all('SELECT name FROM schema_migrations')).map((r) => r.name))
  const missing = required.filter((f) => !applied.has(f))
  if (missing.length)
    throw new PostgresSchemaError(`The PostgreSQL schema is not up to date: ${missing.length} migration(s) not applied (${missing.join(', ')}). Apply them with "npm run db:migrate". The server never changes the schema by itself.`, missing)
  return { applied: required.length }
}

/**
 * Applies the migrations in supabase/migrations that are not applied yet,
 * each in its own transaction, recording it in schema_migrations. Only for
 * `npm run db:migrate` and the isolated PostgreSQL tests.
 */
export async function migratePostgres(db, { dir = POSTGRES_MIGRATIONS_DIR, log = () => {} } = {}) {
  const files = postgresMigrationFiles(dir)
  const hasTable = Boolean((await db.get("SELECT to_regclass('public.schema_migrations') AS t"))?.t)
  if (!hasTable) {
    // A database without the history table must not hold CleanTrack tables.
    const existing = await db.get("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('accounts', 'trucks', 'routes', 'residents', 'meta')")
    if (existing.n > 0) throw new PostgresSchemaError('CleanTrack tables exist but schema_migrations does not: refusing to guess which migrations ran. Nothing was changed.')
  }
  const applied = hasTable ? new Set((await db.all('SELECT name FROM schema_migrations')).map((r) => r.name)) : new Set()
  const done = []
  for (const file of files) {
    if (applied.has(file)) continue
    await db.transaction(async () => {
      await db.exec(readFileSync(join(dir, file), 'utf8'))
      await db.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', [file, new Date().toISOString()])
    })
    done.push(file)
    log(`applied ${file}`)
  }
  return { applied: done, total: files.length }
}
