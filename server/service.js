// The CleanTrack service: keeps the shared data, applies actions through the
// same reducer the screens use (src/store/dataReducer.js), saves to the
// database (SQLite or PostgreSQL, through the adapter in server/db.js), runs
// side effects (accounts, emails), and creates automatic notifications.
//
// One job at a time: user actions, resident sign-ups, the background job
// (tick) and Demo Reset all go through one queue, so a job always starts from
// the data the previous one saved. (With synchronous SQLite this was
// automatic; with asynchronous database calls two requests could otherwise
// both start from the same version and the second would be refused.) The
// stale-server check (409) still protects against a SECOND server.
import { dataReducer, currentRun, issueIds, usedResidentIds } from '../src/store/dataReducer.js'
import { createInitialData } from '../src/store/initialData.js'
import { viewFor } from '../src/store/view.js'
import { computeSimulation, validateRoute } from '../src/services/trackingSimulation.js'
import { checkProximity, officeAlertKey, proximityRecipients, residentAlertKey } from '../src/services/proximity.js'
import { activeRunIdOf, collectionsOn, primaryTruckId, residentRouteId, routeOfTruck, routesOf, simulationOf, truckOfRoute, trucksOf } from '../src/store/fleet.js'
import { pickupCancelledBy } from '../src/resident/data/phHolidays.js'
import { storeActionImage, removeUnusedImages } from './uploads.js'
import { demoUsers } from '../src/data/users.js'
import { barangay } from '../src/data/barangay.js'
import { demoPasswords } from './demoAccounts.js'
import { isProduction, passwordProblem, strictCredentials } from './security.js'
import { credentialProblem } from './credentials.js'
import { daysAgoISO, manilaMoment, to24h, todayISO } from '../src/utils/format.js'
import { normalizePhone } from '../src/utils/validate.js'
import { createQueue, SQLSTATE } from './db.js'
import { hasData, loadState, readSavedMarks, saveState, findAccount, getAccountByRef, insertAccount, updateAccount, logLocation } from './repository.js'
import { hashPassword } from './auth.js'
import { HttpError, prepareAction, SAFE_EMAIL } from './policy.js'
import { queueEmail, processQueue, emailConfig } from './email.js'

const LOGGED_ACTIONS = new Set(['sim/start', 'sim/pause', 'sim/resume', 'sim/stop', 'sim/reset', 'run/start', 'run/end', 'collection/mark'])

const STALE_SERVER =
  'The data was changed by another CleanTrack server using the same database, so nothing was saved. Make sure only one "npm run dev" is running, restart it, then try again.'

/** Database errors from the personnel rules (migration 007) -> the intended HTTP answer, else null. */
export function personnelError(err) {
  const code = err?.code
  const message = String(err?.message ?? '')
  // At most 3 active crew per truck shift (trigger on both databases).
  if (/PERSONNEL_SHIFT_FULL/.test(message)) return new HttpError(409, 'That shift is already full. Refresh the page to see the current personnel.')
  // One active driver per truck shift (unique index drivers_one_per_shift).
  if (code === SQLSTATE.UNIQUE && (err.constraint === 'drivers_one_per_shift' || /drivers\.truck_id/.test(message)))
    return new HttpError(409, 'That shift is already full. Refresh the page to see the current personnel.')
  // Valid shifts only: a trigger on SQLite, a CHECK constraint on PostgreSQL.
  if (/PERSONNEL_INVALID_SHIFT/.test(message) || (code === SQLSTATE.CHECK && /^(drivers|crew_members)_shift_check$/.test(err.constraint ?? '')))
    return new HttpError(400, 'Shift is not valid.')
  return null
}

