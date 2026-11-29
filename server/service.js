// The CleanTrack service: keeps the shared data, applies actions through the
// same reducer the screens use (src/store/dataReducer.js), saves to SQLite,
// runs side effects (accounts, emails), and creates automatic notifications.
import { dataReducer, nextId, currentRun } from '../src/store/dataReducer.js'
import { createInitialData } from '../src/store/initialData.js'
import { viewFor } from '../src/store/view.js'
import { computeSimulation, isCollectionStop, validateRoute } from '../src/services/trackingSimulation.js'
import { activeRunIdOf, collectionsOn, primaryTruckId, residentRouteId, routeOfTruck, routesOf, simulationOf, truckOfRoute, trucksOf } from '../src/store/fleet.js'
import { pickupCancelledBy } from '../src/resident/data/phHolidays.js'
import { storeActionImage, removeUnusedImages } from './uploads.js'
import { demoUsers } from '../src/data/users.js'
import { demoPasswords } from './demoAccounts.js'
import { isProduction, passwordProblem } from './security.js'
import { daysAgoISO, manilaMoment, to24h, todayISO } from '../src/utils/format.js'
import { normalizePhone } from '../src/utils/validate.js'
import { transaction } from './db.js'
import { hasData, loadState, readSavedMarks, saveState, findAccount, getAccountByRef, insertAccount, updateAccount, logLocation } from './repository.js'
import { hashPassword } from './auth.js'
import { HttpError, prepareAction, SAFE_EMAIL } from './policy.js'
import { queueEmail, processQueue, emailConfig } from './email.js'

const LOGGED_ACTIONS = new Set(['sim/start', 'sim/pause', 'sim/resume', 'sim/stop', 'sim/reset', 'run/start', 'run/end', 'collection/mark'])

const STALE_SERVER =
  'The data was changed by another CleanTrack server using the same database, so nothing was saved. Make sure only one "npm run dev" is running, restart it, then try again.'

