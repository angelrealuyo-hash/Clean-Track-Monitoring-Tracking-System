// Imports the approved CleanTrack demo data into an EMPTY Supabase PostgreSQL
// database: Phase 2 migration plan, revision 2 (61 of the 83 rows of the
// verified backup snapshot). Everything is demo / simulated data.
//
//   node scripts/import-sqlite-to-supabase.mjs --source <snapshot.db>
//       PLAN (default): reads the snapshot and shows what would be imported.
//       No database connection.
//   node --env-file=.env.supabase scripts/import-sqlite-to-supabase.mjs --source <snapshot.db> --execute --expect-host <host>
//       EXECUTE: imports in ONE transaction (all or nothing). Needs
//       CLEANTRACK_IMPORT_ADMIN_PASSWORD, CLEANTRACK_IMPORT_DRIVER_PASSWORD and
//       CLEANTRACK_IMPORT_RESIDENT_PASSWORD (new private passwords, plan P1).
//   node --env-file=.env.supabase scripts/import-sqlite-to-supabase.mjs --source <snapshot.db> --verify --expect-host <host>
//       VERIFY: read-only check of the target against the plan.
//
// Safety:
// - Source: only the approved snapshot (SHA-256 checked). It is copied to a
//   private temporary folder and opened read-only there: neither the backup
//   folder nor the live database is opened.
// - Target: the shared adapter (sslmode=verify-full for remote servers, the
//   Supabase migration history must match), and --expect-host must name its host.
//   The import refuses unless all 28 CleanTrack tables are empty, so it can
//   never run twice or mix with other data. A failed run changes nothing.
// - Before COMMIT it checks: row counts per table, every imported value read
//   back equal to the planned value, relationships, meta.seeded_at present,
//   meta.token_secret absent, no public demo password, each new password works.
// - Never printed or written to a file: passwords, password hashes,
//   meta.token_secret, the connection string. Only table names, account ids,
//   counts, the target host and database name are printed.
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword, verifyPassword } from '../server/auth.js'
import { credentialProblem, publicPasswordAccounts } from '../server/credentials.js'
import { connectionTarget, openPostgres } from '../server/dbPostgres.js'
import { describeError } from '../server/logSafe.js'

// ---------- The approved plan (Phase 2, revision 2) ----------

export const APPROVED_SOURCE_SHA256 = '78f34518e594a59d52a2cb51f730203292980c780f5f22823472aed5c30a28b7'

export const RULES = Object.freeze({
  /** Whole tables left out: today's test activity (stays in SQLite and its backups). */
  excludeTables: ['collection_runs', 'collection_records', 'location_history', 'notifications'],
  /** The only meta keys imported. token_secret (development sign-in secret) and active_run_id never are. */
  metaKeys: ['admin_photo', 'data_version', 'saved_at', 'seeded_at'],
  /** Settings deferred until their values are verified. */
  excludeSettings: ['barangayName', 'officePhone'],
  /** Accounts imported with a NEW password hash (plan P1): account id -> environment variable. */
  accountPasswords: {
    'ACC-ADMIN': 'CLEANTRACK_IMPORT_ADMIN_PASSWORD',
    'ACC-DRV-01': 'CLEANTRACK_IMPORT_DRIVER_PASSWORD',
    'ACC-RES-402': 'CLEANTRACK_IMPORT_RESIDENT_PASSWORD',
  },
  /** Insert order (no foreign keys; logical order). Tables not listed follow, alphabetically. */
  order: ['settings', 'meta', 'routes', 'route_stops', 'schedules', 'trucks', 'drivers', 'residents', 'accounts', 'truck_sessions', 'simulation_state', 'schema_migrations'],
})

