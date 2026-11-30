// Shows whether a PostgreSQL database's Supabase migration history matches
// supabase/migrations. READ-ONLY: it never applies, records, repairs or
// changes anything (two SELECT queries).
//
//   npm run db:status        (needs DATABASE_URL in the server environment or .env)
//
// Supabase is CleanTrack's only migration authority for PostgreSQL: migrations
// are deployed by Supabase (its GitHub integration or the Supabase CLI), and
// only as an approved step. The server refuses to start unless this shows
// "up to date". A mismatch is reported, never reconciled automatically.
// The connection string and password are never printed (host and database only).
// SQLite needs no command: its own migrations (server/migrations) run when the server opens it.
import { POSTGRES_MIGRATIONS_DIR, SUPABASE_HISTORY_TABLE, compareMigrations, openPostgres, readSupabaseHistory, supabaseMigrations } from '../server/dbPostgres.js'
import { describeError } from '../server/logSafe.js'

const fail = (msg) => {
  console.error(`db:status: ${msg}`)
  process.exit(1)
}

const url = process.env.DATABASE_URL
if (!url) fail('DATABASE_URL is not set (server environment or .env). Nothing was checked.')
let target
try {
  const u = new URL(url)
  target = { host: u.hostname, database: decodeURIComponent(u.pathname.replace(/^\//, '')) || '(default)' }
} catch {
  fail('DATABASE_URL is not a valid postgres:// connection string. Nothing was checked.')
}
const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.host)
console.log(`Target: PostgreSQL database "${target.database}" on ${local ? 'this machine' : target.host} (read-only check)`)

let files
try {
  files = supabaseMigrations(POSTGRES_MIGRATIONS_DIR)
} catch (err) {
  fail(err.message)
}
let db
try {
  db = await openPostgres({ connectionString: url, checkSchema: false, max: 1 })
} catch (err) {
  fail(describeError(err, { stack: false }))
}
let exitCode = 0
try {
  const history = await readSupabaseHistory(db)
  if (history === null) {
    console.log(`No Supabase migration history (${SUPABASE_HISTORY_TABLE}): the schema has not been deployed.`)
    console.log(`Local migrations waiting for an approved Supabase deployment (${files.length}):\n${files.map((m) => `  - ${m.file}`).join('\n')}`)
    exitCode = 1
  } else {
    const { applied, pending, unknown } = compareMigrations(files, history)
    console.log(`Deployed (${applied.length}):${applied.length ? '\n' + applied.map((m) => `  - ${m.file}`).join('\n') : ' none'}`)
    console.log(`Not deployed (${pending.length}):${pending.length ? '\n' + pending.map((m) => `  - ${m.file}`).join('\n') : ' none'}`)
    console.log(`Unknown versions in the database's history (${unknown.length}):${unknown.length ? '\n' + unknown.map((v) => `  - ${v}`).join('\n') : ' none'}`)
    if (pending.length || unknown.length) {
      console.log('The history does not match this code: the server will refuse to start. Nothing was changed; resolve it deliberately (never with an automatic repair).')
      exitCode = 1
    } else console.log('Up to date: the server will accept this database.')
  }
} catch (err) {
  fail(describeError(err, { stack: false }))
} finally {
  await db.close()
}
process.exit(exitCode)
