// Test helper (not a test file): a temporary SQLite database shaped like the
// real one for the import tool's tests. Development seed data plus synthetic
// "test activity" (a run, collection records, GPS points, notifications), an
// active-run pointer and a fake meta.token_secret. No real data.
import { openDatabase } from '../server/db.js'
import { createApi } from '../server/app.js'

const ENV = ['DATABASE_URL', 'CLEANTRACK_SECRET', 'CLEANTRACK_DEMO_MODE', 'NODE_ENV', 'SMTP_HOST']

/** Creates the fixture at `path` (a new file). Returns the per-table row counts. */
export async function makeImportFixture(path) {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]))
  for (const k of ENV) delete process.env[k] // development seed: demo accounts, a stored token_secret
  const db = openDatabase(path)
  try {
    await (await createApi({ db, tickMs: 0 })).close()
    const truck = (await db.get('SELECT id FROM trucks ORDER BY seq, id LIMIT 1')).id
    const stop = await db.get('SELECT id, route_id FROM route_stops ORDER BY route_id, seq LIMIT 1')
    await db.run("INSERT INTO collection_runs (id, date, status, started_at, started_by, truck_id, route_id, stops_json) VALUES ('RUN-2026-01-01-01', '2026-01-01', 'in-progress', '2026-01-01T00:00:00.000Z', 'admin', ?, ?, ?)", [truck, stop.route_id, JSON.stringify([{ id: stop.id }])])
    await db.run("INSERT INTO collection_records (run_id, stop_id, status, recorded_at, recorded_by) VALUES ('RUN-2026-01-01-01', ?, 'collected', '2026-01-01T00:10:00.000Z', 'admin')", [stop.id])
    for (let i = 0; i < 3; i++) await db.run("INSERT INTO location_history (recorded_at, lat, lng, status, source, truck_id) VALUES (?, 14.5, 121.06, 'running', 'SIMULATED', ?)", [`2026-01-01T00:0${i}:00.000Z`, truck])
    await db.run("INSERT INTO notifications (id, audience, title, time) VALUES ('N-901', 'resident', 'Test alert', '2026-01-01T00:05:00.000Z') ON CONFLICT (id) DO NOTHING")
    await db.run("INSERT INTO meta (key, value) VALUES ('active_run_id', 'RUN-2026-01-01-01') ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    await db.run("INSERT INTO meta (key, value) VALUES ('token_secret', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", ['f'.repeat(64)])
    await db.run("UPDATE truck_sessions SET active_run_id = 'RUN-2026-01-01-01' WHERE truck_id = ?", [truck])
    for (const key of ['barangayName', 'officePhone']) await db.run('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify('')])
    const counts = {}
    for (const { name } of await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) counts[name] = (await db.get(`SELECT count(*) AS n FROM "${name}"`)).n
    return counts
  } finally {
    await db.close()
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}