const ZERO = { broadcasts: 0, collection_feedback: 0, crew_members: 0, driver_issues: 0, email_log: 0, maintenance_records: 0, notification_reads: 0, report_history: 0, reports: 0, route_schedules: 0, schedule_exceptions: 0, uploads: 0 }
export const APPROVED_COUNTS = Object.freeze({
  source: { ...ZERO, accounts: 3, collection_records: 2, collection_runs: 1, drivers: 3, location_history: 13, meta: 6, notifications: 2, residents: 1, route_stops: 14, routes: 2, schedules: 7, schema_migrations: 11, settings: 9, simulation_state: 1, truck_sessions: 4, trucks: 4 },
  target: { ...ZERO, accounts: 3, collection_records: 0, collection_runs: 0, drivers: 3, location_history: 0, meta: 4, notifications: 0, residents: 1, route_stops: 14, routes: 2, schedules: 7, schema_migrations: 11, settings: 7, simulation_state: 1, truck_sessions: 4, trucks: 4 },
})

export class ImportRefused extends Error {
  constructor(message) {
    super(message)
    this.name = 'ImportRefused'
  }
}
const refuse = (msg) => {
  throw new ImportRefused(msg)
}
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0)

// ---------- Building the rows to import (no database connection) ----------

/**
 * Reads a SQLite file (read-only) and applies the rules. `counts` (optional):
 * the approved source and target counts; any difference is refused.
 * `hashFor(accountId)`: the new password hash, or null in plan mode.
 * Returns { tables: [{ table, columns, pk, rows }], report }.
 */
export function buildImport(sqlitePath, { rules = RULES, counts = null, hashFor = () => null } = {}) {
  const src = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const names = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
    const ordered = [...rules.order.filter((t) => names.includes(t)), ...names.filter((t) => !rules.order.includes(t))]
    const report = { source: {}, target: {}, excluded: [], changed: [] }
    const tables = []
    let idCounters = null
    for (const table of ordered) {
      const info = src.prepare(`PRAGMA table_info("${table}")`).all()
      const columns = info.map((c) => c.name)
      const pk = info.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name)
      const all = src.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map((r) => ({ ...r }))
      report.source[table] = all.length
      let rows = all
      const key = (r) => pk.map((c) => r[c]).join('/')
      if (rules.excludeTables.includes(table)) {
        for (const r of all) report.excluded.push(`${table}:${key(r)}`)
        rows = []
      } else if (table === 'meta') {
        for (const k of rules.metaKeys) if (!all.some((r) => r.key === k)) refuse(`meta.${k} is missing in the source (it must be imported).`)
        for (const r of all) if (!rules.metaKeys.includes(r.key)) report.excluded.push(`meta:${r.key}`)
        rows = all.filter((r) => rules.metaKeys.includes(r.key))
      } else if (table === 'settings') {
        for (const r of all) if (rules.excludeSettings.includes(r.key)) report.excluded.push(`settings:${r.key}`)
        rows = all.filter((r) => !rules.excludeSettings.includes(r.key))
        idCounters = all.find((r) => r.key === 'idCounters')?.value_json ?? null
      } else if (table === 'accounts') {
        const ids = all.map((r) => r.id).sort()
        const planned = Object.keys(rules.accountPasswords).sort()
        if (JSON.stringify(ids) !== JSON.stringify(planned)) refuse(`The source accounts (${ids.join(', ')}) are not the planned ones (${planned.join(', ')}).`)
        rows = all.map((r) => ({ ...r, password_hash: hashFor(r.id) }))
        for (const r of all) report.changed.push(`accounts:${r.id}: password_hash replaced by the hash of a new private password`)
      } else if (table === 'truck_sessions') {
        // Runs are not imported, so a session may not point to one.
        const keptRuns = rules.excludeTables.includes('collection_runs') ? new Set() : new Set(src.prepare('SELECT id FROM collection_runs').all().map((r) => r.id))
        rows = all.map((r) => {
          if (r.active_run_id && !keptRuns.has(r.active_run_id)) {
            report.changed.push(`truck_sessions:${r.truck_id}: active_run_id ${r.active_run_id} -> NULL (run not imported)`)
            return { ...r, active_run_id: null }
          }
          return r
        })
      }
      report.target[table] = rows.length
      tables.push({ table, columns, pk, rows })
    }
    if (tables.some((t) => t.table === 'meta' && t.rows.some((r) => r.key === 'token_secret'))) refuse('meta.token_secret would be imported. Refused.')
    if (counts) {
      for (const [side, label] of [['source', 'source'], ['target', 'planned import']]) {
        const diff = Object.keys({ ...counts[side], ...report[side] }).filter((t) => counts[side][t] !== report[side][t])
        if (diff.length) refuse(`The ${label} row counts differ from the approved plan in: ${diff.map((t) => `${t} (plan ${counts[side][t] ?? '-'}, actual ${report[side][t] ?? '-'})`).join(', ')}. The plan must be reviewed again.`)
      }
    }
    return { tables, report, idCounters }
  } finally {
    src.close()
  }
}

