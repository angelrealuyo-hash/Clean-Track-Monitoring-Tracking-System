// AUTOMATIC "TRUCK IS NEAR" ALERTS (pure functions, shared by the server and tests).
//
// WHO: the truck's NEXT collection stop (the next pickup point on its route
//      that is not recorded yet in this trip). Its purok is the collection
//      area. The residents told are those served by the truck's route (chose
//      it, or have not chosen a route yet and live in a purok it collects
//      from: fleet.js residentRouteId) who live in that purok. A resident is
//      linked to a purok and a route, never to one stop, so the area is the
//      stop's purok.
// WHEN: the truck's position is within the alert distance (default 500 m) of
//      that stop. The position is the SIMULATED GPS (trackingSimulation.js);
//      there is no GPS device, and the messages say so.
// ONCE: one alert per trip (collection run) per area. A new trip starts again.
import { isCollectionStop } from './trackingSimulation.js'
import { isOutOfService } from '../data/truck.js'
import { residentRouteId } from '../store/fleet.js'

export const DEFAULT_PROXIMITY_M = 500
export const MIN_PROXIMITY_M = 100
export const MAX_PROXIMITY_M = 2000

/** The alert distance in metres from settings (older data without it: 500 m). */
export function proximityRadius(settings) {
  const m = Number(settings?.proximityRadiusM)
  return Number.isFinite(m) && m >= MIN_PROXIMITY_M && m <= MAX_PROXIMITY_M ? m : DEFAULT_PROXIMITY_M
}

/** A usable latitude/longitude pair (0,0 is treated as "no location"). */
export function validLatLng(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)
}

/** Great-circle distance in metres between two { lat, lng } points (haversine). */
export function distanceM(a, b) {
  const R = 6371008.8 // mean Earth radius (m)
  const rad = (d) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * The truck's next collection stop: from the stop it is driving to (or waiting
 * at), the first pickup point not recorded yet (collected or missed) in this
 * trip. Depots never count. null when there is none.
 */
export function nextCollectionStop(route, sim, results = {}) {
  const stops = route?.stops ?? []
  const from = sim?.waitingAt ? stops.findIndex((s) => s.id === sim.waitingAt) : (sim?.legIndex ?? -1) + 1
  if (from < 1) return null
  for (let i = from; i < stops.length; i++) {
    const s = stops[i]
    if (isCollectionStop(s) && !results[s.id]) return s
  }
  return null
}

/** The event id of one alert: one per trip and collection area. */
export const proximityEventId = (runId, purok) => `${runId}:${purok}`
/** Key of the residents' in-app message, and of the office's record of the alert. */
export const residentAlertKey = (runId, purok) => `near:${proximityEventId(runId, purok)}`
export const officeAlertKey = (runId, purok) => `near-office:${proximityEventId(runId, purok)}`
/** The event id behind an office alert record (null for other notifications). */
export const eventIdOfOfficeAlert = (n) => (typeof n?.key === 'string' && n.key.startsWith('near-office:') ? n.key.slice('near-office:'.length) : null)

/**
 * Residents to tell about the truck nearing `purok` on `routeId`: served by
 * that route and living in that purok, who did not turn the alert off.
 */
export function proximityRecipients(state, routeId, purok) {
  return (state.residents ?? []).filter((r) => r.purok === purok && residentRouteId(state, r) === routeId && r.prefs?.truckNearby !== false)
}

/**
 * Should this truck's alert go out now? Returns
 *   { send: true, stop, purok, distanceM, run, eventId }  or
 *   { send: false, reason }  (reason in plain words, for tests and logs).
 *
 * @param {object} p.state    the data store
 * @param {object} p.truck    the truck
 * @param {object} p.route    its route (current stops and order)
 * @param {object} p.sim      computeSimulation() result for the truck
 * @param {object|null} p.run the truck's ACTIVE run (collection session) or null
 * @param {string} p.today    Manila date 'YYYY-MM-DD'
 */
export function checkProximity({ state, truck, route, sim, run, today }) {
  if (state.settings?.autoProximityAlerts === false) return { send: false, reason: 'alerts are turned off' }
  if (!truck || isOutOfService(truck.status)) return { send: false, reason: 'truck is not in service' }
  if (!run) return { send: false, reason: 'no active collection session' }
  if (run.date !== today) return { send: false, reason: 'the open session is from an earlier day' }
  if (!route || run.routeId !== route.id) return { send: false, reason: 'the session is for another route' }
  if (sim?.status !== 'running') return { send: false, reason: `the simulated truck is ${sim?.status ?? 'unavailable'}` }
  if (!validLatLng(sim.position?.lat, sim.position?.lng)) return { send: false, reason: 'no valid truck location' }
  const stop = nextCollectionStop(route, sim, run.results)
  if (!stop) return { send: false, reason: 'no collection stop left' }
  const [lat, lng] = Array.isArray(stop.coords) ? stop.coords : []
  if (!validLatLng(lat, lng)) return { send: false, reason: `stop ${stop.name} has no valid coordinates` }
  const d = distanceM(sim.position, { lat, lng })
  const radius = proximityRadius(state.settings)
  if (d > radius) return { send: false, reason: `${Math.round(d)} m from ${stop.name} (alert at ${radius} m)` }
  return { send: true, stop, purok: stop.purok, distanceM: Math.round(d), run, eventId: proximityEventId(run.id, stop.purok) }
}
