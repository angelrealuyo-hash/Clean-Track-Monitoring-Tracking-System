// Converts between the database tables and the app's data object (the same
// shape the screens and src/store/dataReducer.js use). Works with both
// database adapters (SQLite and PostgreSQL; see server/db.js).
//
// Saving: the data is small (one barangay, a few trucks), so a table that
// changed is rewritten as a whole (delete + one multi-row insert) inside one
// transaction, which keeps every save all-or-nothing. Only CHANGED tables are
// rewritten: saveState returns a fingerprint of every table's rows, and the
// next save skips tables whose fingerprint is the same. Without fingerprints
// (the first save after loading, or after the tables were changed another
// way) every table is rewritten, so no change can be missed.
import { createHash } from 'node:crypto'
import { normalizeSchedule } from '../src/data/schedule.js'
import { IDLE_CONTROL } from '../src/services/trackingSimulation.js'
import { primaryTruckId, sessionOf, withLegacy } from '../src/store/fleet.js'

const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v))
const parse = (v, fallback = null) => (v ? JSON.parse(v) : fallback)
const bool = (v) => Boolean(v)

// Fewer bound values per statement than SQLite's (32,766) and PostgreSQL's (65,535) limits.
const MAX_PARAMS = 30_000

export async function hasData(db) {
  return Boolean(await db.get("SELECT value FROM meta WHERE key = 'seeded_at'"))
}

// Settings-table key for the ID counters ({ RT, STP, SCH }: highest number issued).
export const ID_COUNTERS_KEY = 'idCounters'

/** What is saved right now: the data version and the ID counters (read inside the save transaction). */
export async function readSavedMarks(db) {
  const version = Number((await db.get("SELECT value FROM meta WHERE key = 'data_version'"))?.value ?? 0)
  const row = await db.get('SELECT value_json FROM settings WHERE key = ?', [ID_COUNTERS_KEY])
  return { version, idCounters: row ? JSON.parse(row.value_json) : {} }
}

const groupBy = (rows, key) => {
  const out = new Map()
  for (const r of rows) {
    const k = r[key]
    if (!out.has(k)) out.set(k, [])
    out.get(k).push(r)
  }
  return out
}