// ---------- Executing and verifying (PostgreSQL) ----------

const pkOrder = (pk) => (a, b) => {
  for (const c of pk) {
    const x = a[c]
    const y = b[c]
    if (x === y) continue
    return typeof x === 'number' && typeof y === 'number' ? x - y : String(x) < String(y) ? -1 : 1
  }
  return 0
}

/**
 * Checks the target against the built import: returns a list of problems
 * (empty = all good). `passwords` (optional): accountId -> password, each must verify.
 */
export async function checkTarget(db, built, { passwords = null } = {}) {
  const problems = []
  for (const { table, columns, pk, rows } of built.tables) {
    const actual = (await db.all(`SELECT ${columns.map((c) => `"${c}"`).join(', ')} FROM public."${table}"`)).map((r) => ({ ...r }))
    if (actual.length !== rows.length) {
      problems.push(`${table}: ${actual.length} rows, expected ${rows.length}`)
      continue
    }
    const sort = pkOrder(pk)
    const a = [...actual].sort(sort)
    const e = [...rows].sort(sort)
    const differing = a.filter((r, i) => columns.some((c) => JSON.stringify(r[c]) !== JSON.stringify(e[i][c]))).length
    if (differing) problems.push(`${table}: ${differing} row(s) differ from the planned values`)
  }
  const meta = (await db.all('SELECT key FROM public.meta')).map((r) => r.key)
  if (!meta.includes('seeded_at')) problems.push('meta.seeded_at is missing')
  if (meta.includes('token_secret')) problems.push('meta.token_secret is present')
  const links = await db.get(`SELECT
      (SELECT count(*) FROM public.trucks t WHERE t.route_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.routes r WHERE r.id = t.route_id)) +
      (SELECT count(*) FROM public.trucks t WHERE t.driver_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.drivers d WHERE d.id = t.driver_id)) +
      (SELECT count(*) FROM public.drivers d WHERE d.truck_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.trucks t WHERE t.id = d.truck_id)) +
      (SELECT count(*) FROM public.route_stops s WHERE NOT EXISTS (SELECT 1 FROM public.routes r WHERE r.id = s.route_id)) +
      (SELECT count(*) FROM public.residents x WHERE x.route_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.routes r WHERE r.id = x.route_id)) +
      (SELECT count(*) FROM public.truck_sessions s WHERE NOT EXISTS (SELECT 1 FROM public.trucks t WHERE t.id = s.truck_id) OR s.active_run_id IS NOT NULL) +
      (SELECT count(*) FROM public.accounts a WHERE NOT ((a.role = 'admin' AND a.ref_id = 'ADMIN')
         OR (a.role = 'driver' AND EXISTS (SELECT 1 FROM public.drivers d WHERE d.id = a.ref_id))
         OR (a.role = 'resident' AND EXISTS (SELECT 1 FROM public.residents x WHERE x.id = a.ref_id)))) AS n`)
  if (Number(links.n)) problems.push(`${links.n} broken relationship(s)`)
  const counters = await db.get("SELECT value_json FROM public.settings WHERE key = 'idCounters'")
  if ((counters?.value_json ?? null) !== built.idCounters) problems.push('settings.idCounters differs from the source')
  const publicPw = await publicPasswordAccounts(db)
  if (publicPw.length) problems.push(`accounts with a public demo password: ${publicPw.join(', ')}`)
  if (passwords) {
    for (const [id, pw] of Object.entries(passwords)) {
      const row = await db.get('SELECT password_hash FROM public.accounts WHERE id = ?', [id])
      if (!row || !verifyPassword(pw, row.password_hash)) problems.push(`${id}: the new password does not verify`)
    }
  }
  return problems
}

