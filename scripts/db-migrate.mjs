// Applies CleanTrack's PostgreSQL schema (supabase/migrations) to the database
// in DATABASE_URL. The server itself never changes a PostgreSQL schema; this
// command is the only way, and it is explicit:
//
//   npm run db:migrate                          list the migrations not applied yet (changes nothing)
//   npm run db:migrate -- --apply               apply them (local database only)
//   npm run db:migrate -- --apply --allow-remote   apply them to a non-local database (e.g. Supabase),
//                                               only when that deployment step has been approved
//
// Safety: each migration runs in its own transaction and is recorded in
// schema_migrations; a database with CleanTrack tables but no migration
// history is refused. The connection string and password are never printed
// (only the host and database name).
// SQLite needs no command: its migrations (server/migrations) run when the server opens it.
import { POSTGRES_MIGRATIONS_DIR, migratePostgres, openPostgres, postgresMigrationFiles } from '../server/dbPostgres.js'
import { describeError } from '../server/logSafe.js'

const args = new Set(process.argv.slice(2))
const fail = (msg) => {
  console.error(`db:migrate: ${msg}`)
  process.exit(1)
}

const url = process.env.DATABASE_URL
if (!url) fail('DATABASE_URL is not set (server environment or .env). Nothing was changed.')
let target
try {
  const u = new URL(url)
  target = { host: u.hostname, database: decodeURIComponent(u.pathname.replace(/^\//, '')) || '(default)' }
} catch {
  fail('DATABASE_URL is not a valid postgres:// connection string. Nothing was changed.')
}
const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.host)
console.log(`Target: PostgreSQL database "${target.database}" on ${local ? 'this machine' : target.host}`)

let db
try {
  db = await openPostgres({ connectionString: url, checkSchema: false, max: 1 })
} catch (err) {
  fail(`${describeError(err, { stack: false })} Nothing was changed.`)
}
try {
  const hasHistory = Boolean((await db.get("SELECT to_regclass('public.schema_migrations') AS t"))?.t)
  const applied = hasHistory ? new Set((await db.all('SELECT name FROM schema_migrations')).map((r) => r.name)) : new Set()
  const pending = postgresMigrationFiles(POSTGRES_MIGRATIONS_DIR).filter((f) => !applied.has(f))
  if (!pending.length) {
    console.log('The schema is up to date. Nothing to do.')
  } else if (!args.has('--apply')) {
    console.log(`Not applied yet (${pending.length}):\n${pending.map((f) => `  - ${f}`).join('\n')}\nNothing was changed. To apply: npm run db:migrate -- --apply${local ? '' : ' --allow-remote'}`)
  } else if (!local && !args.has('--allow-remote')) {
    fail(`${target.host} is not a local database. Add --allow-remote only for an approved deployment step. Nothing was changed.`)
  } else {
    const { applied: done } = await migratePostgres(db, { log: (m) => console.log(`  ${m}`) })
    console.log(`Applied ${done.length} migration(s).`)
  }
} catch (err) {
  // Log-safe: codes and names only (server/logSafe.js).
  fail(`${describeError(err, { stack: false })} (nothing from the failed migration was kept)`)
} finally {
  await db.close()
}
