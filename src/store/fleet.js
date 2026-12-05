// Several garbage trucks, each operating independently (shared by the screens
// and the server).
//
// The data keeps:
//   trucks:   every registered truck { id, ..., routeId, driverId, status }
//   routes:   every collection route { id, name, ..., stops }
//   sessions: { [truckId]: { simulation, activeRunId } }   one per truck
//
// One purok, one truck: a purok's pickup points are on one route only, and a
// route belongs to at most one truck, so every purok has at most one truck.
//
// Older screens read ONE truck as `truck`, `route`, `simulation` and
// `activeRunId`. withLegacy() fills those in from the data above for the
// "focus" truck: a driver's own truck, the truck serving a resident's purok,
// or (admin) the first truck that has a route. They are derived, never saved.
import { IDLE_CONTROL, isCollectionStop } from '../services/trackingSimulation.js'
import { WEEK_DAYS, dayOfDate } from '../data/schedule.js'
import { manilaMoment, to24h } from '../utils/format.js'

export const IDLE_SESSION = Object.freeze({ simulation: IDLE_CONTROL, activeRunId: null })

export const trucksOf = (state) => state.trucks ?? []
export const routesOf = (state) => state.routes ?? []
export const truckById = (state, id) => trucksOf(state).find((t) => t.id === id) ?? null
export const routeById = (state, id) => (id ? routesOf(state).find((r) => r.id === id) ?? null : null)
export const routeOfTruck = (state, truckId) => routeById(state, truckById(state, truckId)?.routeId)
export const truckOfRoute = (state, routeId) => (routeId ? trucksOf(state).find((t) => t.routeId === routeId) ?? null : null)
export const sessionOf = (state, truckId) => state.sessions?.[truckId] ?? IDLE_SESSION
export const simulationOf = (state, truckId) => sessionOf(state, truckId).simulation ?? IDLE_CONTROL
export const activeRunIdOf = (state, truckId) => sessionOf(state, truckId).activeRunId ?? null
export const isMoving = (control) => control?.status === 'running' || control?.status === 'paused'

/** The route a stop is on (stop ids are unique across routes). */
export const routeOfStop = (state, stopId) => routesOf(state).find((r) => r.stops.some((s) => s.id === stopId)) ?? null
export const truckOfStop = (state, stopId) => truckOfRoute(state, routeOfStop(state, stopId)?.id)

/** First truck that has a route, else the first truck. The default for older callers. */
export function primaryTruckId(state) {
  const trucks = trucksOf(state)
  return (trucks.find((t) => t.routeId && routeById(state, t.routeId)) ?? trucks[0])?.id ?? null
}

/** The truck this driver is driving (driver on duty). */
export const truckOfDriver = (state, driverId) => trucksOf(state).find((t) => t.driverId === driverId) ?? null

/** The truck whose roster this driver is on (may not be on duty). */
export const rosterTruckOfDriver = (state, driverId) => truckById(state, (state.drivers ?? []).find((d) => d.id === driverId)?.truckId)

/** Routes with a pickup point in this purok (depots do not count). */
export const routesForPurok = (state, purok) => routesOf(state).filter((r) => r.stops.some((s) => isCollectionStop(s) && s.purok === purok))

/** The truck serving this purok (one purok, one truck), or null. */
export function truckForPurok(state, purok) {
  for (const r of routesForPurok(state, purok)) {
    const t = truckOfRoute(state, r.id)
    if (t) return t
  }
  return null
}

// ---------- Route schedules (migration 010) ----------
// Each route has its own collection schedules: { id, label, days, startTime,
// endTime, active }. A route may collect more than once a day (e.g. early
// morning and evening). Times are 12-hour Manila time ('04:00 AM').

export const schedulesOf = (route) => route?.schedules ?? []

/** A schedule and the route it belongs to: { schedule, route } or null. */
export function findSchedule(state, scheduleId) {
  for (const route of routesOf(state)) {
    const schedule = schedulesOf(route).find((x) => x.id === scheduleId)
    if (schedule) return { schedule, route }
  }
  return null
}

/** Minutes after midnight of a '04:00 AM' time (for ordering). */
export const minutesOf = (time12) => {
  const [h, m] = (to24h(time12) || '00:00').split(':').map(Number)
  return h * 60 + m
}

