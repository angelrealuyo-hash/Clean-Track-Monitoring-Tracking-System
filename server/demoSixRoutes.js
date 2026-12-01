// SIX-ROUTE DEMO FIXTURE (simulated data, NOT barangay records).
//
// Turns a NEW, freshly seeded demo database (one demo route RT-01 with truck
// TRK-01) into the six-route layout Barangay Hagonoy described: six routes,
// each with its own truck and a driver on duty. Every change goes through the
// normal admin actions (server/policy.js), so the same rules apply as in the
// Admin website: one truck per route, drivers on that truck's roster, schedules
// on an existing route, no clashing schedules, and so on.
//
// What is confirmed and what is not (see README "Barangay Hagonoy collection model"):
//   - CONFIRMED: there are six routes, each with its own truck and driver; two
//     of them are called M.L.Q. and Capistrano, and both collect before
//     5:00 AM and at 8:00 PM.
//   - NOT CONFIRMED, so marked as demo below: the other four route names
//     ("Route 4 (name to confirm)" ...), every route's collection DAYS, the
//     exact start of the before-5:00 AM collection, whether 8:00 PM is a start
//     time, truck plates, driver names and numbers, pickup points.
//   - M.L.Q. and Capistrano get their two collections with the demo days
//     Monday, Wednesday and Friday (the same placeholder days as the demo route
//     RT-01) and labels that say "demo days". The before-5:00 AM collection
//     uses 04:00-05:00 AM as a stand-in window. The other four routes get NO
//     schedule (a route without an active schedule has no collection days).
//   - The new routes get only the demo depot (start/end) point: no pickup
//     points are invented. RT-01 keeps its placeholder "Demo Stop" points and
//     simulated map coordinates (coordinatesVerified: false).
//   - The demo resident chooses RT-01 themselves (a resident action), because
//     residents decide their own route.
//
// Refused unless every check passes: not production; the data is the untouched
// fresh seed (only RT-01 and TRK-01, no trips); and on PostgreSQL only when the
// caller says the database is disposable (the automated tests). There is no
// command that runs this against Supabase.
import { isProduction } from './security.js'

export const DEMO_DAYS = ['Monday', 'Wednesday', 'Friday']

export const SIX_ROUTE_DEMO = Object.freeze({
  routes: [
    {
      name: 'M.L.Q.',
      schedules: [
        { label: 'Before 5:00 AM (demo days)', days: DEMO_DAYS, startTime: '04:00 AM', endTime: '05:00 AM', active: true },
        { label: '8:00 PM (demo days)', days: DEMO_DAYS, startTime: '08:00 PM', endTime: null, active: true },
      ],
    },
    {
      name: 'Capistrano',
      schedules: [
        { label: 'Before 5:00 AM (demo days)', days: DEMO_DAYS, startTime: '04:00 AM', endTime: '05:00 AM', active: true },
        { label: '8:00 PM (demo days)', days: DEMO_DAYS, startTime: '08:00 PM', endTime: null, active: true },
      ],
    },
    { name: 'Route 4 (name to confirm)', schedules: [] },
    { name: 'Route 5 (name to confirm)', schedules: [] },
    { name: 'Route 6 (name to confirm)', schedules: [] },
  ],
  // One truck and one demo driver (no sign-in account) per new route, in route order.
  trucks: ['TRK-02', 'TRK-03', 'TRK-04', 'TRK-05', 'TRK-06'].map((id, i) => ({
    id,
    plateNumber: `DEMO ${String(i + 2).padStart(3, '0')}`,
    type: 'Mini Compactor',
    model: '',
    capacityTons: 4,
    fuel: 'Diesel Euro-4',
    status: 'active',
    driver: { name: `Demo Driver ${i + 2}`, phone: `0917 555 01${String(50 + i)}`, license: 'Professional (demo)' },
  })),
})

const ADMIN = Object.freeze({ role: 'admin', refId: 'ADMIN', name: 'Barangay office (demo setup)' })

/** Why the six-route demo may not be built on this service's data, or null. */
export function sixRouteRefusal(state, { dialect, disposable = false } = {}) {
  if (isProduction()) return 'refused in production.'
  if (dialect === 'postgres' && !disposable) return 'refused on PostgreSQL (only disposable test databases may use the six-route demo).'
  const routes = state.routes ?? []
  const trucks = state.trucks ?? []
  if (routes.length !== 1 || routes[0].id !== 'RT-01' || trucks.length !== 1 || trucks[0].id !== 'TRK-01' || (state.runs ?? []).length)
    return 'refused: the six-route demo is only built on a new, freshly seeded demo database (one demo route, one truck, no trips).'
  return null
}

/**
 * Builds the six-route demo through the normal admin actions.
 * @param service  createService(...) result
 * @param options  { dialect, disposable }
 * @returns {Promise<{ routes: number, trucks: number, schedules: number }>}
 */
export async function applySixRouteDemo(service, options = {}) {
  const problem = sixRouteRefusal(service.state, options)
  if (problem) throw new Error(`six-route demo: ${problem}`)
  const run = (user, type, payload) => service.perform(user, { type, payload })
  const added = []
  for (const r of SIX_ROUTE_DEMO.routes) {
    await run(ADMIN, 'route/add', { name: r.name })
    const route = service.state.routes.find((x) => x.name === r.name)
    added.push(route.id)
    for (const s of r.schedules) await run(ADMIN, 'route/addSchedule', { routeId: route.id, ...s })
  }
  for (const [i, t] of SIX_ROUTE_DEMO.trucks.entries()) {
    const { driver, ...truck } = t
    await run(ADMIN, 'truck/add', truck)
    await run(ADMIN, 'truck/assignRoute', { id: t.id, routeId: added[i] })
    await run(ADMIN, 'driver/add', { ...driver, shift: 'morning', truckId: t.id, status: 'standby' })
    const d = service.state.drivers.find((x) => x.name === driver.name)
    await run(ADMIN, 'truck/assignDriver', { truckId: t.id, driverId: d.id })
  }
  // The demo resident picks the demo route (residents choose their own route).
  const resident = service.state.residents.find((r) => r.id === 'RES-402')
  if (resident) await run({ role: 'resident', refId: resident.id, name: resident.name }, 'resident/update', { id: resident.id, patch: { routeId: 'RT-01' } })
  const s = service.state
  return { routes: s.routes.length, trucks: s.trucks.length, schedules: s.routes.reduce((n, r) => n + (r.schedules?.length ?? 0), 0) }
}