export async function loadState(db) {
  // Text sorts byte by byte on both databases (SQLite BINARY = PostgreSQL "C").
  const C = db.collateC
  const meta = Object.fromEntries((await db.all('SELECT key, value FROM meta')).map((r) => [r.key, r.value]))
  // The 'idCounters' row (highest route/stop/schedule number ever issued) is
  // kept apart from the settings the office edits.
  const { [ID_COUNTERS_KEY]: idCounters = {}, ...settings } = Object.fromEntries(
    (await db.all('SELECT key, value_json FROM settings')).map((r) => [r.key, JSON.parse(r.value_json)]),
  )

  // Every registered truck, each with its own route (route_id) and driver on duty.
  const maintenanceOf = groupBy(await db.all(`SELECT * FROM maintenance_records ORDER BY truck_id${C}, seq`), 'truck_id')
  const trucks = (await db.all(`SELECT * FROM trucks ORDER BY seq, id${C}`)).map((t) => ({
    id: t.id,
    plateNumber: t.plate_number,
    type: t.type,
    model: t.model ?? '',
    capacityTons: t.capacity_tons,
    fuel: t.fuel,
    odometerKm: t.odometer_km,
    driverId: t.driver_id,
    routeId: t.route_id,
    status: t.status,
    maintenance: (maintenanceOf.get(t.id) ?? []).map((m) => ({
      date: m.date,
      type: m.type,
      ...(m.odometer_km !== null ? { odometerKm: m.odometer_km } : {}),
      notes: m.notes ?? '',
    })),
    nextServiceDate: t.next_service_date,
  }))

  const accounts = await db.all("SELECT ref_id, active FROM accounts WHERE role = 'driver'")
  const accountOf = Object.fromEntries(accounts.map((a) => [a.ref_id, a.active]))
  const drivers = (await db.all(`SELECT * FROM drivers ORDER BY id${C}`)).map((d) => ({
    id: d.id,
    name: d.name,
    initials: d.initials,
    phone: d.phone,
    ...(d.email ? { email: d.email } : {}),
    license: d.license,
    truckId: d.truck_id ?? null,
    shift: d.shift || null, // 'morning' | 'afternoon' | null
    active: d.active !== 0,
    status: d.status,
    photo: d.photo ?? null,
    // 'active' | 'disabled' | 'none' (no sign-in account yet)
    account: d.id in accountOf ? (accountOf[d.id] ? 'active' : 'disabled') : 'none',
  }))

  // Every collection route with its stops and its collection schedules
  // (migration 010), in the order they were added (seq, migration 011).
  const stopsOf = groupBy(await db.all(`SELECT * FROM route_stops ORDER BY route_id${C}, seq`), 'route_id')
  const schedulesOf = groupBy(await db.all(`SELECT * FROM route_schedules ORDER BY route_id${C}, seq`), 'route_id')
  const routes = (await db.all(`SELECT * FROM routes ORDER BY seq, id${C}`)).map((r) => ({
    id: r.id,
    name: r.name,
    shortName: r.short_name,
    coordinatesVerified: bool(r.coordinates_verified),
    startTime: r.start_time,
    stops: (stopsOf.get(r.id) ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      purok: s.purok,
      coords: [s.lat, s.lng],
      households: s.households,
    })),
    schedules: (schedulesOf.get(r.id) ?? []).map((x) => ({
      id: x.id,
      label: x.label ?? '',
      days: parse(x.days_json, []),
      startTime: x.start_time,
      endTime: x.end_time ?? null,
      active: x.active !== 0,
      createdAt: x.created_at,
    })),
  }))

  // One session per truck: its demo GPS controls and its route run in progress
  // (migration 009). A truck without a row is idle.
  const sessionRows = Object.fromEntries((await db.all('SELECT * FROM truck_sessions')).map((x) => [x.truck_id, x]))
  const sessions = Object.fromEntries(
    trucks.map((t) => {
      const x = sessionRows[t.id]
      return [
        t.id,
        x
          ? { simulation: { status: x.sim_status, startedAt: x.started_at, pausedAt: x.paused_at, stoppedAt: x.stopped_at, pausedMs: x.paused_ms }, activeRunId: x.active_run_id || null }
          : { simulation: { ...IDLE_CONTROL }, activeRunId: null },
      ]
    }),
  )

  // The official days (Mon/Wed/Fri) always apply, whatever older rows say.
  const weeklySchedule = normalizeSchedule((await db.all('SELECT * FROM schedules ORDER BY seq')).map((d) => ({ day: d.day, wasteType: d.waste_type, window: d.time_window })))

  // Residents without a sign-up time come first (as they always have).
  const residents = (await db.all(`SELECT * FROM residents ORDER BY created_at${C} NULLS FIRST, id${C}`)).map((x) => ({
    id: x.id,
    email: x.email ?? '',
    name: x.name,
    initials: x.initials,
    phone: x.phone,
    address: x.address,
    purok: x.purok,
    householdId: x.household_id,
    routeId: x.route_id ?? null, // the route the resident chose (null = not yet)
    prefs: parse(x.prefs_json, {}),
    createdAt: x.created_at,
    photo: x.photo ?? null,
  }))

  const historyOf = groupBy(await db.all(`SELECT * FROM report_history ORDER BY report_id${C}, seq`), 'report_id')
  const reports = (await db.all(`SELECT * FROM reports ORDER BY submitted_at${C} DESC, id${C} DESC`)).map((x) => ({
    id: x.id,
    residentId: x.resident_id,
    residentName: x.resident_name,
    residentPhone: x.resident_phone,
    category: x.category,
    location: x.location,
    description: x.description ?? '',
    photo: x.photo,
    smsUpdates: bool(x.sms_updates),
    status: x.status,
    submittedAt: x.submitted_at,
    adminResponse: x.admin_response,
    routeId: x.route_id ?? null,
    truckId: x.truck_id ?? null,
    runId: x.run_id ?? null,
    history: (historyOf.get(x.id) ?? []).map((h) => ({ at: h.at, text: h.text })),
  }))

  const readsOf = groupBy(await db.all(`SELECT notification_id, user_key FROM notification_reads ORDER BY notification_id${C}, user_key${C}`), 'notification_id')
  const notifications = (await db.all(`SELECT * FROM notifications ORDER BY time${C} DESC, id${C} DESC`)).map((n) => ({
    id: n.id,
    audience: n.audience,
    priority: n.priority,
    title: n.title,
    body: n.body,
    time: n.time,
    ...(n.zone ? { zone: n.zone } : {}),
    ...(n.kind ? { kind: n.kind } : {}),
    ...(n.key ? { key: n.key } : {}),
    ...(n.resident_id ? { residentId: n.resident_id } : {}),
    ...(n.truck_id ? { truckId: n.truck_id } : {}),
    ...(n.route_id ? { routeId: n.route_id } : {}),
    ...(n.link_json ? { link: JSON.parse(n.link_json) } : {}),
    ...(n.photo ? { photo: n.photo } : {}),
    readBy: (readsOf.get(n.id) ?? []).map((x) => x.user_key),
  }))

  const broadcasts = (await db.all(`SELECT * FROM broadcasts ORDER BY sent_at${C} DESC, id${C} DESC`)).map((b) => ({
    id: b.id,
    zone: b.zone,
    subject: b.subject,
    message: b.message ?? '',
    channels: parse(b.channels_json, ['App']),
    sentAt: b.sent_at,
  }))

  const recordsOf = groupBy(await db.all(`SELECT * FROM collection_records ORDER BY run_id${C}, stop_id${C}`), 'run_id')
  const runs = (await db.all(`SELECT * FROM collection_runs ORDER BY started_at${C} DESC, id${C} DESC`)).map((x) => ({
    id: x.id,
    date: x.date,
    status: x.status,
    startedAt: x.started_at,
    endedAt: x.ended_at,
    startedBy: x.started_by,
    truckId: x.truck_id,
    driverId: x.driver_id,
    driverName: x.driver_name,
    routeId: x.route_id,
    routeName: x.route_name,
    stops: parse(x.stops_json, []),
    special: Boolean(x.special),
    scheduleId: x.schedule_id ?? null,
    results: Object.fromEntries(
      (recordsOf.get(x.id) ?? []).map((c) => [
        c.stop_id,
        { status: c.status, note: c.note ?? '', at: c.recorded_at, by: c.recorded_by, byName: c.recorded_by_name ?? '', bags: c.bags, simAt: c.sim_at },
      ]),
    ),
  }))

  const nullableBool = (v) => (v === null || v === undefined ? null : Boolean(v))
  const collectionFeedback = (await db.all(`SELECT * FROM collection_feedback ORDER BY date${C} DESC, updated_at${C} DESC, id${C} DESC`)).map((f) => ({
    id: f.id,
    residentId: f.resident_id,
    residentName: f.resident_name ?? '',
    purok: f.purok ?? '',
    date: f.date,
    runId: f.run_id,
    willDispose: Boolean(f.will_dispose),
    truckPassed: nullableBool(f.truck_passed),
    disposed: nullableBool(f.disposed),
    reason: f.reason,
    reasonText: f.reason_text ?? '',
    reportId: f.report_id,
    routeId: f.route_id ?? null,
    submittedAt: f.submitted_at,
    updatedAt: f.updated_at,
  }))

  const driverIssues = (await db.all(`SELECT * FROM driver_issues ORDER BY reported_at${C} DESC, id${C} DESC`)).map((x) => ({
    id: x.id,
    reportedAt: x.reported_at,
    driverId: x.driver_id,
    driverName: x.driver_name ?? '',
    runId: x.run_id,
    truckId: x.truck_id ?? null,
    stopId: x.stop_id,
    stopName: x.stop_name,
    issueType: x.issue_type,
    issueLabel: x.issue_label,
    description: x.description,
    photo: x.photo,
    notifiedOffice: Boolean(x.notified_office),
    markedMissed: Boolean(x.marked_missed),
  }))

  const crew = (await db.all(`SELECT * FROM crew_members ORDER BY created_at${C}, id${C}`)).map((c) => ({
    id: c.id,
    name: c.name,
    role: c.role,
    phone: c.phone ?? '',
    truckId: c.truck_id,
    shift: c.shift ?? null,
    status: c.status,
    photo: c.photo ?? null,
    createdAt: c.created_at,
  }))

  const scheduleExceptions = (await db.all(`SELECT * FROM schedule_exceptions ORDER BY date${C}`)).map((x) => ({ date: x.date, kind: x.kind, reason: x.reason, createdAt: x.created_at }))

  return withLegacy({
    version: Number(meta.data_version ?? 0),
    trucks,
    routes,
    drivers,
    weeklySchedule,
    scheduleExceptions,
    residents,
    reports,
    notifications,
    broadcasts,
    runs,
    collectionFeedback,
    driverIssues,
    crew,
    sessions,
    adminPhoto: meta.admin_photo || null,
    settings,
    idCounters,
    savedAt: meta.saved_at ?? null,
  })
}

