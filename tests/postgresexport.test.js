// Phase G: the SQLite -> Supabase PostgreSQL export (no database needed; the
// full load was rehearsed in a local PostgreSQL container: see docs/SUPABASE.md).
// Run with: npm test   (temporary database file)
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'
import { exportSql, sqlLiteral } from '../scripts/export-sqlite-to-postgres.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cleantrack-pgexport-'))
after(() => rmSync(dir, { recursive: true, force: true }))

test('values become safe SQL literals', () => {
  assert.equal(sqlLiteral(null), 'NULL')
  assert.equal(sqlLiteral(42), '42')
  assert.equal(sqlLiteral(14.6012), '14.6012')
  assert.equal(sqlLiteral("O'Brien's truck"), "'O''Brien''s truck'")
  assert.equal(sqlLiteral('Purok 1 — Sto. Niño\nline 2'), "'Purok 1 — Sto. Niño\nline 2'")
  assert.equal(sqlLiteral('back\\slash'), "'back\\slash'", 'backslashes are plain text in standard SQL strings')
  assert.equal(sqlLiteral(new Uint8Array([0, 255, 16])), "'\\x00ff10'::bytea")
  assert.throws(() => sqlLiteral(Number.NaN))
})

test('the export holds every table, refuses a non-empty target, and checks row counts', async () => {
  const path = join(dir, 'source.db')
  const api = await createApi({ db: openDatabase(path), tickMs: 0 }) // seeds the demo data
  await api.close()
  const { sql, counts } = exportSql(path)
  assert.equal(Object.keys(counts).length, 28, 'all tables, including route_schedules (migration 010)')
  assert.ok(counts.trucks >= 1 && counts.accounts >= 3 && counts.routes >= 1)
  assert.match(sql, /^-- CleanTrack data export/)
  assert.match(sql, /\nbegin;\n/)
  assert.match(sql, /already has CleanTrack data\. Nothing was changed\./)
  assert.match(sql, /if \(select count\(\*\) from public\."trucks"\) <> \d+ then raise exception/)
  assert.match(sql, /\ncommit;\n$/)
  assert.equal((sql.match(/^insert into public\."trucks"/gm) ?? []).length, counts.trucks)
  // The schema file covers the same 28 tables.
  const schemaFile = readdirSync(join(import.meta.dirname, '../supabase/migrations')).find((f) => f.endsWith('_cleantrack_schema.sql'))
  const schema = readFileSync(join(import.meta.dirname, '../supabase/migrations', schemaFile), 'utf8')
  for (const table of Object.keys(counts)) assert.match(schema, new RegExp(`create table ${table} \\(`), `schema has ${table}`)
  assert.match(schema, /enable row level security/)
})