/** Active schedules of a route on a Manila calendar date, earliest first. */
export function schedulesOnDate(route, iso) {
  const day = dayOfDate(iso)
  return schedulesOf(route)
    .filter((x) => x.active !== false && x.days.includes(day))
    .sort((a, b) => minutesOf(a.startTime) - minutesOf(b.startTime))
}

/** The moment (ms) a schedule starts on a Manila date, e.g. 04:00 AM on '2026-12-02'. */
export const scheduleStartMoment = (schedule, iso) => manilaMoment(iso, to24h(schedule.startTime))

/** Weekday names in calendar order, without duplicates. */
export const orderDays = (days) => WEEK_DAYS.filter((d) => days.includes(d))

/** '04:00 AM - 06:00 AM', or 'From 08:00 PM' when only the start is known. */
export const windowOf = (x) => (x.endTime ? `${x.startTime} - ${x.endTime}` : `From ${x.startTime}`)

// A route's collections on a Manila date: its own ACTIVE schedules only. A
// route without an active schedule has no collection days or times (there is
// no barangay-wide fallback schedule).
// Returns [{ scheduleId, label, startTime, endTime, window }], earliest first.
export function collectionsOn(state, route, iso) {
  if (!route) return []
  return schedulesOnDate(route, iso).map((x) => ({ scheduleId: x.id, label: x.label ?? '', startTime: x.startTime, endTime: x.endTime ?? null, window: windowOf(x) }))
}
export const isRouteCollectionDate = (state, route, iso) => collectionsOn(state, route, iso).length > 0
export const usesOwnSchedules = (route) => schedulesOf(route).length > 0

/** The route's collection days in calendar order (active schedules only; none = []). */
export function routeDays(route) {
  return orderDays([...new Set(schedulesOf(route).filter((x) => x.active !== false).flatMap((x) => x.days))])
}
/** True when the route has no active schedule, so no collection days or times. */
export const hasNoSchedule = (route) => routeDays(route).length === 0

/** 'Monday, Wednesday and Friday' */
export function daysLabel(days) {
  if (!days.length) return 'no collection days set'
  return days.length === 1 ? days[0] : `${days.slice(0, -1).join(', ')} and ${days.at(-1)}`
}
export const routeDaysLabel = (route) => daysLabel(routeDays(route))

/** Does any route collect on this Manila date? (for barangay-wide suspensions) */
export const anyRouteCollects = (state, iso) => routesOf(state).some((r) => isRouteCollectionDate(state, r, iso))

// ---------- Residents and their route ----------
/** The route a resident chose (null = not chosen yet; never guessed). */
export const routeOfResident = (state, resident) => routeById(state, resident?.routeId)
export const residentsOfRoute = (state, routeId) => (state.residents ?? []).filter((r) => r.routeId === routeId)

/**
 * The truck serving a resident: the truck of the route they chose. A resident
 * who has not chosen a route yet keeps the earlier rule (the truck whose route
 * has pickup points in their purok).
 */
export function truckForResident(state, resident) {
  if (!resident) return null
  if (resident.routeId) return truckOfRoute(state, resident.routeId)
  return truckForPurok(state, resident.purok)
}

/**
 * The route whose messages a resident receives: the route they chose; not
 * chosen yet, the route of the truck serving their purok. null = none.
 */
export function residentRouteId(state, resident) {
  if (!resident) return null
  if (resident.routeId) return resident.routeId
  return truckForPurok(state, resident.purok)?.routeId ?? null
}

/**
 * The residents a route serves, counted the same way its messages are sent
 * (residentRouteId): those who chose it, plus those who have not chosen a route
 * yet but live in a purok it collects from.
 * Returns { all, chose, byPurok } (arrays of residents).
 */
export function residentsServedBy(state, routeId) {
  const all = routeId ? (state.residents ?? []).filter((r) => residentRouteId(state, r) === routeId) : []
  const chose = all.filter((r) => r.routeId === routeId)
  return { all, chose, byPurok: all.filter((r) => r.routeId !== routeId) }
}