/**
 * The rows every saved table should hold for `state`, in save order:
 * [{ table, columns, rows }]. (meta is written separately, every save.)
 */
export function tableRows(state) {
  // The first truck with a route is mirrored into the pre-009 single-truck
  // places (meta.active_run_id, simulation_state), so older code still finds
  // consistent data after a rollback.
  const legacyTruckId = primaryTruckId(state)
  const legacy = legacyTruckId ? sessionOf(state, legacyTruckId) : { simulation: IDLE_CONTROL, activeRunId: null }
  const bit = (v) => (v === null || v === undefined ? null : v ? 1 : 0)
  const out = []
  const table = (name, columns, rows) => out.push({ table: name, columns, rows })

  const settingsRows = Object.entries(state.settings)
    .filter(([k]) => k !== ID_COUNTERS_KEY)
    .map(([k, v]) => [k, JSON.stringify(v)])
  if (state.idCounters && Object.keys(state.idCounters).length) settingsRows.push([ID_COUNTERS_KEY, JSON.stringify(state.idCounters)])
  table('settings', ['key', 'value_json'], settingsRows)

  table(
    'trucks',
    ['id', 'plate_number', 'type', 'model', 'capacity_tons', 'fuel', 'odometer_km', 'driver_id', 'route_id', 'status', 'next_service_date', 'seq'],
    state.trucks.map((t, i) => [t.id, t.plateNumber, t.type, t.model ?? '', t.capacityTons ?? null, t.fuel ?? null, t.odometerKm ?? null, t.driverId ?? null, t.routeId ?? null, t.status, t.nextServiceDate ?? null, i]),
  )
  table(
    'maintenance_records',
    ['truck_id', 'seq', 'date', 'type', 'odometer_km', 'notes'],
    state.trucks.flatMap((t) => (t.maintenance ?? []).map((m, i) => [t.id, i, m.date, m.type, m.odometerKm ?? null, m.notes ?? ''])),
  )
  table(
    'truck_sessions',
    ['truck_id', 'sim_status', 'started_at', 'paused_at', 'stopped_at', 'paused_ms', 'active_run_id'],
    state.trucks.map((t) => {
      const { simulation: c = IDLE_CONTROL, activeRunId } = sessionOf(state, t.id)
      return [t.id, c.status ?? 'idle', c.startedAt ?? null, c.pausedAt ?? null, c.stoppedAt ?? null, Math.round(c.pausedMs || 0), activeRunId ?? null]
    }),
  )
  table(
    'drivers',
    ['id', 'name', 'initials', 'phone', 'email', 'license', 'shift', 'status', 'photo', 'truck_id', 'active'],
    state.drivers.map((d) => [d.id, d.name, d.initials ?? '', d.phone ?? '', d.email ?? null, d.license ?? '', d.shift ?? null, d.status, d.photo ?? null, d.truckId ?? null, d.active === false ? 0 : 1]),
  )
  table(
    'routes',
    ['id', 'name', 'short_name', 'start_time', 'coordinates_verified', 'seq'],
    state.routes.map((r, i) => [r.id, r.name, r.shortName ?? '', r.startTime ?? '', r.coordinatesVerified ? 1 : 0, i]),
  )
  table(
    'route_stops',
    ['id', 'route_id', 'seq', 'name', 'purok', 'households', 'lat', 'lng'],
    state.routes.flatMap((r) => r.stops.map((s, i) => [s.id, r.id, i, s.name, s.purok, s.households, s.coords[0], s.coords[1]])),
  )
  table(
    'route_schedules',
    ['id', 'route_id', 'seq', 'label', 'days_json', 'start_time', 'end_time', 'active', 'created_at'],
    state.routes.flatMap((r) =>
      (r.schedules ?? []).map((x, i) => [x.id, r.id, i, x.label ?? '', json(x.days ?? []), x.startTime ?? null, x.endTime ?? null, x.active === false ? 0 : 1, x.createdAt ?? new Date().toISOString()]),
    ),
  )
  table(
    'schedules',
    ['day', 'seq', 'waste_type', 'time_window'],
    state.weeklySchedule.map((d, i) => [d.day, i, d.wasteType, d.window]),
  )
  table(
    'schedule_exceptions',
    ['date', 'kind', 'reason', 'created_at'],
    (state.scheduleExceptions ?? []).map((x) => [x.date, x.kind, x.reason, x.createdAt]),
  )
  table(
    'residents',
    ['id', 'name', 'initials', 'email', 'phone', 'address', 'purok', 'household_id', 'prefs_json', 'created_at', 'photo', 'route_id'],
    state.residents.map((x) => [x.id, x.name, x.initials ?? '', x.email || null, x.phone ?? '', x.address ?? '', x.purok ?? '', x.householdId ?? '', json(x.prefs ?? {}), x.createdAt ?? null, x.photo ?? null, x.routeId ?? null]),
  )
  table(
    'reports',
    ['id', 'resident_id', 'resident_name', 'resident_phone', 'category', 'location', 'description', 'photo', 'sms_updates', 'status', 'submitted_at', 'admin_response', 'route_id', 'truck_id', 'run_id'],
    state.reports.map((x) => [x.id, x.residentId, x.residentName ?? '', x.residentPhone ?? null, x.category, x.location, x.description ?? '', x.photo ?? null, x.smsUpdates ? 1 : 0, x.status, x.submittedAt, x.adminResponse ?? null, x.routeId ?? null, x.truckId ?? null, x.runId ?? null]),
  )
  table(
    'report_history',
    ['report_id', 'seq', 'at', 'text'],
    state.reports.flatMap((x) => (x.history ?? []).map((h, i) => [x.id, i, h.at, h.text])),
  )
  table(
    'notifications',
    ['id', 'audience', 'priority', 'title', 'body', 'time', 'zone', 'kind', 'key', 'resident_id', 'link_json', 'photo', 'truck_id', 'route_id'],
    state.notifications.map((n) => [n.id, n.audience, n.priority ?? 'low', n.title, n.body ?? '', n.time, n.zone ?? null, n.kind ?? null, n.key ?? null, n.residentId ?? null, json(n.link), n.photo ?? null, n.truckId ?? null, n.routeId ?? null]),
  )
  table(
    'notification_reads',
    ['notification_id', 'user_key'],
    state.notifications.flatMap((n) => [...new Set(n.readBy ?? [])].map((k) => [n.id, k])),
  )
  table(
    'broadcasts',
    ['id', 'zone', 'subject', 'message', 'channels_json', 'sent_at'],
    state.broadcasts.map((b) => [b.id, b.zone, b.subject, b.message ?? '', json(b.channels ?? ['App']), b.sentAt]),
  )
  table(
    'collection_runs',
    ['id', 'date', 'status', 'started_at', 'ended_at', 'started_by', 'truck_id', 'driver_id', 'driver_name', 'route_id', 'route_name', 'stops_json', 'special', 'schedule_id'],
    state.runs.map((x) => [x.id, x.date, x.status, x.startedAt, x.endedAt ?? null, x.startedBy, x.truckId ?? null, x.driverId ?? null, x.driverName ?? '', x.routeId ?? null, x.routeName ?? '', json(x.stops), x.special ? 1 : 0, x.scheduleId ?? null]),
  )
  table(
    'collection_records',
    ['run_id', 'stop_id', 'status', 'note', 'recorded_at', 'recorded_by', 'recorded_by_name', 'bags', 'sim_at'],
    state.runs.flatMap((x) =>
      Object.entries(x.results).map(([stopId, c]) => [x.id, stopId, c.status, c.note ?? '', c.at, c.by, c.byName ?? '', Number.isFinite(c.bags) ? c.bags : null, Number.isFinite(c.simAt) ? Math.round(c.simAt) : null]),
    ),
  )
  table(
    'collection_feedback',
    ['id', 'resident_id', 'resident_name', 'purok', 'date', 'run_id', 'will_dispose', 'truck_passed', 'disposed', 'reason', 'reason_text', 'report_id', 'submitted_at', 'updated_at', 'route_id'],
    (state.collectionFeedback ?? []).map((f) => [f.id, f.residentId, f.residentName ?? '', f.purok ?? '', f.date, f.runId ?? null, f.willDispose ? 1 : 0, bit(f.truckPassed), bit(f.disposed), f.reason ?? null, f.reasonText ?? '', f.reportId ?? null, f.submittedAt, f.updatedAt, f.routeId ?? null]),
  )
  table(
    'driver_issues',
    ['id', 'reported_at', 'driver_id', 'driver_name', 'run_id', 'stop_id', 'stop_name', 'issue_type', 'issue_label', 'description', 'photo', 'notified_office', 'marked_missed', 'truck_id'],
    (state.driverIssues ?? []).map((x) => [x.id, x.reportedAt, x.driverId ?? null, x.driverName ?? '', x.runId ?? null, x.stopId ?? null, x.stopName ?? null, x.issueType, x.issueLabel, x.description, x.photo ?? null, x.notifiedOffice ? 1 : 0, x.markedMissed ? 1 : 0, x.truckId ?? null]),
  )
  table(
    'crew_members',
    ['id', 'name', 'role', 'phone', 'truck_id', 'status', 'created_at', 'photo', 'shift'],
    (state.crew ?? []).map((c) => [c.id, c.name, c.role, c.phone || null, c.truckId ?? null, c.status, c.createdAt, c.photo ?? null, c.shift ?? null]),
  )
  const sim = legacy.simulation ?? IDLE_CONTROL
  table(
    'simulation_state',
    ['id', 'status', 'started_at', 'paused_at', 'stopped_at', 'paused_ms'],
    [[1, sim.status, sim.startedAt ?? null, sim.pausedAt ?? null, sim.stoppedAt ?? null, Math.round(sim.pausedMs || 0)]],
  )
  return { tables: out, legacyActiveRunId: legacy.activeRunId ?? '' }
}