/** Creates the service. Async: it reads (and for a new database, seeds) the data first. */
export async function createService(db) {
  const listeners = new Set()
  const queue = createQueue()
  let state
  // Fingerprints of the tables as last saved by this server (see saveState).
  // null = unknown: the next save rewrites every table.
  let saved = null

  // ---------- Startup: seed demo data only into an EMPTY database ----------
  if (!(await hasData(db))) await seed()
  state = await loadState(db)

  async function seed() {
    await db.transaction(async () => {
      await db.run("INSERT INTO meta (key, value) VALUES ('seeded_at', ?) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()])
      await seedAccounts()
      await saveState(db, createInitialData())
    })
  }

  // Accounts for a NEW, EMPTY database only (existing accounts are never touched).
  // - Production on SQLite: one admin account from CLEANTRACK_ADMIN_PASSWORD
  //   (and optional CLEANTRACK_ADMIN_EMAIL).
  // - PostgreSQL or demo mode: the same admin account, plus the demo driver
  //   and resident accounts only if CLEANTRACK_DEMO_DRIVER_PASSWORD /
  //   CLEANTRACK_DEMO_RESIDENT_PASSWORD are set. Every password: at least 12
  //   characters and never one of the public demo passwords.
  // - Development and tests on SQLite: the demo accounts with the public demo
  //   passwords (server/demoAccounts.js), as before.
  // Passwords are never printed.
  async function seedAccounts() {
    const a = demoUsers
    const strict = strictCredentials() || db.dialect === 'postgres'
    if (isProduction() || strict) {
      const password = process.env.CLEANTRACK_ADMIN_PASSWORD
      const where = strict ? 'New PostgreSQL or demo-mode database' : 'New production database'
      const problem = !password ? 'it is not set' : strict ? credentialProblem(password, 'admin password') : password.length < 12 || passwordProblem(password) ? 'it is too short' : null
      if (problem) throw new Error(`${where}: set CLEANTRACK_ADMIN_PASSWORD (at least 12 characters, not a public demo password) in the server environment for the first admin account (${problem}).`)
      const email = (process.env.CLEANTRACK_ADMIN_EMAIL || a.admin.email).trim().toLowerCase()
      await insertAccount(db, { id: 'ACC-ADMIN', role: 'admin', refId: 'ADMIN', email, passwordHash: hashPassword(password) })
      if (!strict) return
      for (const [role, key, account] of [
        ['driver', 'CLEANTRACK_DEMO_DRIVER_PASSWORD', { id: 'ACC-DRV-01', refId: a.driver.id, email: a.driver.email, phone: '+63 917 555 0142' }],
        ['resident', 'CLEANTRACK_DEMO_RESIDENT_PASSWORD', { id: `ACC-${a.resident.id}`, refId: a.resident.id, email: a.resident.email, phone: a.resident.phone }],
      ]) {
        const pw = process.env[key]
        if (!pw) continue
        const bad = credentialProblem(pw, `${role} demo password`)
        if (bad) throw new Error(`${where}: ${key} is not usable. ${bad}`)
        await insertAccount(db, { ...account, role, passwordHash: hashPassword(pw) })
      }
      return
    }
    await insertAccount(db, { id: 'ACC-ADMIN', role: 'admin', refId: 'ADMIN', email: a.admin.email, passwordHash: hashPassword(demoPasswords.admin) })
    await insertAccount(db, { id: 'ACC-DRV-01', role: 'driver', refId: a.driver.id, email: a.driver.email, phone: '+63 917 555 0142', passwordHash: hashPassword(demoPasswords.driver) })
    await insertAccount(db, { id: `ACC-${a.resident.id}`, role: 'resident', refId: a.resident.id, email: a.resident.email, phone: a.resident.phone, passwordHash: hashPassword(demoPasswords.resident) })
  }

  // Saves `next` (and runs `effects`, e.g. account changes) in one transaction:
  // all or nothing. Call only from inside a queued job.
  async function commit(next, effects = async () => {}) {
    let result
    try {
      result = await db.transaction(async () => {
        // Under the write lock: refuse if another writer (e.g. a second server
        // on the same database) saved since this server last loaded or saved,
        // and never lower an ID counter. Otherwise this save could overwrite
        // their changes or issue an ID they already issued.
        const marks = await readSavedMarks(db)
        const lowered = Object.entries(marks.idCounters).some(([prefix, n]) => (Number(next.idCounters?.[prefix]) || 0) < n)
        if (marks.version !== (state.version ?? 0) || lowered) throw new HttpError(409, STALE_SERVER)
        await effects()
        return saveState(db, next, saved)
      })
    } catch (err) {
      throw personnelError(err) ?? err
    }
    // Committed: these fingerprints now describe the database.
    saved = result.fingerprints
    state = { ...next, version: (next.version ?? 0) + 1 }
    for (const fn of listeners) fn(state.version)
    return result
  }

  // Demo Reset (server/demoReset.js): `restore(db)` changes tables directly
  // inside the write transaction; the data is then loaded again and every
  // open app is told to refresh. Refused if another writer saved meanwhile.
  function replaceFromDatabase(restore) {
    return queue.run(async () => {
      const result = await db.transaction(async () => {
        if ((await readSavedMarks(db)).version !== (state.version ?? 0)) throw new HttpError(409, STALE_SERVER)
        const r = await restore(db)
        await db.run("INSERT INTO meta (key, value) VALUES ('data_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [String((state.version ?? 0) + 1)])
        return r
      })
      // Tables were changed directly: the next save rewrites every table.
      saved = null
      state = await loadState(db)
      for (const fn of listeners) fn(state.version)
      return result
    })
  }

  const residentById = (id) => state.residents.find((r) => r.id === id)

  // ---------- Side effects that must be checked BEFORE saving ----------
  async function precheck(effects) {
    for (const e of effects) {
      if (e.type === 'createDriverAccount' || e.type === 'setDriverPassword') {
        const clash = e.email && (await findAccount(db, 'driver', e.email))
        if (clash && clash.ref_id !== e.driverId) throw new HttpError(409, 'Another driver account already uses this email.')
      }
      if (e.type === 'updateResidentAccount') {
        for (const v of [e.fields.phone, e.fields.email].filter(Boolean)) {
          const clash = await findAccount(db, 'resident', v)
          if (clash && clash.ref_id !== e.residentId) throw new HttpError(409, 'Another account already uses this phone number or email.')
        }
      }
      if (e.type === 'setResidentPassword' && !(await getAccountByRef(db, 'resident', e.residentId)))
        throw new HttpError(404, 'This resident has no sign-in account.')
      if (e.type === 'updateDriverAccount' && e.fields.email) {
        const clash = await findAccount(db, 'driver', e.fields.email)
        if (clash && clash.ref_id !== e.driverId) throw new HttpError(409, 'Another driver account already uses this email.')
      }
    }
  }

  async function runEffects(effects, before, after) {
    for (const e of effects) {
      switch (e.type) {
        case 'createDriverAccount': {
          const created = after.drivers.find((d) => !before.drivers.some((b) => b.id === d.id))
          if (created) await insertAccount(db, { id: `ACC-${created.id}`, role: 'driver', refId: created.id, email: e.email, phone: e.phone, passwordHash: hashPassword(e.password) })
          break
        }
        case 'setDriverPassword': {
          if (await getAccountByRef(db, 'driver', e.driverId)) await updateAccount(db, 'driver', e.driverId, { password_hash: hashPassword(e.password), active: 1 })
          else await insertAccount(db, { id: `ACC-${e.driverId}`, role: 'driver', refId: e.driverId, email: e.email, phone: e.phone, passwordHash: hashPassword(e.password) })
          break
        }
        case 'updateDriverAccount':
          await updateAccount(db, 'driver', e.driverId, e.fields)
          break
        case 'disableDriverAccount':
          await updateAccount(db, 'driver', e.driverId, { active: 0 })
          break
        case 'updateResidentAccount':
          await updateAccount(db, 'resident', e.residentId, e.fields)
          break
        case 'setResidentPassword':
          await updateAccount(db, 'resident', e.residentId, { password_hash: hashPassword(e.password) })
          break
        case 'emailReportUpdate': {
          const report = after.reports.find((r) => r.id === e.reportId)
          const resident = report && residentById(report.residentId)
          if (resident?.email && resident.prefs?.email) {
            const status = { submitted: 'Submitted', 'in-progress': 'Reviewing', resolved: 'Resolved' }[report.status]
            await queueEmail(db, {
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
            await queueEmail(db, {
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

  async function logTruck(next, truckId, event) {
    const sim = simulateTruck(next, truckId)?.sim
    if (sim?.position) await logLocation(db, { lat: sim.position.lat, lng: sim.position.lng, status: sim.status, runId: activeRunIdOf(next, truckId), event, truckId })
  }

  /** Applies an action for a signed-in user. Resolves to the user's new data snapshot. */
  function perform(user, rawAction) {
    return queue.run(async () => {
      const prepared = prepareAction(state, user, rawAction)
      const { effects } = prepared
      await precheck(effects)
      // Photos are stored in the uploads table; the record keeps "upl:<id>".
      const action = await storeActionImage(db, user, prepared.action)
      const hadImage = action !== prepared.action
      const before = state
      const next = dataReducer(state, action)
      if (next !== state) {
        await commit(next, () => runEffects(effects, before, next))
        if (LOGGED_ACTIONS.has(action.type)) await logTruck(state, action.payload?.truckId ?? primaryTruckId(state), action.type)
        if (hadImage || /photo/i.test(JSON.stringify(rawAction.payload ?? {}))) await removeUnusedImages(db, state)
        kickEmail()
      }
      return snapshotFor(user)
    })
  }

  // ---------- Residents sign up ----------
  function register(details) {
    return queue.run(() => registerNow(details))
  }

  async function registerNow({ name, phone, email = '', street, purok, password }) {
    const cleanName = String(name ?? '').trim().replace(/\s+/g, ' ')
    if (cleanName.split(' ').length < 2 || cleanName.length > 60) throw new HttpError(400, 'Enter your first and last name.')
    const p = normalizePhone(String(phone ?? ''))
    if (!p) throw new HttpError(400, 'Enter a PH mobile number, e.g. 0917 555 0192.')
    const e = String(email ?? '').trim().toLowerCase()
    if (e && !SAFE_EMAIL.test(e)) throw new HttpError(400, 'Check the email, or leave it empty.')
    const s = String(street ?? '').trim()
    if (s.length < 3 || s.length > 100) throw new HttpError(400, 'Enter your house number and street.')
    // The same purok list as Profile → Edit (resident/update), so a new account can always be edited later.
    if (!barangay.puroks.includes(purok)) throw new HttpError(400, 'Choose your purok.')
    if (String(password ?? '').length < 6) throw new HttpError(400, 'Use at least 6 characters for the password.')
    if (passwordProblem(String(password))) throw new HttpError(400, passwordProblem(String(password)))
    if (await findAccount(db, 'resident', p)) throw new HttpError(409, 'This number already has an account. Sign in instead.')
    if (e && (await findAccount(db, 'resident', e))) throw new HttpError(409, 'An account with this email already exists. Sign in instead.')

    // Never reissued, even after the resident was deleted (saved 'RES' counter; see resident/add).
    const id = issueIds(state, 'RES', usedResidentIds(state), 1, 3).ids[0]
    const next = dataReducer(state, { type: 'resident/add', payload: { id, name: cleanName, email: e, phone: p, address: `${s}, ${purok}`, purok } })
    // The account and the resident record are saved together: all or nothing.
    await commit(next, () => insertAccount(db, { id: `ACC-${id}`, role: 'resident', refId: id, email: e, phone: p, passwordHash: hashPassword(password) }))
    return { role: 'resident', refId: id, name: cleanName }
  }

  // Driver sign-in status always comes from the accounts table.
  async function withDriverAccounts(s) {
    const rows = await db.all("SELECT ref_id, active FROM accounts WHERE role = 'driver'")
    const byId = Object.fromEntries(rows.map((r) => [r.ref_id, r.active ? 'active' : 'disabled']))
    return { ...s, drivers: s.drivers.map((d) => ({ ...d, account: byId[d.id] ?? 'none' })) }
  }

  /** The data this user may see. Resolves to { data, version, email }. */
  async function snapshotFor(user) {
    const current = state
    const data = viewFor(user.role === 'admin' ? await withDriverAccounts(current) : current, user)
    return { data, version: current.version, email: emailConfig() }
  }

  // ---------- Automatic notifications (in-app + email) ----------
  // Remembered per truck, so each truck's GPS log is separate.
  const lastStopKey = new Map()

  async function addAuto(payload) {
    const next = dataReducer(state, { type: 'notification/add', payload })
    if (next !== state) await commit(next)
    return next !== state
  }

  async function emailResidents(filter, makeEmail) {
    for (const r of state.residents) {
      if (!r.email || !r.prefs?.email || !filter(r)) continue
      await queueEmail(db, makeEmail(r))
    }
  }

  function tick(nowMs = Date.now()) {
    return queue.run(() => tickNow(nowMs))
  }

  // Only the "truck is near" check (run more often than the full tick, so an
  // alert goes out soon after the simulated truck comes within range).
  function checkProximityNow(nowMs = Date.now()) {
    return queue.run(async () => {
      if (!state) return
      const today = todayISO(nowMs)
      for (const { id: truckId } of trucksOf(state)) {
        const found = simulateTruck(state, truckId, nowMs)
        if (found) await alertNearbyResidents(truckId, found.route, found.sim, today)
      }
      kickEmail()
    })
  }

  // "Garbage truck is near your area" (src/services/proximity.js). The NEXT
  // collection stop decides WHO (residents of the route living in its purok);
  // the SIMULATED truck position decides WHEN (within the alert distance).
  // One alert per trip and area: the residents' message and the office's
  // record are saved together, and their unique keys stop any repeat (also
  // after a restart). Emails are queued afterwards, one unique event per
  // resident; an email problem never undoes the in-app message.
  async function alertNearbyResidents(truckId, route, sim, today) {
    const truck = trucksOf(state).find((t) => t.id === truckId)
    const runId = activeRunIdOf(state, truckId)
    const run = runId ? (state.runs ?? []).find((r) => r.id === runId) ?? null : null
    const check = checkProximity({ state, truck, route, sim, run, today })
    if (!check.send) return
    const { stop, purok, distanceM: metres } = check
    const officeKey = officeAlertKey(run.id, purok)
    if (state.notifications.some((n) => n.key === officeKey)) return // already sent this trip

    const recipients = proximityRecipients(state, route.id, purok)
    const driverName = run.driverName || (state.drivers ?? []).find((d) => d.id === truck.driverId)?.name || 'no driver recorded'
    const names = recipients.slice(0, 10).map((r) => r.name).join(', ') + (recipients.length > 10 ? ` and ${recipients.length - 10} more` : '')
    const emailable = recipients.filter((r) => r.email && r.prefs?.email)
    let next = state
    if (recipients.length)
      next = dataReducer(next, {
        type: 'notification/add',
        payload: {
          key: residentAlertKey(run.id, purok),
          audience: 'resident',
          zone: purok, // with kind 'proximity': only residents of this purok (selectors.js)
          truckId,
          routeId: route.id,
          kind: 'proximity',
          priority: 'high',
          title: 'Garbage Truck is Near Your Area!',
          body: `Your assigned garbage truck (${truckId}) is approaching your collection area (${purok}). Please prepare your garbage for collection. (Demo: simulated truck location, not real GPS.)`,
          link: { label: 'See the truck', to: '/resident/track' },
        },
      })
    next = dataReducer(next, {
      type: 'notification/add',
      payload: {
        key: officeKey,
        audience: 'admin',
        truckId,
        routeId: route.id,
        kind: 'proximity',
        priority: 'low',
        title: `Truck alert sent: ${truckId} near ${purok}`,
        body:
          `${truckId} (${driverName}) came within ${metres} m of ${stop.name} (${purok}) on ${route.name}, trip ${run.id}. ` +
          (recipients.length
            ? `In-app message sent to ${recipients.length} resident(s): ${names}. Email: ${emailable.length} queued (results in the Email Log).`
            : `No resident of this route lives in ${purok} (or all turned the alert off), so nobody was messaged.`) +
          ' Simulated GPS (demo), not a real truck location.',
        link: { label: 'Open Live Tracking', to: '/admin/live-tracking' },
      },
    })
    await commit(next)

    for (const r of emailable) {
      try {
        await queueEmail(db, {
          eventKey: `near:${check.eventId}:${r.id}`,
          to: r.email,
          subject: 'CleanTrack: Garbage truck is near your area',
          body: `Hello ${r.name},\n\nYour assigned garbage truck (${truckId}) is approaching your collection area (${purok}). Please prepare your garbage for collection.\n\nNote: this demo uses a SIMULATED truck location, not real GPS.\n\n— ${state.settings.barangayName || 'CleanTrack'}`,
          relatedType: 'proximity',
          relatedId: check.eventId,
        })
      } catch (err) {
        console.error(`[CleanTrack] Could not queue a truck alert email (${err?.code ?? err?.name ?? 'error'}).`)
      }
    }
  }

  async function tickNow(nowMs) {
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
        const added = await addAuto({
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
          await emailResidents(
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
          await addAuto({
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

    // Each truck nearing its next collection stop (simulated GPS), and its arrivals logged.
    for (const { id: truckId } of trucksOf(state)) {
      const found = simulateTruck(state, truckId, nowMs)
      if (!found) continue
      const { route, sim } = found
      await alertNearbyResidents(truckId, route, sim, today)

      // Log the simulated position when the truck reaches a stop (low frequency).
      if (sim.waitingAt) {
        const key = `${sim.startedAt}-${sim.waitingAt}`
        if (key !== lastStopKey.get(truckId)) {
          lastStopKey.set(truckId, key)
          await logLocation(db, { lat: sim.position.lat, lng: sim.position.lng, status: 'waiting', runId: activeRunIdOf(state, truckId), event: `arrived:${sim.waitingAt}`, truckId })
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
      .catch((err) => console.error(`[CleanTrack] Email queue failed (${err?.code ?? err?.name ?? 'error'}).`))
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
    checkProximity: checkProximityNow,
    /** Jobs waiting or running in the queue. */
    get pending() {
      return queue.pending
    },
    /** Resolves when every queued job has finished (and any email sending started by them). */
    async idle() {
      await queue.idle()
      while (sending) await new Promise((r) => setTimeout(r, 5))
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}
