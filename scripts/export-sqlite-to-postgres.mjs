// Copies every CleanTrack record from the SQLite database into a SQL file for
// Supabase PostgreSQL (schema: supabase/migrations/*_cleantrack_schema.sql).
//
// NOT for the Supabase project: it copies EVERY table, including
// meta.token_secret and the public-demo-password hashes. The approved import
// is scripts/import-sqlite-to-supabase.mjs (see docs/SUPABASE.md).
//
//   node scripts/export-sqlite-to-postgres.mjs <sqlite file> <output .sql>
//
// Safety:
// - The SQLite file is opened READ-ONLY; nothing in it changes.
// - The output runs in ONE transaction and first refuses to continue if the
//   target already holds CleanTrack data (no duplicates, nothing overwritten).
// - It ends by checking every table's row count against the source and rolls
//   everything back if any count differs.
// - It contains your records (accounts include password hashes): keep the
//   file private and delete it after loading. It contains no database keys:
//   you load it yourself (Supabase SQL editor or psql with your connection).
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'

// Columns whose values are 64-bit integers or bytes in PostgreSQL.
const BYTEA = { uploads: ['data'] }
const IDENTITY = ['email_log', 'location_history', 'maintenance_records', 'report_history']

/** A SQL literal for one SQLite value. */
export function sqlLiteral(value, { bytea = false } = {}) {
  if (value === null || value === undefined) return 'NULL'
  if (bytea) return `'\\x${Buffer.from(value).toString('hex')}'::bytea`
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`Cannot export number ${value}`)
    return String(value)
  }
  if (value instanceof Uint8Array) return `'\\x${Buffer.from(value).toString('hex')}'::bytea`
  // Standard SQL string: single quotes doubled. No backslash escapes are used
  // (standard_conforming_strings is on in PostgreSQL / Supabase).
  return `'${String(value).replace(/'/g, "''")}'`
}

/** The SQL text for a whole SQLite database. */
export function exportSql(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name)
  const counts = {}
  const out = []
  out.push('-- CleanTrack data export (generated). Keep this file private; delete it after loading.')
  out.push(`-- Source: ${sqlitePath.split('/').pop()} · ${new Date().toISOString()} · ${tables.length} tables`)
  out.push('begin;')
  out.push("do $$ begin if exists (select 1 from public.trucks) or exists (select 1 from public.accounts) then raise exception 'The target database already has CleanTrack data. Nothing was changed.'; end if; end $$;")
  for (const table of tables) {
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name)
    const rows = db.prepare(`SELECT * FROM "${table}"`).all()
    counts[table] = rows.length
    if (!rows.length) continue
    const list = cols.map((c) => `"${c}"`).join(', ')
    const overriding = IDENTITY.includes(table) ? ' overriding system value' : ''
    out.push(`-- ${table}: ${rows.length} row(s)`)
    for (const row of rows) {
      const values = cols.map((c) => sqlLiteral(row[c], { bytea: (BYTEA[table] ?? []).includes(c) })).join(', ')
      out.push(`insert into public."${table}" (${list})${overriding} values (${values});`)
    }
  }
  // Auto-numbered ids continue after the copied ones.
  for (const table of IDENTITY)
    out.push(`select setval(pg_get_serial_sequence('public.${table}', 'id'), greatest((select coalesce(max(id), 0) from public.${table}), 1), (select count(*) > 0 from public.${table}));`)
  // Every table must have exactly the source's row count, else nothing is kept.
  const checks = Object.entries(counts)
    .map(([t, n]) => `if (select count(*) from public."${t}") <> ${n} then raise exception 'Row count mismatch in ${t}: expected ${n}'; end if;`)
    .join('\n  ')
  out.push(`do $$ begin\n  ${checks}\nend $$;`)
  out.push('commit;')
  db.close()
  return { sql: out.join('\n') + '\n', counts }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [source, target] = process.argv.slice(2)
  if (!source || !target) {
    console.error('Usage: node scripts/export-sqlite-to-postgres.mjs <sqlite file> <output .sql>')
    process.exit(1)
  }
  const { sql, counts } = exportSql(source)
  writeFileSync(target, sql, { mode: 0o600 })
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  console.log(`Wrote ${target}: ${total} rows from ${Object.keys(counts).length} tables (file readable by you only).`)
}