/** Fingerprint of one table's rows (same rows -> same fingerprint). */
const fingerprint = (rows) => createHash('sha256').update(JSON.stringify(rows)).digest('base64url')

/** Inserts rows with as few statements as possible (one per table normally). */
export async function insertRows(db, table, columns, rows) {
  if (!rows.length) return 0
  const per = Math.max(1, Math.floor(MAX_PARAMS / columns.length))
  const one = `(${columns.map(() => '?').join(', ')})`
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per)
    await db.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${chunk.map(() => one).join(', ')}`, chunk.flat())
  }
  return rows.length
}

/**
 * Saves the whole data object in one transaction (nested in the caller's, if
 * any). `previous`: the fingerprints this function returned for the last
 * save that is known to be in the database; tables with the same fingerprint
 * are skipped. Returns { fingerprints, written } (written: tables rewritten).
 * The caller keeps the fingerprints only after its transaction committed.
 */
export async function saveState(db, state, previous = null) {
  const { tables, legacyActiveRunId } = tableRows(state)
  const fingerprints = Object.fromEntries(tables.map((t) => [t.table, fingerprint(t.rows)]))
  const written = []
  await db.transaction(async () => {
    await db.run(
      'INSERT INTO meta (key, value) VALUES (?, ?), (?, ?), (?, ?), (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      ['data_version', String((state.version ?? 0) + 1), 'active_run_id', legacyActiveRunId, 'saved_at', new Date().toISOString(), 'admin_photo', state.adminPhoto ?? ''],
    )
    for (const { table, columns, rows } of tables) {
      if (previous && previous[table] === fingerprints[table]) continue
      await db.run(`DELETE FROM ${table}`)
      await insertRows(db, table, columns, rows)
      written.push(table)
    }
  })
  return { fingerprints, written }
}

// ---------- Accounts ----------
// Emails are compared without regard to upper/lower case on both databases
// (SQLite's column is NOCASE; PostgreSQL's unique index is on lower(email)).
export async function findAccount(db, role, identifier) {
  return db.get('SELECT * FROM accounts WHERE role = ? AND (lower(email) = lower(?) OR phone = ?) LIMIT 1', [role, identifier, identifier])
}

export async function getAccountByRef(db, role, refId) {
  return db.get('SELECT * FROM accounts WHERE role = ? AND ref_id = ? LIMIT 1', [role, refId])
}

export async function insertAccount(db, { id, role, refId, email, phone, passwordHash, active = true }) {
  await db.run('INSERT INTO accounts (id, role, ref_id, email, phone, password_hash, active, created_at) VALUES (?,?,?,?,?,?,?,?)', [
    id,
    role,
    refId,
    email || null,
    phone || null,
    passwordHash,
    active ? 1 : 0,
    new Date().toISOString(),
  ])
}

// Only these columns can be changed (the names go into the SQL text).
const ACCOUNT_COLUMNS = new Set(['email', 'phone', 'password_hash', 'active'])

export async function updateAccount(db, role, refId, fields) {
  const sets = []
  const values = []
  for (const [col, v] of Object.entries(fields)) {
    if (!ACCOUNT_COLUMNS.has(col)) throw new Error(`updateAccount: unknown column ${col}`)
    sets.push(`${col} = ?`)
    values.push(v)
  }
  if (!sets.length) return
  await db.run(`UPDATE accounts SET ${sets.join(', ')} WHERE role = ? AND ref_id = ?`, [...values, role, refId])
}

// ---------- Location history (simulated) ----------
export async function logLocation(db, { lat, lng, status, runId, event, truckId }) {
  await db.run('INSERT INTO location_history (recorded_at, lat, lng, status, source, run_id, event, truck_id) VALUES (?,?,?,?,?,?,?,?)', [
    new Date().toISOString(),
    lat,
    lng,
    status ?? null,
    'SIMULATED',
    runId ?? null,
    event ?? null,
    truckId ?? null,
  ])
}

// Newest first; optionally for one truck.
export async function recentLocations(db, limit = 20, truckId = null) {
  if (truckId) return db.all('SELECT * FROM location_history WHERE truck_id = ? ORDER BY id DESC LIMIT ?', [truckId, limit])
  return db.all('SELECT * FROM location_history ORDER BY id DESC LIMIT ?', [limit])
}
