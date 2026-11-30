// Opens CleanTrack's database and returns an adapter with the same
// promise-based operations for both databases (see server/dbShared.js):
//
//   - SQLite (default): server/data/cleantrack.db, or DB_PATH. Migrations in
//     server/migrations that have not run yet are applied on opening, as
//     before. Existing data is never deleted.
//   - PostgreSQL: only when the server environment sets DATABASE_URL. The
//     schema is checked and NEVER changed on opening (server/dbPostgres.js):
//     Supabase deploys supabase/migrations and is the only migration authority.
//
// DATABASE_URL and other database settings are server-only: never put them
// in VITE_* variables (Vite would send those to the browser).
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sqliteAdapter } from './dbSqlite.js'

export { sqliteAdapter } from './dbSqlite.js'
export { DatabaseError, SQLSTATE, convertPlaceholders, createQueue } from './dbShared.js'

const here = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_DB_PATH = join(here, 'data', 'cleantrack.db')
export const SQLITE_MIGRATIONS_DIR = join(here, 'migrations')

/** True when the server is configured for PostgreSQL (DATABASE_URL is set). */
export const usesPostgres = () => Boolean(process.env.DATABASE_URL)

/** Opens (and migrates) a SQLite database. Synchronous; returns the adapter. */
export function openDatabase(path = process.env.DB_PATH || DEFAULT_DB_PATH) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const raw = new DatabaseSync(path)
  // busy_timeout: a second writer (e.g. another server on the same file) waits up to 5 s for the lock.
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  migrateSqlite(raw)
  return sqliteAdapter(raw)
}

function migrateSqlite(raw) {
  raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
  const done = new Set(raw.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name))
  for (const file of readdirSync(SQLITE_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue
    raw.exec('BEGIN')
    try {
      raw.exec(readFileSync(join(SQLITE_MIGRATIONS_DIR, file), 'utf8'))
      raw.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString())
      raw.exec('COMMIT')
    } catch (err) {
      raw.exec('ROLLBACK')
      throw err
    }
  }
}

/**
 * The database this server is configured for: PostgreSQL when DATABASE_URL
 * is set (schema checked, not changed), else SQLite.
 */
export async function openConfiguredDatabase() {
  if (usesPostgres()) {
    const { openPostgres } = await import('./dbPostgres.js')
    return openPostgres({ connectionString: process.env.DATABASE_URL })
  }
  return openDatabase()
}
