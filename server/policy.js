// Server-side rules for every action: WHO may do it (role permissions), WHAT
// input is valid, and which identity fields the server fills in itself (so a
// browser cannot pretend to be someone else). Returns the cleaned action plus
// side effects (accounts, emails) for the server to run after saving.
import { currentRun } from '../src/store/dataReducer.js'
import { passwordProblem } from './security.js'
import { isCollectionStop } from '../src/services/trackingSimulation.js'
import { MAX_PROXIMITY_M, MIN_PROXIMITY_M } from '../src/services/proximity.js'
import { userKeyOf } from '../src/store/view.js'
import { normalizePhone } from '../src/utils/validate.js'
import { reportCategories } from '../src/data/reports.js'
import {
  MAX_TRUCKS,
  MIN_TRUCK_YEAR,
  RESERVE_STATUSES,
  allTrucks,
  findTruck,
  isOutOfService,
  joinModel,
  maintenanceTypes,
  maxTruckYear,
  plateKey,
  statusesForTruck,
  truckDeleteBlock,
  truckIdKey,
} from '../src/data/truck.js'
import {
  activeRunIdOf,
  isMoving,
  primaryTruckId,
  rosterTruckOfDriver,
  routeById,
  routeOfStop,
  routeOfTruck,
  routesOf,
  simulationOf,
  truckById,
  truckOfDriver,
  truckOfRoute,
  truckOfStop,
  findSchedule,
  minutesOf,
  orderDays,
  windowOf,
  residentsOfRoute,
  routeOfResident,
  schedulesOf,
  truckForResident,
  anyRouteCollects,
  collectionsOn,
  isRouteCollectionDate,
  hasNoSchedule,
  routeDaysLabel,
  usesOwnSchedules,
} from '../src/store/fleet.js'
import { WEEK_DAYS, exceptionKinds, exceptionOn } from '../src/data/schedule.js'
import { barangay } from '../src/data/barangay.js'
import { feedbackReasons } from '../src/data/collectionFeedback.js'
import { crewRoles } from '../src/data/crew.js'
import { phHolidayOn } from '../src/resident/data/phHolidays.js'
import { SHIFT_KEYS, collectorsOf, fullMessage, hasRoom, holdsSlot, sameName } from '../src/data/personnel.js'
import { todayISO, todayName } from '../src/utils/format.js'

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const fail = (message, status = 400) => {
  throw new HttpError(status, message)
}

// Plain addresses only (letters, digits, . _ % + -). This also blocks the
// quote/semicolon/angle-bracket tricks some email parsers mishandle.
export const SAFE_EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/

const str = (v, label, { min = 1, max = 200 } = {}) => {
  if (typeof v !== 'string') fail(`${label} is required.`)
  const s = v.trim()
  if (s.length < min) fail(`${label} is too short.`)
  if (s.length > max) fail(`${label} is too long (max ${max} characters).`)
  return s
}
const int = (v, label, min, max) => {
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) fail(`${label} must be a whole number from ${min} to ${max}.`)
  return n
}
const oneOf = (v, list, label) => {
  if (!list.includes(v)) fail(`${label} is not valid.`)
  return v
}
const photo = (v) => {
  if (v === null || v === undefined) return null
  if (typeof v !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(v)) fail('Photo must be an image.')
  if (v.length > 700_000) fail('Photo is too large.')
  return v
}
const email = (v, label = 'Email') => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (!s) return ''
  if (!SAFE_EMAIL.test(s)) fail(`${label} looks invalid. Use a plain address like name@example.com.`)
  return s
}
const phone = (v, label = 'Mobile number') => {
  const p = normalizePhone(String(v ?? ''))
  if (!p) fail(`${label} must be a PH mobile number, e.g. 0917 555 0192.`)
  return p
}
const time12 = /^\d{2}:\d{2} (AM|PM)$/
// A real clock time in the app's 12-hour format: '04:00 AM', '08:00 PM'.
const clockTime = (v, label) => {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : ''
  if (!/^(0[1-9]|1[0-2]):[0-5]\d (AM|PM)$/.test(s)) fail(`${label} must be a time like 04:00 AM or 08:00 PM.`)
  return s
}
const isRef = (v) => typeof v === 'string' && /^upl:[a-f0-9]{32}$/.test(v)

// Profile pictures: a new image (data URL), null to remove, or the current
// picture unchanged ("upl:<id>" it already had).
const profilePhoto = (v, current) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  if (isRef(v) && v === current) return v
  return photo(v)
}

export const ROLE_ACTIONS = {
  admin: new Set([
    'truck/add', 'truck/update', 'truck/delete', 'truck/setService', 'truck/assignRoute', 'truck/assignDriver', 'truck/logMaintenance',
    'driver/add', 'driver/update', 'driver/delete',
    'route/add', 'route/delete', 'route/update', 'route/addSchedule', 'route/updateSchedule', 'route/deleteSchedule', 'resident/assignRoute', 'route/updateStop', 'route/addStop', 'route/removeStop', 'route/moveStop',
    'run/start', 'run/end', 'collection/mark', 'collection/clear', 'collection/clearAll',
    'report/update', 'broadcast/add', 'settings/update', 'resident/setPassword',
    'crew/add', 'crew/update', 'crew/delete', 'admin/setPhoto',
    'schedule/addException', 'schedule/removeException',
    'notification/markRead', 'notification/markAllRead',
    'sim/start', 'sim/pause', 'sim/resume', 'sim/stop', 'sim/reset',
  ]),
  driver: new Set([
    'run/start', 'run/end', 'collection/mark', 'collection/clear', 'driver/reportIssue', 'driver/update',
    'notification/markRead', 'notification/markAllRead',
    'sim/start', 'sim/pause', 'sim/resume', 'sim/stop',
  ]),
  resident: new Set(['report/add', 'feedback/submit', 'resident/update', 'notification/markRead', 'notification/markAllRead']),
}

// Is this truck's route in progress?
const runActiveOn = (state, truckId) => Boolean(truckId && activeRunIdOf(state, truckId))

const bool = (v, label) => {
  if (typeof v !== 'boolean') fail(`${label} must be Active or Inactive.`)
  return v
}