/** Days in a short form: 'Daily', 'Weekdays', or 'Mon, Wed, Fri'. */
export function shortDaysLabel(days) {
  const ordered = orderDays(days)
  if (ordered.length === 7) return 'Daily'
  if (ordered.length === 5 && !ordered.includes('Saturday') && !ordered.includes('Sunday')) return 'Weekdays'
  return ordered.map((d) => d.slice(0, 3)).join(', ')
}

/**
 * The route's active schedules, one line each, earliest first:
 * ['Daily · 08:00 AM - 01:00 PM', 'Mon, Wed, Fri · From 12:00 PM']. None = [].
 */
export function scheduleLines(route) {
  return schedulesOf(route)
    .filter((x) => x.active !== false)
    .sort((a, b) => minutesOf(a.startTime) - minutesOf(b.startTime))
    .map((x) => `${shortDaysLabel(x.days)} · ${windowOf(x)}`)
}

/** Earliest start time among the route's active schedules ('04:00 AM'), or null. */
export function firstStartTime(route) {
  const times = schedulesOf(route).filter((x) => x.active !== false).map((x) => x.startTime)
  return times.sort((a, b) => minutesOf(a) - minutesOf(b))[0] ?? null
}

/** Everything recorded for one route (office views and future route screens). */
export function routeRecords(state, routeId) {
  return {
    residents: residentsOfRoute(state, routeId),
    runs: (state.runs ?? []).filter((r) => r.routeId === routeId),
    notifications: (state.notifications ?? []).filter((n) => n.routeId === routeId),
    reports: (state.reports ?? []).filter((r) => r.routeId === routeId),
    feedback: (state.collectionFeedback ?? []).filter((f) => f.routeId === routeId),
  }
}

/** Which other route already has pickup points in this purok (null = none). */
export function purokTakenBy(state, purok, routeId) {
  return routesForPurok(state, purok).find((r) => r.id !== routeId) ?? null
}

/** Run currently open for a truck, else that truck's latest run today. */
export function currentRunOf(state, truckId, today) {
  const runs = state.runs ?? []
  const activeId = activeRunIdOf(state, truckId)
  const active = activeId && runs.find((r) => r.id === activeId)
  if (active) return active
  return runs.find((r) => r.date === today && r.truckId === truckId) ?? null
}

export const anyRouteActive = (state) => trucksOf(state).some((t) => activeRunIdOf(state, t.id))

/** Updates one truck's session. */
export function withSession(state, truckId, fn) {
  const current = sessionOf(state, truckId)
  return { ...state, sessions: { ...(state.sessions ?? {}), [truckId]: { ...IDLE_SESSION, ...current, ...fn(current) } } }
}

export function updateTruck(state, truckId, fn) {
  return { ...state, trucks: trucksOf(state).map((t) => (t.id === truckId ? fn(t) : t)) }
}

export function updateRoute(state, routeId, fn) {
  return { ...state, routes: routesOf(state).map((r) => (r.id === routeId ? fn(r) : r)) }
}

// Shown in place of a route for a truck that has none, so older screens
// still have stops to read (none) instead of failing.
const NO_ROUTE = Object.freeze({ id: null, name: 'No route assigned', shortName: '', startTime: '', coordinatesVerified: false, stops: [] })

/**
 * Adds the single-truck fields older screens read, for the focus truck.
 * Returns a new object; the multi-truck data is not changed.
 */
export function withLegacy(state, focusTruckId = state.focusTruckId) {
  const trucks = trucksOf(state)
  const focus = trucks.find((t) => t.id === focusTruckId) ?? truckById(state, primaryTruckId(state))
  const route = (focus && routeById(state, focus.routeId)) ?? (focus ? NO_ROUTE : routesOf(state)[0] ?? NO_ROUTE)
  const session = focus ? sessionOf(state, focus.id) : IDLE_SESSION
  return {
    ...state,
    truck: focus,
    reserveTrucks: trucks.filter((t) => t !== focus),
    route: { ...route, truckId: focus?.id ?? null, driverId: focus?.driverId ?? null },
    simulation: session.simulation ?? IDLE_CONTROL,
    activeRunId: session.activeRunId ?? null,
  }
}

/** Removes the derived single-truck fields (used before saving / comparing). */
export function withoutLegacy(state) {
  const { truck: _t, reserveTrucks: _r, route: _ro, simulation: _s, activeRunId: _a, focusTruckId: _f, ...rest } = state
  return rest
}
