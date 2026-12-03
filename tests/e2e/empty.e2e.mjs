// Browser test of the apps with NO operational data (no trucks, routes, drivers or residents),
// as on a database cleared for manual data entry: every Admin and Resident page must render
// (helpful empty states, no crash), the driver sign-in page must work, and manual entry must start.
//
//   npm run build && npm run test:e2e:empty
//
// Uses a TEMPORARY SQLite database (seeded, then emptied here); never your real data.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { chromium } from 'playwright'
import { openDatabase } from '../../server/db.js'
import { createApi } from '../../server/app.js'
import { demoPasswords } from '../../server/demoAccounts.js'

const REPO = join(import.meta.dirname, '../..')
delete process.env.DATABASE_URL
delete process.env.SMTP_HOST
const file = join(mkdtempSync(join(tmpdir(), 'cleantrack-empty-')), 'test.db')
// Seed a new database, then remove every operational record (the admin account stays).
await (await createApi({ db: openDatabase(file), tickMs: 0 })).close()
const raw = openDatabase(file)
for (const t of ['notification_reads', 'notifications', 'report_history', 'reports', 'collection_records', 'collection_feedback', 'collection_runs', 'driver_issues', 'location_history', 'broadcasts', 'email_log', 'route_schedules', 'route_stops', 'crew_members', 'maintenance_records', 'residents', 'truck_sessions', 'drivers', 'trucks', 'routes'])
  await raw.run(`DELETE FROM "${t}"`)
await raw.run("DELETE FROM accounts WHERE role IN ('driver', 'resident')")
await raw.close()

const db = openDatabase(file)
const api = await createApi({ db, tickMs: 0 })
const app = express()
app.use('/api', api.router)
app.use(express.static(join(REPO, 'dist')))
app.get(/^(?!\/api).*/, (req, res) => res.sendFile(join(REPO, 'dist', 'index.html')))
const server = await new Promise((r) => {
  const s = app.listen(0, '127.0.0.1', () => r(s))
})
const B = `http://127.0.0.1:${server.address().port}`
const res = []
const check = (n, ok, x = '') => res.push(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  (' + x + ')' : ''}`)
const errors = []
const browser = await chromium.launch()
const open = async (viewport) => {
  const p = await browser.newPage({ viewport })
  p.on('pageerror', (e) => errors.push(e.message))
  return p
}
const crashed = async (p) => (await p.getByText('Something went wrong.').count()) > 0
try {
  const a = await open({ width: 1366, height: 900 })
  await a.goto(`${B}/admin/login`)
  await a.fill('#admin-email', 'admin@cleantrack.gov')
  await a.fill('#admin-password', demoPasswords.admin)
  await a.getByRole('button', { name: 'Sign In', exact: true }).click()
  check('E0 Admin signs in with no operational data', await a.waitForURL(/\/admin$/, { timeout: 15000 }).then(() => true).catch(() => false))
  for (const p of ['', '/live-tracking', '/truck', '/collectors', '/routes', '/collection', '/resident-reports', '/residents', '/notifications', '/analytics', '/settings']) {
    await a.goto(`${B}/admin${p}`)
    await a.locator('.admin-page').first().waitFor({ timeout: 15000 }).catch(() => {})
    check(`E1 Admin ${p || '/ (Dashboard)'} renders`, (await a.locator('.admin-page').count()) > 0 && !(await crashed(a)))
  }
  const seen = (loc) => loc.first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false)
  await a.goto(`${B}/admin`)
  check('E2 Dashboard says how to start (no trucks yet)', await seen(a.getByText(/No trucks are registered yet/)))
  await a.goto(`${B}/admin/truck`)
  check('E3 Truck Management offers Add Truck', await seen(a.getByRole('button', { name: 'Add Truck' })))
  const r = await open({ width: 390, height: 844 })
  await r.goto(`${B}/resident/register`)
  await r.locator('input').first().waitFor({ timeout: 10000 }).catch(() => {})
  check('E4 Resident Create Account renders', (await r.locator('input').count()) > 2 && !(await crashed(r)))
  const reg = await fetch(`${B}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Empty Tester', phone: '0918 555 0122', street: 'Lot 3 Demo St', purok: 'Purok 3', password: 'demo-pass-3' }) })
  check('E5 Resident sign-up works with no routes', reg.status === 201, String(reg.status))
  await r.goto(`${B}/resident/login`)
  await r.fill('#res-email', '0918 555 0122')
  await r.fill('#res-password', 'demo-pass-3')
  await r.getByRole('button', { name: /Sign In/ }).first().click()
  await r.waitForURL(/\/resident$/, { timeout: 15000 }).catch(() => {})
  for (const p of ['', '/track', '/schedule', '/reports', '/reports/new', '/notifications', '/profile']) {
    await r.goto(`${B}/resident${p}`)
    await r.locator('.m-page').first().waitFor({ timeout: 15000 }).catch(() => {})
    check(`E6 Resident ${p || '/ (Home)'} renders`, (await r.locator('.m-page').count()) > 0 && !(await crashed(r)))
  }
  const d = await open({ width: 390, height: 844 })
  await d.goto(`${B}/driver/login`)
  await d.locator('input').first().waitFor({ timeout: 10000 }).catch(() => {})
  check('E7 Driver sign-in page renders', (await d.locator('input').count()) >= 2 && !(await crashed(d)))
  check('E8 No page errors', errors.length === 0, errors.slice(0, 3).join(' | '))
} finally {
  await browser.close()
  server.close()
  await api.close()
  await db.close()
}
const failed = res.filter((x) => x.startsWith('FAIL')).length
console.log(res.join('\n'))
console.log(`\n${res.length - failed} passed, ${failed} failed (${res.length} checks)`)
process.exit(failed ? 1 : 0)