// ---------- Truck personnel (limits in src/data/personnel.js) ----------
// Works out a person's roster place { truckId, shift } and checks that truck's
// shift limit whenever they would take a slot they do not already hold.
// Editing a name, number or picture never re-checks the limit, and the
// person's own current slot is left out of the count. Inactive people take no
// slot. Every truck has its own Morning and Afternoon Shift.
function rosterPlace(state, { type, key, current, shiftIn, active, required, truckId }) {
  let shift
  if (shiftIn === undefined) {
    if (required) fail('Choose the Morning or Afternoon shift.')
    shift = current?.shift ?? null
  } else if (shiftIn === null || shiftIn === '') {
    if (required) fail('Choose the Morning or Afternoon shift.')
    shift = null
  } else shift = oneOf(shiftIn, SHIFT_KEYS, 'Shift')
  const place = { truckId: shift ? truckId : null, shift }
  const takesSlot = holdsSlot({ ...place, active }, truckId)
  const keepsSameSlot = current && holdsSlot(current, truckId) && current.shift === shift
  if (takesSlot && !keepsSameSlot && !hasRoom(state, type, shift, { excludeKey: key, truckId })) fail(fullMessage(type, shift), 409)
  return place
}

// The truck a person is placed on: the one sent (admin), else their current
// truck, else the first truck with a route (older screens send none).
function rosterTruckId(state, truckIdIn, current) {
  if (truckIdIn !== undefined && truckIdIn !== null && truckIdIn !== '') {
    if (!truckById(state, truckIdIn)) fail('That truck does not exist.', 404)
    return truckIdIn
  }
  return current?.truckId ?? primaryTruckId(state)
}

// One purok, one truck: a purok's pickup points stay on one route.
// A map location [latitude, longitude], rounded to 6 decimals (about 10 cm).
function coordinates(v) {
  if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) fail('Pick the location on the map, or type its latitude and longitude.')
  if (Math.abs(v[0]) > 90 || Math.abs(v[1]) > 180) fail('That location is not valid (latitude -90 to 90, longitude -180 to 180).')
  return [Number(v[0].toFixed(6)), Number(v[1].toFixed(6))]
}

// The same person may not be listed twice (e.g. a form sent twice).
function checkNotListed(state, name, key) {
  if (collectorsOf(state).some((c) => c.key !== key && sameName(c.name, name))) fail(`${name} is already on the collectors list.`, 409)
}