/** All 28 CleanTrack tables empty? Returns the non-empty ones. */
async function nonEmptyTables(db, built) {
  const out = []
  for (const { table } of built.tables) {
    const n = Number((await db.get(`SELECT count(*) AS n FROM public."${table}"`)).n)
    if (n) out.push(`${table} (${n})`)
  }
  return out
}

/**
 * Imports `built` in ONE transaction: refuses a non-empty target, inserts,
 * runs checkTarget, and commits only if there is no problem. Returns
 * { inserted: { table: n } }. Throws (and rolls back) otherwise.
 */
export async function executeImport(db, built, { passwords }) {
  return db.transaction(async () => {
    const busy = await nonEmptyTables(db, built)
    if (busy.length) refuse(`The target already has CleanTrack data in: ${busy.join(', ')}. Nothing was changed.`)
    const inserted = {}
    for (const { table, columns, rows } of built.tables) {
      inserted[table] = 0
      if (!rows.length) continue
      const sql = `INSERT INTO public."${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      for (const row of rows) {
        await db.run(sql, columns.map((c) => row[c]))
        inserted[table]++
      }
    }
    const problems = await checkTarget(db, built, { passwords })
    if (problems.length) refuse(`Verification before COMMIT failed: ${problems.join('; ')}. Everything was rolled back.`)
    return { inserted }
  })
}

// ---------- Command line ----------

function parseArgs(argv) {
  const opts = { mode: 'plan' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--source') opts.source = argv[++i]
    else if (a === '--expect-host') opts.expectHost = argv[++i]
    else if (a === '--execute') opts.mode = opts.mode === 'verify' ? 'conflict' : 'execute'
    else if (a === '--verify') opts.mode = opts.mode === 'execute' ? 'conflict' : 'verify'
    else refuse(`Unknown option: ${a}`)
  }
  if (opts.mode === 'conflict') refuse('Use either --execute or --verify, not both.')
  if (!opts.source) refuse('Missing --source <snapshot.db> (the approved backup snapshot).')
  return opts
}

/** Copies the snapshot to a private temporary folder and checks its SHA-256. Returns { path, cleanup }. */
function privateCopy(source) {
  const dir = mkdtempSync(join(tmpdir(), 'cleantrack-import-'))
  chmodSync(dir, 0o700)
  const path = join(dir, 'source.db')
  try {
    copyFileSync(source, path)
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    refuse(`Cannot read the source snapshot (${err.code ?? err.name}).`)
  }
  chmodSync(path, 0o400)
  const sha = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (sha !== APPROVED_SOURCE_SHA256) {
    rmSync(dir, { recursive: true, force: true })
    refuse(`The source is not the approved snapshot (SHA-256 ${sha.slice(0, 16)}…, approved ${APPROVED_SOURCE_SHA256.slice(0, 16)}…).`)
  }
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function readPasswords() {
  const passwords = {}
  for (const [id, env] of Object.entries(RULES.accountPasswords)) {
    const pw = process.env[env]
    if (!pw) refuse(`${env} is not set (new private password for ${id}).`)
    const problem = credentialProblem(pw, `${env} value`)
    if (problem) refuse(problem)
    passwords[id] = pw
  }
  if (new Set(Object.values(passwords)).size !== Object.keys(passwords).length) refuse('The three new passwords must all be different.')
  return passwords
}

function printReport(report) {
  console.log(`Source: ${sum(report.source)} rows in ${Object.keys(report.source).length} tables. Planned import: ${sum(report.target)} rows; excluded: ${report.excluded.length}.`)
  console.log('Per table (source -> import):')
  for (const t of Object.keys(report.source)) if (report.source[t] || report.target[t]) console.log(`  ${t.padEnd(20)} ${String(report.source[t]).padStart(3)} -> ${report.target[t]}`)
  console.log(`  (${Object.keys(report.source).filter((t) => !report.source[t]).length} other tables: 0 rows)`)
  console.log(`Changed on import (${report.changed.length}):`)
  for (const c of report.changed) console.log(`  ${c}`)
  console.log(`Excluded (${report.excluded.length}): ${report.excluded.join(', ')}`)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  // Everything that can be checked without the source or a database comes first.
  let url = null
  let host = null
  let passwords = null
  if (opts.mode !== 'plan') {
    url = process.env.DATABASE_URL
    if (!url) refuse('DATABASE_URL is not set. Nothing was contacted.')
    host = connectionTarget(url).host
    if (!opts.expectHost) refuse(`--expect-host is required for --${opts.mode} (it must name the target host).`)
    if (host !== opts.expectHost) refuse('DATABASE_URL points to a different host than --expect-host. Nothing was contacted.')
    if (opts.mode === 'execute') passwords = readPasswords()
  }
  const copy = privateCopy(opts.source)
  let db
  try {
    if (opts.mode === 'plan') {
      const built = buildImport(copy.path, { counts: APPROVED_COUNTS })
      console.log('PLAN ONLY: no database was contacted. The source is the approved snapshot (SHA-256 verified).')
      printReport(built.report)
      return 0
    }
    const database = decodeURIComponent(new URL(url, 'postgres://base').pathname.replace(/^\//, '')) || '(default)'
    console.log(`Target: PostgreSQL database "${database}" on ${host}`)
    const built = buildImport(copy.path, { counts: APPROVED_COUNTS, hashFor: passwords ? (id) => hashPassword(passwords[id]) : () => null })
    printReport(built.report)
    db = await openPostgres({ connectionString: url, max: 1 }) // SSL rule + migration history check
    if (opts.mode === 'execute') {
      const { inserted } = await executeImport(db, built, { passwords })
      console.log(`IMPORTED and committed: ${sum(inserted)} rows (${Object.entries(inserted).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join(', ')}). Skipped (excluded by the plan): ${built.report.excluded.length}. Failed: 0.`)
      console.log('Every check passed before COMMIT. Next: run this command with --verify instead of --execute (read-only).')
      return 0
    }
    // verify: read-only; account hashes are new, so they are compared by verifying "no public password" only.
    const forCheck = { ...built, tables: built.tables.map((t) => (t.table === 'accounts' ? { ...t, columns: t.columns.filter((c) => c !== 'password_hash') } : t)) }
    // One connection (max: 1), read-only by default: checkTarget only reads.
    await db.exec('SET default_transaction_read_only = on')
    if ((await db.get('SHOW transaction_read_only')).transaction_read_only !== 'on') refuse('Could not make the verification connection read-only. Nothing was checked.')
    const problems = await checkTarget(db, forCheck)
    if (problems.length) {
      console.log(`VERIFY FAILED: ${problems.join('; ')}`)
      return 1
    }
    console.log(`VERIFY OK: the target matches the approved plan (${sum(built.report.target)} rows; values, relationships, meta.seeded_at present, meta.token_secret absent, no public demo password). Read-only.`)
    return 0
  } finally {
    await db?.close().catch(() => {})
    copy.cleanup()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof ImportRefused ? `Import refused: ${err.message}` : `Import failed: ${describeError(err, { stack: false })}`)
      process.exit(1)
    })
}