export function createService(db) {
  const listeners = new Set()
  let state

  // ---------- Startup: seed demo data only into an EMPTY database ----------
  if (!hasData(db)) seed()
  state = loadState(db)

  function seed() {
    transaction(db, () => {
      db.prepare("INSERT INTO meta (key, value) VALUES ('seeded_at', ?) ON CONFLICT(key) DO NOTHING").run(new Date().toISOString())
      seedAccounts()
    })
    saveState(db, createInitialData())
  }

  // Accounts for a NEW, EMPTY database only (existing accounts are never touched).
  // Production: one admin account from CLEANTRACK_ADMIN_PASSWORD (and optional
  // CLEANTRACK_ADMIN_EMAIL); no demo accounts with publicly known passwords.
  // Development and tests: the demo admin, driver and resident accounts.
  function seedAccounts() {
    const a = demoUsers
    if (isProduction()) {
      const password = process.env.CLEANTRACK_ADMIN_PASSWORD
      if (!password || password.length < 12 || passwordProblem(password))
        throw new Error('New production database: set CLEANTRACK_ADMIN_PASSWORD (at least 12 characters) in the server environment for the first admin account.')
      const email = (process.env.CLEANTRACK_ADMIN_EMAIL || a.admin.email).trim().toLowerCase()
      insertAccount(db, { id: 'ACC-ADMIN', role: 'admin', refId: 'ADMIN', email, passwordHash: hashPassword(password) })
      return
    }
    insertAccount(db, { id: 'ACC-ADMIN', role: 'admin', refId: 'ADMIN', email: a.admin.email, passwordHash: hashPassword(demoPasswords.admin) })
    insertAccount(db, { id: 'ACC-DRV-01', role: 'driver', refId: a.driver.id, email: a.driver.email, phone: '+63 917 555 0142', passwordHash: hashPassword(demoPasswords.driver) })
    insertAccount(db, { id: `ACC-${a.resident.id}`, role: 'resident', refId: a.resident.id, email: a.resident.email, phone: a.resident.phone, passwordHash: hashPassword(demoPasswords.resident) })
  }

  function commit(next, effects = () => {}) {
    try {
      // Side effects (accounts) and the data are saved together: all or nothing.
      transaction(db, () => {
        // Under the write lock: refuse if another writer (e.g. a second server
        // on the same database file) saved since this server last loaded or
        // saved, and never lower an ID counter. Otherwise this save could
        // overwrite their changes or issue an ID they already issued.
        const saved = readSavedMarks(db)
        const lowered = Object.entries(saved.idCounters).some(([prefix, n]) => (Number(next.idCounters?.[prefix]) || 0) < n)
        if (saved.version !== (state.version ?? 0) || lowered) throw new HttpError(409, STALE_SERVER)
        effects()
        saveState(db, next)
      })
    } catch (err) {
      // Database safeguards for the personnel limits (migration 007).
      if (/PERSONNEL_SHIFT_FULL|drivers_one_per_shift|UNIQUE constraint failed: drivers\.truck_id/.test(err?.message ?? ''))
        throw new HttpError(409, 'That shift is already full. Refresh the page to see the current personnel.')
      if (/PERSONNEL_INVALID_SHIFT/.test(err?.message ?? '')) throw new HttpError(400, 'Shift is not valid.')
      throw err
    }
    state = { ...next, version: (next.version ?? 0) + 1 }
    for (const fn of listeners) fn(state.version)
  }

  // Demo Reset (server/demoReset.js): `restore(db)` changes tables directly
  // inside the write transaction; the data is then loaded again and every
  // open app is told to refresh. Refused if another writer saved meanwhile.
  function replaceFromDatabase(restore) {
    let result
    transaction(db, () => {
      if (readSavedMarks(db).version !== (state.version ?? 0)) throw new HttpError(409, STALE_SERVER)
      result = restore(db)
      db.prepare("INSERT INTO meta (key, value) VALUES ('data_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String((state.version ?? 0) + 1))
    })
    state = loadState(db)
    for (const fn of listeners) fn(state.version)
    return result
  }

  const residentById = (id) => state.residents.find((r) => r.id === id)

  // ---------- Side effects that must be checked BEFORE saving ----------
  function precheck(effects) {
    for (const e of effects) {
      if (e.type === 'createDriverAccount' || e.type === 'setDriverPassword') {
        const clash = e.email && findAccount(db, 'driver', e.email)
        if (clash && clash.ref_id !== e.driverId) throw new HttpError(409, 'Another driver account already uses this email.')
      }
      if (e.type === 'updateResidentAccount') {
        for (const v of [e.fields.phone, e.fields.email].filter(Boolean)) {
          const clash = findAccount(db, 'resident', v)
          if (clash && clash.ref_id !== e.residentId) throw new HttpError(409, 'Another account already uses this phone number or email.')
        }
      }
      if (e.type === 'setResidentPassword' && !getAccountByRef(db, 'resident', e.residentId))
        throw new HttpError(404, 'This resident has no sign-in account.')
      if (e.type === 'updateDriverAccount' && e.fields.email) {
        const clash = findAccount(db, 'driver', e.fields.email)
        if (clash && clash.ref_id !== e.driverId) throw new HttpError(409, 'Another driver account already uses this email.')
      }
    }
  }

  function runEffects(effects, before, after) {
    for (const e of effects) {
      switch (e.type) {
        case 'createDriverAccount': {
          const created = after.drivers.find((d) => !before.drivers.some((b) => b.id === d.id))
          if (created) insertAccount(db, { id: `ACC-${created.id}`, role: 'driver', refId: created.id, email: e.email, phone: e.phone, passwordHash: hashPassword(e.password) })
          break
        }
        case 'setDriverPassword': {
          if (getAccountByRef(db, 'driver', e.driverId)) updateAccount(db, 'driver', e.driverId, { password_hash: hashPassword(e.password), active: 1 })
          else insertAccount(db, { id: `ACC-${e.driverId}`, role: 'driver', refId: e.driverId, email: e.email, phone: e.phone, passwordHash: hashPassword(e.password) })
          break
        }
        case 'updateDriverAccount':
          updateAccount(db, 'driver', e.driverId, e.fields)
          break
        case 'disableDriverAccount':
          updateAccount(db, 'driver', e.driverId, { active: 0 })
          break
        case 'updateResidentAccount':
          updateAccount(db, 'resident', e.residentId, e.fields)
          break
        case 'setResidentPassword':
          updateAccount(db, 'resident', e.residentId, { password_hash: hashPassword(e.password) })
          break
        case 'emailReportUpdate': {
          const report = after.reports.find((r) => r.id === e.reportId)
          const resident = report && residentById(report.residentId)
          if (resident?.email && resident.prefs?.email) {
            const status = { submitted: 'Submitted', 'in-progress': 'Reviewing', resolved: 'Resolved' }[report.status]
            queueEmail(db, {
              eventKey: `report:${report.id}:${report.status}:${report.history.length}`,
              to: resident.email,
              subject: `CleanTrack: your report ${report.id} is ${status}`,
              body: `Hello ${resident.name},\n\nYour report ${report.id} is now: ${status}.\n${report.adminResponse ? `\nBarangay reply: ${report.adminResponse}\n` : ''}\nOpen the CleanTrack Resident app for details.\n\n— ${after.settings.barangayName || 'CleanTrack'}`,
              relatedType: 'report',
              relatedId: report.id,
            })
          }
          break
        }
        case 'emailBroadcast': {
          const b = after.broadcasts[0]
          for (const r of after.residents) {
            if (!r.email || !r.prefs?.email) continue
            // A route broadcast: only that route's residents; else by zone.
            if (e.routeId ? residentRouteId(after, r) !== e.routeId : b.zone !== 'All Puroks' && r.purok !== b.zone) continue
            queueEmail(db, {
              eventKey: `broadcast:${b.id}:${r.id}`,
              to: r.email,
              subject: `CleanTrack: ${b.subject}`,
              body: `${b.message}\n\n— ${after.settings.barangayName || 'CleanTrack'}`,
              relatedType: 'broadcast',
              relatedId: b.id,
            })
          }
          break
        }
      }
    }
  }

  // Where one truck's SIMULATED GPS is now (null without a usable route).
  function simulateTruck(data, truckId, nowMs = Date.now()) {
    const route = routeOfTruck(data, truckId)
    if (!route || validateRoute(route)) return null
    const results = currentRun(data, truckId)?.results ?? {}
    return { route, sim: computeSimulation({ route, control: simulationOf(data, truckId), results, nowMs, tickMs: data.settings.simulationIntervalMs }) }
  }

  function logTruck(next, truckId, event) {
    const sim = simulateTruck(next, truckId)?.sim
    if (sim?.position) logLocation(db, { lat: sim.position.lat, lng: sim.position.lng, status: sim.status, runId: activeRunIdOf(next, truckId), event, truckId })
  }

  /** Applies an action for a signed-in user. Returns the user's new data snapshot. */
  function perform(user, rawAction) {
    const prepared = prepareAction(state, user, rawAction)
    const { effects } = prepared
    precheck(effects)
    // Photos are stored in the uploads table; the record keeps "upl:<id>".
    const action = storeActionImage(db, user, prepared.action)
    const hadImage = action !== prepared.action
    const before = state
    const next = dataReducer(state, action)
    if (next !== state) {
      commit(next, () => runEffects(effects, before, next))
      if (LOGGED_ACTIONS.has(action.type)) logTruck(state, action.payload?.truckId ?? primaryTruckId(state), action.type)
      if (hadImage || /photo/i.test(JSON.stringify(rawAction.payload ?? {}))) removeUnusedImages(db, state)
      kickEmail()
    }
    return snapshotFor(user)
  }

  // ---------- Residents sign up ----------
  function register({ name, phone, email = '', street, purok, password }) {
    const cleanName = String(name ?? '').trim().replace(/\s+/g, ' ')
    if (cleanName.split(' ').length < 2 || cleanName.length > 60) throw new HttpError(400, 'Enter your first and last name.')
    const p = normalizePhone(String(phone ?? ''))
    if (!p) throw new HttpError(400, 'Enter a PH mobile number, e.g. 0917 555 0192.')
    const e = String(email ?? '').trim().toLowerCase()
    if (e && !SAFE_EMAIL.test(e)) throw new HttpError(400, 'Check the email, or leave it empty.')
    const s = String(street ?? '').trim()
    if (s.length < 3 || s.length > 100) throw new HttpError(400, 'Enter your house number and street.')
    if (!state.route || !(purok && /^Purok \d+$/.test(purok))) throw new HttpError(400, 'Choose your purok.')
    if (String(password ?? '').length < 6) throw new HttpError(400, 'Use at least 6 characters for the password.')
    if (passwordProblem(String(password))) throw new HttpError(400, passwordProblem(String(password)))
    if (findAccount(db, 'resident', p)) throw new HttpError(409, 'This number already has an account. Sign in instead.')
    if (e && findAccount(db, 'resident', e)) throw new HttpError(409, 'An account with this email already exists. Sign in instead.')

    const id = nextId('RES', state.residents, 3)
    const next = dataReducer(state, { type: 'resident/add', payload: { id, name: cleanName, email: e, phone: p, address: `${s}, ${purok}`, purok } })
    transaction(db, () => insertAccount(db, { id: `ACC-${id}`, role: 'resident', refId: id, email: e, phone: p, passwordHash: hashPassword(password) }))
    commit(next)
    return { role: 'resident', refId: id, name: cleanName }
  }

  // Driver sign-in status always comes from the accounts table.
  function withDriverAccounts(s) {
    const rows = db.prepare("SELECT ref_id, active FROM accounts WHERE role = 'driver'").all()
    const byId = Object.fromEntries(rows.map((r) => [r.ref_id, r.active ? 'active' : 'disabled']))
    return { ...s, drivers: s.drivers.map((d) => ({ ...d, account: byId[d.id] ?? 'none' })) }
  }

  function snapshotFor(user) {
    const data = viewFor(user.role === 'admin' ? withDriverAccounts(state) : state, user)
    return { data, version: state.version, email: emailConfig() }
  }

  // ---------- Automatic notifications (in-app + email) ----------
  // Remembered per truck, so each truck's messages and GPS log are separate.
  const lastNearKey = new Map()
  const lastStopKey = new Map()

  function addAuto(payload) {
    const next = dataReducer(state, { type: 'notification/add', payload })
    if (next !== state) commit(next)
    return next !== state
  }

  function emailResidents(filter, makeEmail) {
    for (const r of state.residents) {
      if (!r.email || !r.prefs?.email || !filter(r)) continue
      queueEmail(db, makeEmail(r))
    }
  }

  // Rule for "truck approaching" (explicit and simulation-based): when a
  // truck's SIMULATED position starts driving to the FIRST pickup point of a
  // purok, that purok gets one message per route run of that truck (one
  // purok, one truck). It is never claimed to be real GPS.
  function tick(nowMs = Date.now()) {
    if (!state) return
    const s = state.settings

    // Per route (each route has its own truck and schedule): a pickup reminder
    // and the Pick Up Check, only for that route's residents. "Today" is the
    // Manila date of nowMs. Official Philippine holidays and the admin's
    // suspensions cancel pickups (no reminder, no Pick Up Check).
    const today = todayISO(nowMs)
    const tomorrow = daysAgoISO(-1, nowMs)
    const HOUR = 60 * 60 * 1000
    for (const route of routesOf(state)) {
      if (!truckOfRoute(state, route.id)) continue // no truck: no collection to announce
      const routeResidents = (r) => residentRouteId(state, r) === route.id

      // Reminder: from 12 hours before the day's first collection, so a
      // collection before 5:00 AM is announced the evening before.
      for (const date of [today, tomorrow]) {
        const list = collectionsOn(state, route, date)
        if (!s.autoScheduleReminders || !list.length || pickupCancelledBy(date, state.scheduleExceptions)) continue
        const first = list[0]
        if (nowMs < manilaMoment(date, to24h(first.startTime) || '00:00') - 12 * HOUR) continue
        const when = date === today ? 'today' : 'tomorrow'
        const windows = list.map((c) => c.window).join(' and ')
        const added = addAuto({
          key: `schedule-${date}-${route.id}`,
          audience: 'resident',
          zone: 'All Puroks',
          routeId: route.id,
          kind: 'schedule',
          priority: 'medium',
          title: `Garbage pickup ${when}, ${windows}`,
          body: `${route.name}: please put your tied garbage bags out before ${first.startTime}.`,
          link: { label: 'See pickup days', to: '/resident/schedule' },
        })
        if (added)
          emailResidents(
            (r) => routeResidents(r) && r.prefs?.scheduleReminders,
            (r) => ({
              eventKey: `schedule:${date}:${route.id}:${r.id}`,
              to: r.email,
              subject: `CleanTrack: garbage pickup ${when}`,
              body: `Hello ${r.name},\n\nThere is garbage pickup ${when} on your route (${route.name}), ${windows} (Philippine time). Please put your tied garbage bags out before ${first.startTime}.\n\n— ${s.barangayName || 'CleanTrack'}`,
              relatedType: 'schedule',
              relatedId: `${date}:${route.id}`,
            }),
          )
      }

      // Today's Pick Up Check: one question per route per pickup day, an hour
      // before its first collection (Manila time). Answers are for today.
      const todays = collectionsOn(state, route, today)
      if (s.autoPickupCheck !== false && todays.length && !pickupCancelledBy(today, state.scheduleExceptions)) {
        const askAt = manilaMoment(today, to24h(todays[0].startTime) || '00:00') - HOUR
        if (nowMs >= askAt)
          addAuto({
            key: `pickup-check-${today}-${route.id}`,
            audience: 'resident',
            zone: 'All Puroks',
            routeId: route.id,
            kind: 'pickup-check',
            priority: 'medium',
            title: 'Today’s Pick Up Check!',
            body: `Are you planning to dispose of your garbage today? Pickup time: ${todays.map((c) => c.window).join(' and ')}.`,
            link: { label: 'Answer now', to: '/resident#pickup-check' },
          })
      }
    }

    // Each truck approaching a purok (simulated), and its arrivals logged.
    for (const { id: truckId } of trucksOf(state)) {
      const found = simulateTruck(state, truckId, nowMs)
      if (!found) continue
      const { route, sim } = found
      const stops = route.stops
      const targetIndex = sim.waitingAt ? stops.findIndex((x) => x.id === sim.waitingAt) : sim.status === 'running' || sim.status === 'paused' ? sim.legIndex + 1 : -1
      const target = targetIndex > 0 ? stops[targetIndex] : null
      const prev = target ? stops.slice(0, targetIndex).filter(isCollectionStop).at(-1) : null
      const purok = target && isCollectionStop(target) && prev?.purok !== target.purok ? target.purok : null
      if (s.autoProximityAlerts && purok && sim.startedAt) {
        const key = `near-${truckId}-${sim.startedAt}-${purok}`
        if (key !== lastNearKey.get(truckId)) {
          lastNearKey.set(truckId, key)
          const added = addAuto({
            key,
            audience: 'resident',
            zone: purok,
            truckId,
            routeId: route.id,
            kind: 'proximity',
            priority: 'high',
            title: 'The garbage truck is coming',
            body: `Truck ${truckId} is on its way to ${purok}. Please put your garbage bags out now. (Demo: simulated truck location.)`,
            link: { label: 'See the truck', to: '/resident/track' },
          })
          if (added)
            emailResidents(
              // Residents of this truck's route (one purok, one truck).
              (r) => residentRouteId(state, r) === route.id && r.prefs?.truckNearby,
              (r) => ({
                eventKey: `near:${truckId}:${sim.startedAt}:${purok}:${r.id}`,
                to: r.email,
                subject: 'CleanTrack: the garbage truck is coming',
                body: `Hello ${r.name},\n\nGarbage truck ${truckId} is heading to ${purok}. Please put your garbage bags out now.\n\nNote: this demo uses a SIMULATED truck location, not real GPS.\n\n— ${s.barangayName || 'CleanTrack'}`,
                relatedType: 'proximity',
                relatedId: purok,
              }),
            )
        }
      }

      // Log the simulated position when the truck reaches a stop (low frequency).
      if (sim.waitingAt) {
        const key = `${sim.startedAt}-${sim.waitingAt}`
        if (key !== lastStopKey.get(truckId)) {
          lastStopKey.set(truckId, key)
          logLocation(db, { lat: sim.position.lat, lng: sim.position.lng, status: 'waiting', runId: activeRunIdOf(state, truckId), event: `arrived:${sim.waitingAt}`, truckId })
        }
      }
    }
    kickEmail()
  }

  let sending = false
  function kickEmail() {
    if (sending || !emailConfig().configured) return
    sending = true
    processQueue(db)
      .catch(() => {})
      .finally(() => {
        sending = false
      })
  }

  return {
    get state() {
      return state
    },
    perform,
    replaceFromDatabase,
    register,
    snapshotFor,
    tick,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}