// ---------- Route schedules (migration 010) ----------
// A schedule's details: collection days, start time (required), end time
// (optional; earlier than the start means it ends after midnight), label and
// Active/Inactive. `current` is the schedule being edited (fields not sent stay).
function scheduleDetails(p, current = null) {
  const daysIn = 'days' in p ? p.days : current?.days
  if (!Array.isArray(daysIn) || daysIn.length === 0) fail('Choose at least one collection day.')
  if (daysIn.some((d) => !WEEK_DAYS.includes(d))) fail('Collection day is not valid.')
  const startTime = 'startTime' in p ? clockTime(p.startTime, 'Start time') : current?.startTime
  if (!startTime) fail('Start time is required.')
  const endTime = 'endTime' in p ? (p.endTime === null || p.endTime === '' ? null : clockTime(p.endTime, 'End time')) : current?.endTime ?? null
  if (endTime && endTime === startTime) fail('End time must be different from the start time.')
  let label = current?.label ?? ''
  if ('label' in p) {
    if (p.label !== null && typeof p.label !== 'string') fail('Label is not valid.')
    label = (p.label ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
  }
  const active = 'active' in p ? bool(p.active, 'Status') : current?.active !== false
  return { label, days: orderDays(daysIn), startTime, endTime, active }
}

// The same route cannot have two active collections at the same time on the
// same day: not the same start time, and not overlapping windows (e.g. a
// 12:00 PM collection inside an 08:00 AM - 01:00 PM one). A schedule without
// an end time is treated as its start time only. An end earlier than the start
// runs past midnight (checked on the start day only).
function scheduleSpan(x) {
  const start = minutesOf(x.startTime)
  if (!x.endTime) return [start, start + 1]
  const end = minutesOf(x.endTime)
  return [start, end > start ? end : end + 24 * 60]
}
function checkScheduleClash(route, candidate, exceptId = null) {
  if (!candidate.active) return
  const [aStart, aEnd] = scheduleSpan(candidate)
  const others = schedulesOf(route).filter((x) => x.id !== exceptId && x.active !== false && x.days.some((d) => candidate.days.includes(d)))
  const sharedDays = (x) => x.days.filter((d) => candidate.days.includes(d)).join(', ')
  const named = (x) => (x.label ? ` (${x.label})` : '')
  const same = others.find((x) => x.startTime === candidate.startTime)
  if (same) fail(`${route.name} already has a ${same.startTime} collection on ${sharedDays(same)}${named(same)}.`, 409)
  const overlap = others.find((x) => {
    const [bStart, bEnd] = scheduleSpan(x)
    return aStart < bEnd && bStart < aEnd
  })
  if (overlap) fail(`This time overlaps ${route.name}'s ${windowOf(overlap)} collection on ${sharedDays(overlap)}${named(overlap)}. Change the time or the days.`, 409)
}

// A resident's route: an existing route, or null (not chosen). Never guessed.
function chosenRoute(state, routeIdIn) {
  if (routeIdIn === null || routeIdIn === '') return null
  const route = routeById(state, routeIdIn)
  if (!route) fail('That route does not exist.', 404)
  return route.id
}

// The trip a resident's report or answer is about: their chosen route, its
// truck, and that truck's trip today (if one has started).
function routeLinks(state, resident, date) {
  const route = routeOfResident(state, resident)
  const truck = route ? truckOfRoute(state, route.id) : null
  const run = truck ? (state.runs.find((r) => r.date === date && r.id === activeRunIdOf(state, truck.id)) ?? state.runs.find((r) => r.date === date && r.truckId === truck.id)) : null
  return { routeId: route?.id ?? null, truckId: truck?.id ?? null, runId: run?.id ?? null }
}

// ---------- Trucks ----------
const isoDate = (v, label) => {
  const s = String(v ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00`))) fail(`${label} is not a valid date.`)
  return s
}
const outOfServiceWord = (status) => (status === 'inactive' ? 'inactive' : 'in maintenance')
const truckStatusWord = (status) => ({ inactive: 'inactive', maintenance: 'under maintenance' })[status] ?? status

// Vehicle details shared by Add Truck and Edit Truck. `current` is the truck
// being edited (null when adding); it is left out of the duplicate check.
function truckDetails(state, p, current, statuses) {
  const plateNumber = str(p.plateNumber, 'Plate number', { min: 2, max: 15 }).toUpperCase().replace(/\s+/g, ' ')
  if (plateKey(plateNumber).length < 2) fail('Plate number is not valid.')
  const clash = allTrucks(state).find((t) => t !== current && t.id !== current?.id && plateKey(t.plateNumber) === plateKey(plateNumber))
  if (clash) fail(`Plate number ${plateNumber} is already registered to ${clash.id}.`, 409)
  let model
  if (p.year !== undefined) {
    // Year and model sent separately (Add/Edit Truck form).
    const year = p.year === '' || p.year === null ? '' : String(int(p.year, 'Year', MIN_TRUCK_YEAR, maxTruckYear()))
    model = joinModel(year, typeof p.model === 'string' ? p.model.slice(0, 50) : '')
  } else {
    model = typeof p.model === 'string' ? p.model.trim().slice(0, 60) : current?.model ?? ''
  }
  return {
    plateNumber,
    type: str(p.type, 'Vehicle type', { max: 40 }),
    model,
    capacityTons: (() => {
      const n = Number(p.capacityTons)
      if (!Number.isFinite(n) || n <= 0 || n > 30) fail('Capacity must be between 0.1 and 30 tons.')
      return n
    })(),
    fuel: str(p.fuel, 'Fuel type', { max: 30 }),
    status: oneOf(p.status, statuses, 'Status'),
  }
}

/**
 * @returns {{ action: object, effects: object[] }}
 */
export function prepareAction(state, user, action) {
  if (!action || typeof action.type !== 'string') fail('Invalid request.')
  if (!ROLE_ACTIONS[user.role]?.has(action.type)) fail('You are not allowed to do that.', 403)
  const p = action.payload ?? {}
  const effects = []
  const out = (payload) => ({ action: { type: action.type, payload }, effects })
  // The truck an action is about. A driver only ever works on the truck they
  // are on duty for (whatever truck the request names); the office may name
  // any truck, and older screens that name none mean the first truck with a route.
  const truckFor = (truckIdIn) => {
    if (user.role === 'driver') {
      const own = truckOfDriver(state, user.refId)
      if (!own) fail(`You are not assigned to ${rosterTruckOfDriver(state, user.refId)?.id ?? 'a truck'} today.`, 403)
      if (truckIdIn !== undefined && truckIdIn !== null && truckIdIn !== own.id) fail('You can only work on your own truck.', 403)
      return own
    }
    const t = truckById(state, truckIdIn ?? primaryTruckId(state))
    if (!t) fail('That truck does not exist.', 404)
    return t
  }

  switch (action.type) {
    // ---------- Truck ----------
    case 'truck/add': {
      if (allTrucks(state).length >= MAX_TRUCKS) fail(`CleanTrack keeps up to ${MAX_TRUCKS} trucks. Delete an unused truck first.`, 409)
      const id = truckIdKey(str(p.id, 'Truck ID', { min: 2, max: 12 }))
      if (!/^[A-Z0-9][A-Z0-9-]*$/.test(id)) fail('Truck ID may only use letters, numbers and dashes (e.g. TRK-02).')
      if (allTrucks(state).some((t) => truckIdKey(t.id) === id)) fail(`Truck ID ${id} is already registered.`, 409)
      const details = truckDetails(state, p, null, RESERVE_STATUSES)
      return out({
        id,
        ...details,
        odometerKm: p.odometerKm === undefined || p.odometerKm === '' ? 0 : int(p.odometerKm, 'Odometer', 0, 2_000_000),
        nextServiceDate: p.nextServiceDate ? isoDate(p.nextServiceDate, 'Next service') : null,
      })
    }
    case 'truck/update': {
      // No id: the first truck with a route (older screens and API tests send none).
      const target = p.id === undefined ? truckById(state, primaryTruckId(state)) : findTruck(state, p.id)
      if (!target) fail('That truck does not exist.', 404)
      const patch = truckDetails(state, p, target, statusesForTruck(target))
      if (isOutOfService(patch.status) && runActiveOn(state, target.id))
        fail(`End the current route before marking the truck ${outOfServiceWord(patch.status)}.`, 409)
      return out({ id: target.id, ...patch })
    }
    case 'truck/delete': {
      const target = findTruck(state, p.id)
      if (!target) fail('That truck does not exist.', 404)
      const block = truckDeleteBlock(state, target)
      if (block) fail(block, 409)
      return out({ id: target.id })
    }
    // Gives a truck its own route, or takes it away (routeId null).
    case 'truck/assignRoute': {
      const target = findTruck(state, p.id)
      if (!target) fail('That truck does not exist.', 404)
      const routeId = p.routeId === undefined || p.routeId === '' ? null : p.routeId
      if (routeId !== null && !routeById(state, routeId)) fail('That route does not exist.', 404)
      if (routeId === target.routeId) return out({ id: target.id, routeId })
      const owner = routeId && truckOfRoute(state, routeId)
      if (owner) fail(`${routeById(state, routeId).name} is already assigned to ${owner.id}. Remove it from ${owner.id} first.`, 409)
      if (runActiveOn(state, target.id)) fail(`${target.id} has a route in progress. End it before changing its route.`, 409)
      if (isMoving(simulationOf(state, target.id))) fail(`Stop ${target.id}'s simulated truck (Live Tracking) before changing its route.`, 409)
      return out({ id: target.id, routeId })
    }
    // Older Truck Management screen: the truck takes over the first route
    // (with its driver on duty and shift roster). Replaced by Assign Route.
    case 'truck/setService': {
      const target = findTruck(state, p.id)
      if (!target) fail('That truck does not exist.', 404)
      const from = truckById(state, primaryTruckId(state))
      if (target.id === from?.id) fail(`${target.id} is already the service truck.`, 409)
      if (target.routeId) fail(`${target.id} already has its own route.`, 409)
      if (runActiveOn(state, from?.id)) fail('A route is in progress. End it before changing the service truck.', 409)
      if (isMoving(simulationOf(state, from?.id)) || isMoving(simulationOf(state, target.id)))
        fail('Stop the simulated truck (Live Tracking) before changing the service truck.', 409)
      if (target.status !== 'active') fail(`${target.id} is ${truckStatusWord(target.status)}. Set it to Active first.`, 409)
      return out({ id: target.id })
    }
    // The driver on duty for one truck. They must be on that truck's shift roster.
    case 'truck/assignDriver': {
      const target = truckFor(p.truckId)
      const driverId = p.driverId ?? null
      const driver = driverId === null ? null : collectorsOf(state).find((c) => c.key === `driver:${driverId}`)
      if (driverId !== null && !driver) fail('That driver does not exist.')
      if (runActiveOn(state, target.id) && driverId !== target.driverId) fail('A route is in progress. End it before changing the driver.', 409)
      const elsewhere = driverId && truckOfDriver(state, driverId)
      if (elsewhere && elsewhere.id !== target.id && runActiveOn(state, elsewhere.id))
        fail(`${driver.name} is driving ${elsewhere.id} on a route in progress. End that route first.`, 409)
      if (driver && !holdsSlot(driver, target.id))
        fail(`${driver.name} is not an active ${target.id} driver. Put them on the Morning or Afternoon shift first (Collector's Management).`, 409)
      return out({ truckId: target.id, driverId })
    }
    case 'truck/logMaintenance': {
      const target = p.truckId === undefined ? truckById(state, primaryTruckId(state)) : findTruck(state, p.truckId)
      if (!target) fail('That truck does not exist.', 404)
      const km = int(p.odometerKm, 'Odometer', target.odometerKm ?? 0, 2_000_000)
      const date = str(p.date, 'Service date', { max: 10 })
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('Service date is not valid.')
      const next = p.nextServiceDate ? String(p.nextServiceDate) : ''
      if (next && (!/^\d{4}-\d{2}-\d{2}$/.test(next) || next <= date)) fail('Next service must be after the service date.')
      const newStatus = oneOf(p.newStatus, statusesForTruck(target), 'Status')
      if (isOutOfService(newStatus) && runActiveOn(state, target.id))
        fail(`End the current route before marking the truck ${outOfServiceWord(newStatus)}.`, 409)
      return out({
        truckId: target.id,
        type: oneOf(p.type, maintenanceTypes, 'Maintenance type'),
        odometerKm: km,
        date,
        newStatus,
        nextServiceDate: next,
        notes: typeof p.notes === 'string' ? p.notes.trim().slice(0, 300) : '',
      })
    }

    // ---------- Drivers ----------
    case 'driver/add': {
      const e = email(p.email, 'Driver email')
      const name = str(p.name, 'Driver name', { min: 3, max: 60 }).replace(/\s+/g, ' ')
      checkNotListed(state, name, null)
      const active = p.active === undefined ? true : bool(p.active, 'Status')
      const driver = {
        name,
        phone: phone(p.phone),
        license: str(p.license, 'License type', { max: 60 }),
        ...rosterPlace(state, { type: 'driver', key: null, current: null, shiftIn: p.shift, active, required: true, truckId: rosterTruckId(state, p.truckId, null) }),
        active,
        status: oneOf(p.status ?? 'standby', ['on-shift', 'standby', 'off-duty'], 'Availability'),
        ...(e ? { email: e } : {}),
        photo: profilePhoto(p.photo, null) ?? null,
      }
      if (p.password) {
        if (!e) fail('Add an email so the driver can sign in.')
        if (String(p.password).length < 6) fail('Driver password must be at least 6 characters.')
        if (passwordProblem(String(p.password))) fail(passwordProblem(String(p.password)))
        effects.push({ type: 'createDriverAccount', email: e, phone: driver.phone, password: String(p.password) })
      }
      return out(driver)
    }
    case 'driver/update': {
      const target = state.drivers.find((d) => d.id === p.id)
      if (!target) fail('That driver does not exist.', 404)
      const patchIn = p.patch ?? {}
      if (user.role === 'driver') {
        // Drivers may only change their own availability (start/end shift).
        if (p.id !== user.refId) fail('You can only update your own status.', 403)
        const keys = Object.keys(patchIn)
        if (keys.some((k) => k !== 'status')) fail('You can only change your shift status.', 403)
      }
      const patch = {}
      const key = `driver:${p.id}`
      if ('name' in patchIn) {
        patch.name = str(patchIn.name, 'Driver name', { min: 3, max: 60 }).replace(/\s+/g, ' ')
        if (!sameName(patch.name, target.name)) checkNotListed(state, patch.name, key)
      }
      if ('phone' in patchIn) patch.phone = phone(patchIn.phone)
      if ('license' in patchIn) patch.license = str(patchIn.license, 'License type', { max: 60 })
      // The truck the driver is driving right now (driver on duty), if any.
      const driving = truckOfDriver(state, p.id)
      if ('shift' in patchIn || 'active' in patchIn || 'truckId' in patchIn) {
        const current = collectorsOf(state).find((c) => c.key === key)
        const active = 'active' in patchIn ? bool(patchIn.active, 'Status') : current.active
        const truckId = rosterTruckId(state, patchIn.truckId, current)
        Object.assign(patch, rosterPlace(state, { type: 'driver', key, current, shiftIn: patchIn.shift, active, truckId }), { active })
        // The driver on duty leaves the truck: only when no route is running.
        if (driving && !holdsSlot(patch, driving.id) && runActiveOn(state, driving.id))
          fail('This driver has a route in progress. End the route first.', 409)
      }
      if ('photo' in patchIn) patch.photo = profilePhoto(patchIn.photo, target.photo ?? null)
      if ('email' in patchIn) {
        const e = email(patchIn.email, 'Driver email')
        patch.email = e
        effects.push({ type: 'updateDriverAccount', driverId: p.id, fields: { email: e || null } })
      }
      if ('status' in patchIn) {
        patch.status = oneOf(patchIn.status, ['on-shift', 'standby', 'off-duty'], 'Availability')
        if (patch.status === 'off-duty' && runActiveOn(state, driving?.id) && user.role === 'admin')
          fail('This driver has a route in progress. End the route first.', 409)
      }
      if (user.role === 'admin' && 'account' in patchIn) {
        const account = oneOf(patchIn.account, ['active', 'disabled'], 'Account status')
        effects.push({ type: 'updateDriverAccount', driverId: p.id, fields: { active: account === 'active' ? 1 : 0 } })
      }
      if (user.role === 'admin' && patchIn.password) {
        if (String(patchIn.password).length < 6) fail('Password must be at least 6 characters.')
        if (passwordProblem(String(patchIn.password))) fail(passwordProblem(String(patchIn.password)))
        effects.push({ type: 'setDriverPassword', driverId: p.id, email: patch.email ?? target.email, phone: patch.phone ?? target.phone, password: String(patchIn.password) })
      }
      return out({ id: p.id, patch })
    }
    case 'driver/delete': {
      if (!state.drivers.some((d) => d.id === p.id)) fail('That driver does not exist.', 404)
      if (runActiveOn(state, truckOfDriver(state, p.id)?.id)) fail('This driver has a route in progress. End the route first.', 409)
      effects.push({ type: 'disableDriverAccount', driverId: p.id })
      return out({ id: p.id })
    }

    // ---------- Routes & schedule ----------
    // Each truck has its own route. One purok, one truck: a purok's pickup
    // points may be on one route only (depots are not pickup points).
    case 'route/add': {
      const name = str(p.name, 'Route name', { min: 3, max: 80 })
      if (routesOf(state).some((r) => sameName(r.name, name))) fail(`There is already a route called ${name}.`, 409)
      const startTime = p.startTime ? str(p.startTime, 'Start time', { max: 8 }) : ''
      if (startTime && !time12.test(startTime)) fail('Start time is not valid.')
      // The depot (start and end of the route): the one sent, else the first
      // route's depot. No location is guessed when there is no route yet.
      const depotIn = p.depot ?? routesOf(state)[0]?.stops[0]?.coords
      if (depotIn === undefined) fail('Place the depot on the map (or type its latitude and longitude).')
      if (!Array.isArray(depotIn) || depotIn.length !== 2 || !depotIn.every(Number.isFinite) || Math.abs(depotIn[0]) > 90 || Math.abs(depotIn[1]) > 180)
        fail('The depot location is not valid.')
      return out({
        name,
        shortName: typeof p.shortName === 'string' ? p.shortName.trim().slice(0, 40) : '',
        startTime,
        depot: [Number(depotIn[0].toFixed(6)), Number(depotIn[1].toFixed(6))],
      })
    }
    case 'route/delete': {
      const route = routeById(state, p.id)
      if (!route) fail('That route does not exist.', 404)
      const owner = truckOfRoute(state, route.id)
      if (owner) fail(`${route.name} is assigned to ${owner.id}. Remove it from the truck first.`, 409)
      const chosenBy = residentsOfRoute(state, route.id).length
      if (chosenBy) fail(`${chosenBy} resident(s) chose ${route.name}. They must choose another route first.`, 409)
      return out({ id: route.id })
    }
    case 'route/addSchedule': {
      const route = routeById(state, p.routeId)
      if (!route) fail('That route does not exist.', 404)
      const details = scheduleDetails(p)
      checkScheduleClash(route, details)
      return out({ routeId: route.id, ...details })
    }
    case 'route/updateSchedule': {
      const found = findSchedule(state, p.id)
      if (!found) fail('That schedule does not exist.', 404)
      // A schedule stays on its route.
      if (p.routeId !== undefined && p.routeId !== found.route.id) fail(`That schedule belongs to ${found.route.name}, not this route.`, 409)
      const patch = scheduleDetails(p.patch ?? {}, found.schedule)
      checkScheduleClash(found.route, patch, found.schedule.id)
      return out({ id: found.schedule.id, patch })
    }
    case 'route/deleteSchedule': {
      // Past trips keep their record (and the schedule ID stays used, so a
      // new schedule never takes it). A trip in progress for it must end first.
      const found = findSchedule(state, p.id)
      if (!found) fail('That schedule does not exist.', 404)
      if (p.routeId !== undefined && p.routeId !== found.route.id) fail(`That schedule belongs to ${found.route.name}, not this route.`, 409)
      const open = state.runs.find((r) => r.scheduleId === found.schedule.id && r.status === 'in-progress')
      if (open) fail(`A trip for this schedule is in progress (${open.truckId ?? 'truck'}). End it before deleting the schedule.`, 409)
      return out({ id: found.schedule.id, routeId: found.route.id })
    }
    case 'route/update': {
      // No routeId: the first truck's route (older screens send none).
      const route = routeById(state, p.routeId ?? routeOfTruck(state, primaryTruckId(state))?.id ?? routesOf(state)[0]?.id)
      if (!route) fail('That route does not exist.', 404)
      // The old "daily start time" is optional (collection times come from the
      // route's schedules). Not sent: the saved value stays. Empty: cleared.
      const patch = { routeId: route.id, name: str(p.name, 'Route name', { min: 3, max: 80 }), shortName: str(p.shortName ?? '', 'Short name', { min: 0, max: 40 }) }
      if (p.startTime !== undefined && p.startTime !== null) {
        const start = str(p.startTime, 'Start time', { min: 0, max: 8 })
        if (start && !time12.test(start)) fail('Start time is not valid.')
        patch.startTime = start
      }
      return out(patch)
    }
    case 'route/updateStop': {
      const route = routeOfStop(state, p.id)
      const stop = route?.stops.find((s) => s.id === p.id)
      if (!stop) fail('That stop does not exist.', 404)
      const patchIn = p.patch ?? {}
      const patch = { name: str(patchIn.name, 'Stop name', { min: 3, max: 80 }) }
      if (isCollectionStop(stop)) {
        patch.purok = oneOf(patchIn.purok, barangay.puroks, 'Purok')
        patch.households = int(patchIn.households, 'Households', 1, 500)
      }
      // Moving the pin (pickup point or depot). Optional: name-only edits keep it.
      if (patchIn.coords !== undefined) patch.coords = coordinates(patchIn.coords)
      // Moving the start depot may move the end depot with it.
      const endDepot = route.stops.at(-1)
      const alsoId = patch.coords && p.moveEndDepot && route.stops[0].id === stop.id && endDepot.id !== stop.id ? endDepot.id : null
      return out({ id: p.id, patch, ...(alsoId ? { alsoId } : {}) })
    }
    case 'route/addStop': {
      const coords = coordinates(p.coords)
      // The stop goes after another stop, which also says which route it is on.
      const route = routeOfStop(state, p.afterId)
      if (!route) fail('Choose where the stop goes in the route.')
      // A purok may be served by more than one route (the screen shows a reminder).
      const purok = oneOf(p.purok, barangay.puroks, 'Purok')
      return out({
        routeId: route.id,
        name: str(p.name, 'Stop name', { min: 3, max: 80 }),
        purok,
        households: int(p.households, 'Households', 1, 500),
        coords,
        afterId: p.afterId,
      })
    }
    case 'route/removeStop':
    case 'route/moveStop':
      if (!routeOfStop(state, p.id)) fail('That stop does not exist.', 404)
      return out(action.type === 'route/moveStop' ? { id: p.id, dir: p.dir === -1 ? -1 : 1 } : { id: p.id })
    // ---------- Collection runs (each truck has its own) ----------
    case 'run/start': {
      const truck = truckFor(p.truckId)
      const route = routeOfTruck(state, truck.id)
      const today = todayISO()
      // Drivers start trips only on their route's collection days (its own
      // active schedules; a route without one has no collection days).
      if (user.role === 'driver' && route && hasNoSchedule(route))
        fail(`${route.name} has no collection schedule yet. The office adds one in Routes & Schedules.`, 409)
      if (user.role === 'driver' && route && !isRouteCollectionDate(state, route, today))
        fail(`No collection today. ${route.name} collects on ${routeDaysLabel(route)}.`, 409)
      if (user.role === 'driver' && exceptionOn(today, state.scheduleExceptions))
        fail(`No collection today: ${exceptionOn(today, state.scheduleExceptions).reason}.`, 409)
      if (isOutOfService(truck.status)) fail(`Truck ${truck.id} is ${outOfServiceWord(truck.status)}. The route cannot start.`, 409)
      if (!route) fail(`Truck ${truck.id} has no route. Assign a route first.`, 409)
      if (!route.stops.some(isCollectionStop)) fail('The route has no pickup points.', 409)
      // Optional: which of the route's schedules this trip is for. A route may
      // have several trips a day, but one per schedule per day.
      let scheduleId = null
      let wanted = p.scheduleId
      const openRun = state.runs.find((r) => r.id === activeRunIdOf(state, truck.id))
      if ((wanted === undefined || wanted === null || wanted === '') && usesOwnSchedules(route) && !(openRun && openRun.date === today)) {
        // No schedule named (older Driver screen): today's first collection
        // of this route that has no trip yet.
        const slot = collectionsOn(state, route, today).find((c) => !state.runs.some((r) => r.date === today && r.scheduleId === c.scheduleId))
        if (slot) wanted = slot.scheduleId
        else if (user.role === 'driver') fail(`Every collection of ${route.name} today already has a trip.`, 409)
      }
      if (wanted !== undefined && wanted !== null && wanted !== '') {
        const found = findSchedule(state, wanted)
        if (!found) fail('That schedule does not exist.', 404)
        if (found.route.id !== route.id) fail(`That schedule belongs to ${found.route.name}, not ${truck.id}'s route (${route.name}).`, 409)
        const { schedule } = found
        const what = schedule.label || `The ${schedule.startTime} collection`
        if (schedule.active === false) fail(`${what} is not active.`, 409)
        const today = todayISO()
        if (user.role === 'driver' && !schedule.days.includes(todayName())) fail(`${what} is not scheduled on ${todayName()}.`, 409)
        const open = state.runs.find((r) => r.id === activeRunIdOf(state, truck.id))
        if (open && open.date === today && open.scheduleId !== schedule.id) fail('End the current trip before starting another one.', 409)
        const done = state.runs.find((r) => r.date === today && r.scheduleId === schedule.id && r.id !== open?.id)
        if (done) fail(`${what} already has a trip today (${done.id}).`, 409)
        scheduleId = schedule.id
      }
      const trip = scheduleId ? { scheduleId } : {}
      return out(user.role === 'driver' ? { by: 'driver', driverId: user.refId, truckId: truck.id, ...trip } : { by: 'admin', truckId: truck.id, ...trip })
    }
    case 'run/end': {
      const truck = truckFor(p.truckId)
      // The driver ends the shift only after every stop is collected; the office may end a route any time.
      const run = state.runs.find((r) => r.id === activeRunIdOf(state, truck.id))
      if (user.role === 'driver' && run && !run.stops.every((s) => run.results[s.id]?.status === 'collected'))
        fail('Mark every stop as collected before ending your shift.', 409)
      return out({ truckId: truck.id })
    }
    case 'collection/mark': {
      // The office may record a stop of any truck (the stop says which).
      const truck = truckFor(p.truckId ?? (user.role === 'driver' ? undefined : truckOfStop(state, p.stopId)?.id))
      const stop = routeOfTruck(state, truck.id)?.stops.find((s) => s.id === p.stopId)
      if (!stop || !isCollectionStop(stop)) fail(`That pickup point is not on ${truck.id}'s route.`, 404)
      const status = oneOf(p.status, ['collected', 'missed'], 'Status')
      const note = typeof p.note === 'string' ? p.note.trim().slice(0, 300) : ''
      if (status === 'missed' && note.length < 3) fail('Give a reason when a stop is missed.')
      const driver = state.drivers.find((d) => d.id === user.refId)
      return out({
        truckId: truck.id,
        stopId: p.stopId,
        status,
        note,
        // Bag counts are no longer recorded: a stop record only says the stop was done.
        bags: null,
        by: user.role,
        byName: user.role === 'driver' ? driver?.name ?? 'Driver' : user.name ?? 'Barangay office',
      })
    }
    case 'collection/clear': {
      const truck = truckFor(p.truckId ?? (user.role === 'driver' ? undefined : truckOfStop(state, p.stopId)?.id))
      const rec = currentRun(state, truck.id)?.results[p.stopId]
      if (!rec) fail('There is no record to undo.', 404)
      if (user.role === 'driver' && rec.by !== 'driver') fail('Only the office can change records made by the office.', 403)
      return out({ truckId: truck.id, stopId: p.stopId })
    }
    case 'collection/clearAll':
      return out({ truckId: truckFor(p.truckId).id })
    case 'driver/reportIssue': {
      const truck = truckFor(p.truckId)
      // The stop is optional: a problem can happen on the road or at the depot.
      const stop = p.stopId ? routeOfTruck(state, truck.id)?.stops.find((s) => s.id === p.stopId) : null
      if (p.stopId && !stop) fail('That stop does not exist.', 404)
      const driver = state.drivers.find((d) => d.id === (user.role === 'driver' ? user.refId : truck.driverId))
      return out({
        truckId: truck.id,
        stopId: stop?.id ?? null,
        stopName: stop?.name ?? null,
        driverId: user.role === 'driver' ? user.refId : truck.driverId,
        issueType: str(p.issueType ?? 'other', 'Issue type', { max: 30 }),
        issueLabel: str(p.issueLabel, 'Issue type', { max: 60 }),
        description: str(p.description, 'Description', { min: 10, max: 250 }),
        photo: photo(p.photo),
        notifyDispatch: Boolean(p.notifyDispatch),
        markMissed: Boolean(p.markMissed && stop && isCollectionStop(stop)),
        driverName: driver?.name ?? 'Driver',
      })
    }

    // ---------- Reports ----------
    case 'report/add': {
      const resident = state.residents.find((r) => r.id === user.refId)
      if (!resident) fail('Your account was not found.', 404)
      const category = reportCategories.find((c) => c.id === p.category)
      if (!category) fail('Choose what the problem is.')
      return out({
        // The server always decides who sent it.
        residentId: resident.id,
        residentName: resident.name,
        residentPhone: resident.phone,
        category: category.id,
        categoryLabel: category.label,
        location: str(p.location, 'Location', { min: 3, max: 200 }),
        description: typeof p.description === 'string' && p.description.trim() ? p.description.trim().slice(0, 250) : `${category.label}.`,
        photo: photo(p.photo),
        smsUpdates: Boolean(p.smsUpdates),
        // The resident's chosen route, its truck and today's trip (null when not chosen).
        ...routeLinks(state, resident, todayISO()),
      })
    }
    case 'schedule/addException': {
      const date = String(p.date ?? '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00`))) fail('Choose a valid date.')
      if (!anyRouteCollects(state, date)) fail('No route collects on that date, so it cannot be suspended.')
      if (date < todayISO()) fail('Choose today or a future date.')
      return out({ date, kind: oneOf(p.kind, Object.keys(exceptionKinds), 'Type'), reason: str(p.reason, 'Reason', { min: 3, max: 80 }) })
    }
    case 'schedule/removeException':
      if (!(state.scheduleExceptions ?? []).some((x) => x.date === p.date)) fail('That date is not on the list.', 404)
      return out({ date: p.date })

    case 'admin/setPhoto':
      return out({ photo: profilePhoto(p.photo ?? null, state.adminPhoto ?? null) })

    // ---------- Truck crew (admin) ----------
    case 'crew/add':
    case 'crew/update': {
      const editing = action.type === 'crew/update'
      const current = editing ? (state.crew ?? []).find((c) => c.id === p.id) : null
      if (editing && !current) fail('That crew member does not exist.', 404)
      const f = editing ? (p.patch ?? {}) : p
      const key = editing ? `crew:${p.id}` : null
      const name = str(f.name, 'Name', { min: 3, max: 60 }).replace(/\s+/g, ' ')
      if (!editing || !sameName(name, current.name)) checkNotListed(state, name, key)
      const status = oneOf(f.status ?? (editing ? current.status : 'active'), ['active', 'inactive'], 'Status')
      const was = editing ? collectorsOf(state).find((c) => c.key === key) : null
      const member = {
        name,
        // Position on the crew (Garbage Collector, Helper / Loader, ...).
        role: oneOf(f.role ?? (editing ? current.role : crewRoles[0]), crewRoles, 'Position'),
        phone: f.phone && String(f.phone).trim() ? phone(f.phone) : '',
        ...rosterPlace(state, { type: 'crew', key, current: was, shiftIn: f.shift, active: status === 'active', required: !editing, truckId: rosterTruckId(state, f.truckId, was) }),
        status,
        ...('photo' in f ? { photo: profilePhoto(f.photo, current?.photo ?? null) } : editing ? {} : { photo: null }),
      }
      return out(editing ? { id: p.id, patch: member } : member)
    }
    case 'crew/delete':
      if (!(state.crew ?? []).some((c) => c.id === p.id)) fail('That crew member does not exist.', 404)
      return out({ id: p.id })

    // ---------- Resident pickup feedback ----------
    // Answers are saved step by step. Each answer is stored as given: "I will
    // put it out" is never counted as "I put it out".
    case 'feedback/submit': {
      const resident = state.residents.find((r) => r.id === user.refId)
      if (!resident) fail('Your account was not found.', 404)
      // Answers are always for TODAY, and only on a collection day of their
      // route (chosen route; not chosen yet: the route serving their purok).
      // No route, or a route without a schedule: no pickup days.
      const residentRoute = routeOfResident(state, resident) ?? routeOfTruck(state, truckForResident(state, resident)?.id)
      if (!residentRoute) fail('There is no garbage pickup today: choose your collection route first.', 409)
      if (hasNoSchedule(residentRoute)) fail(`There is no garbage pickup today: ${residentRoute.name} has no pickup days yet.`, 409)
      if (!isRouteCollectionDate(state, residentRoute, todayISO())) fail(`There is no garbage pickup today (pickup days: ${routeDaysLabel(residentRoute)}).`, 409)
      if (exceptionOn(todayISO(), state.scheduleExceptions)) fail('There is no garbage pickup today (collection suspended).', 409)
      if (phHolidayOn(todayISO())) fail(`There is no garbage pickup today (${phHolidayOn(todayISO()).name}).`, 409)
      const yesNo = (v, label) => {
        if (v === null || v === undefined) return null
        if (typeof v !== 'boolean') fail(`${label} must be Yes or No.`)
        return v
      }
      const willDispose = yesNo(p.willDispose, 'Answer')
      if (willDispose === null) fail('Choose Yes or No.')
      let truckPassed = yesNo(p.truckPassed, 'Answer')
      let disposed = yesNo(p.disposed, 'Answer')
      if (!willDispose) truckPassed = disposed = null
      if (truckPassed === null) disposed = null
      let reason = null
      let reasonText = ''
      if (disposed === false) {
        const r = feedbackReasons.find((x) => x.id === p.reason)
        if (!r || (r.whenTruckPassed !== undefined && r.whenTruckPassed !== truckPassed)) fail('Choose why you could not put out your garbage.')
        reason = r.id
        reasonText = typeof p.reasonText === 'string' ? p.reasonText.trim().slice(0, 250) : ''
        if (r.id === 'other' && reasonText.length < 3) fail('Please tell us the reason in a few words.')
      }
      // The truck "did not pass" answer comes with the reason form, which means
      // the resident could not put the garbage out.
      if (truckPassed === false && disposed === true) fail('Answer is not valid.')
      const date = todayISO()
      // The run of the truck serving the resident: their chosen route's truck,
      // else (no route chosen yet) the truck serving their purok, as before.
      const residentTruck = truckForResident(state, resident)
      const run = residentTruck
        ? (state.runs.find((r) => r.date === date && r.id === activeRunIdOf(state, residentTruck.id)) ?? state.runs.find((r) => r.date === date && r.truckId === residentTruck.id))
        : null
      const links = routeLinks(state, resident, date)
      const reasonDef = feedbackReasons.find((x) => x.id === reason)
      const category = reasonDef?.report ? reportCategories.find((c) => c.id === reasonDef.report) : null
      return out({
        residentId: resident.id,
        residentName: resident.name,
        purok: resident.purok,
        date,
        runId: run?.id ?? null,
        // The chosen route, else the route of the trip the answer is about.
        routeId: links.routeId ?? run?.routeId ?? null,
        willDispose,
        truckPassed,
        disposed,
        reason,
        reasonText,
        report: category
          ? {
              residentId: resident.id,
              residentName: resident.name,
              residentPhone: resident.phone,
              category: category.id,
              categoryLabel: category.label,
              location: resident.address || resident.purok,
              description: `Pickup feedback (${date}): ${reasonDef.label}.${reasonText ? ` ${reasonText}` : ''}`.slice(0, 250),
              photo: null,
              smsUpdates: false,
              ...links,
              runId: run?.id ?? links.runId,
            }
          : null,
      })
    }

    case 'report/update': {
      const report = state.reports.find((r) => r.id === p.id)
      if (!report) fail('That report does not exist.', 404)
      const status = p.status ? oneOf(p.status, ['submitted', 'in-progress', 'resolved'], 'Status') : undefined
      const adminResponse = p.adminResponse === undefined ? undefined : p.adminResponse ? str(p.adminResponse, 'Response', { max: 400 }) : null
      if ((status ?? report.status) === 'resolved' && !(adminResponse ?? report.adminResponse))
        fail('Write a response before marking the report resolved.')
      const labels = { submitted: 'Submitted', 'in-progress': 'Reviewing', resolved: 'Resolved' }
      effects.push({ type: 'emailReportUpdate', reportId: report.id })
      return out({ id: p.id, ...(status ? { status, statusLabel: labels[status] } : {}), ...(adminResponse !== undefined ? { adminResponse } : {}) })
    }

    // ---------- Residents ----------
    case 'resident/assignRoute': {
      const resident = state.residents.find((r) => r.id === p.residentId)
      if (!resident) fail('That resident does not exist.', 404)
      return out({ residentId: resident.id, routeId: chosenRoute(state, p.routeId) })
    }
    case 'resident/setPassword': {
      // The office sets a new password for a resident who forgot theirs (no
      // email reset yet). Only the account changes: the password never goes
      // into the saved data, and the resident's other sessions end.
      const resident = state.residents.find((r) => r.id === p.residentId)
      if (!resident) fail('That resident does not exist.', 404)
      const problem = passwordProblem(p.password)
      if (problem) fail(problem)
      effects.push({ type: 'setResidentPassword', residentId: resident.id, password: p.password })
      return out({ residentId: resident.id })
    }
    case 'resident/update': {
      if (p.id !== user.refId) fail('You can only edit your own profile.', 403)
      const patchIn = p.patch ?? {}
      const patch = {}
      if ('name' in patchIn) {
        patch.name = str(patchIn.name, 'Full name', { min: 3, max: 60 }).replace(/\s+/g, ' ')
        if (patch.name.split(' ').length < 2) fail('Enter your first and last name.')
      }
      if ('phone' in patchIn) {
        patch.phone = phone(patchIn.phone)
        effects.push({ type: 'updateResidentAccount', residentId: user.refId, fields: { phone: patch.phone } })
      }
      if ('email' in patchIn) {
        patch.email = email(patchIn.email)
        effects.push({ type: 'updateResidentAccount', residentId: user.refId, fields: { email: patch.email || null } })
      }
      if ('address' in patchIn) patch.address = str(patchIn.address, 'Address', { min: 3, max: 120 })
      if ('purok' in patchIn) patch.purok = oneOf(patchIn.purok, barangay.puroks, 'Purok')
      // The resident picks one of the routes the office set up (or clears it).
      if ('routeId' in patchIn) patch.routeId = chosenRoute(state, patchIn.routeId)
      if ('photo' in patchIn) patch.photo = profilePhoto(patchIn.photo, state.residents.find((r) => r.id === user.refId)?.photo ?? null)
      if ('prefs' in patchIn) {
        const prefs = patchIn.prefs ?? {}
        patch.prefs = Object.fromEntries(['email', 'push', 'scheduleReminders', 'truckNearby'].map((k) => [k, Boolean(prefs[k])]))
      }
      return out({ id: user.refId, patch })
    }

    // ---------- Notifications ----------
    case 'notification/markRead':
      return out({ id: String(p.id ?? ''), userKey: userKeyOf(user) })
    case 'notification/markAllRead':
      return out({
        ...(Array.isArray(p.ids) ? { ids: p.ids.map(String) } : { audience: user.role === 'resident' ? 'resident' : user.role }),
        userKey: userKeyOf(user),
      })
    case 'broadcast/add': {
      // Recipients: everyone, one purok, or one route's residents ('route:RT-02').
      let zone
      let routeId = null
      if (typeof p.zone === 'string' && p.zone.startsWith('route:')) {
        const route = routeById(state, p.zone.slice(6))
        if (!route) fail('That route does not exist.', 404)
        routeId = route.id
        zone = route.name
      } else zone = oneOf(p.zone, ['All Puroks', ...barangay.puroks], 'Recipient zone')
      const wantsEmail = Array.isArray(p.channels) && p.channels.includes('Email')
      const payload = {
        zone,
        ...(routeId ? { routeId } : {}),
        subject: str(p.subject, 'Subject', { min: 4, max: 80 }),
        message: str(p.message, 'Message', { min: 10, max: 300 }),
        channels: wantsEmail ? ['App', 'Email'] : ['App'],
      }
      if (wantsEmail) effects.push({ type: 'emailBroadcast', routeId })
      return out(payload)
    }

    // ---------- Settings & demo truck ----------
    case 'settings/update': {
      const patch = {}
      // Optional: empty means no barangay name is shown.
      if ('barangayName' in p) {
        const name = typeof p.barangayName === 'string' ? p.barangayName.trim() : ''
        if (name && (name.length < 3 || name.length > 60)) fail('Barangay name must be 3 to 60 characters, or empty.')
        patch.barangayName = name
      }
      if ('completionTarget' in p) patch.completionTarget = int(p.completionTarget, 'Completion target', 50, 100)
      if ('simulationIntervalMs' in p) patch.simulationIntervalMs = Number(oneOf(Number(p.simulationIntervalMs), [1000, 2000, 5000], 'Update interval'))
      if ('autoProximityAlerts' in p) patch.autoProximityAlerts = Boolean(p.autoProximityAlerts)
      if ('proximityRadiusM' in p) patch.proximityRadiusM = int(p.proximityRadiusM, 'Alert distance', MIN_PROXIMITY_M, MAX_PROXIMITY_M)
      if ('autoScheduleReminders' in p) patch.autoScheduleReminders = Boolean(p.autoScheduleReminders)
      if ('autoPickupCheck' in p) patch.autoPickupCheck = Boolean(p.autoPickupCheck)
      // Where maps open (Settings → General → Map Centre). Empty (null) until verified coordinates are entered.
      if ('mapCenter' in p) patch.mapCenter = p.mapCenter === null || p.mapCenter === '' ? null : coordinates(p.mapCenter)
      // Optional; empty means "not set" and the Driver app says so.
      if ('officePhone' in p) {
        const raw = typeof p.officePhone === 'string' ? p.officePhone.trim() : ''
        if (raw && !/^\+?[\d\s()-]{7,20}$/.test(raw)) fail('Office phone may only contain digits, spaces, ( ) - and +.')
        patch.officePhone = raw
      }
      return out(patch)
    }
    case 'sim/start':
    case 'sim/pause':
    case 'sim/resume':
    case 'sim/stop':
    case 'sim/reset': {
      // Each truck has its own simulated GPS; a driver controls only their own.
      const truck = truckFor(p.truckId)
      return out(action.type === 'sim/start' ? { truckId: truck.id, force: Boolean(p.force) } : { truckId: truck.id })
    }

    default:
      return fail('Unknown action.')
  }
}
