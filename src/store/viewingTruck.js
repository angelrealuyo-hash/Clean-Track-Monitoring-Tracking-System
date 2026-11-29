// The office's truck-specific screens (Live Tracking, Collection Monitoring,
// Routes & Schedules, Collector's Management) show the truck chosen in the top
// bar ("Viewing"). They send their actions without naming a truck, so the
// viewing truck is added here before the action goes to the server (which
// checks it again). Used by src/store/DataProvider.jsx.
// Actions about "the truck on screen": the office's screens send them without
// a truck, so the viewing truck is added here (the server checks it again).
const TRUCK_ACTIONS = new Set([
  'run/start', 'run/end', 'collection/mark', 'collection/clear', 'collection/clearAll',
  'sim/start', 'sim/pause', 'sim/resume', 'sim/stop', 'sim/reset', 'truck/assignDriver', 'driver/add', 'crew/add',
])
export function forViewingTruck(action, data) {
  const truck = data?.truck
  if (!truck) return action
  const p = action.payload ?? {}
  if (TRUCK_ACTIONS.has(action.type) && p.truckId === undefined) return { ...action, payload: { ...p, truckId: truck.id } }
  // Shift changes from a truck's roster screen place the person on that truck.
  if ((action.type === 'driver/update' || action.type === 'crew/update') && p.patch && ('shift' in p.patch || 'active' in p.patch || 'status' in p.patch) && p.patch.truckId === undefined) {
    const person = action.type === 'driver/update' ? data.drivers.find((d) => d.id === p.id) : (data.crew ?? []).find((c) => c.id === p.id)
    if (person && person.truckId !== truck.id && ('shift' in p.patch ? p.patch.shift : person.shift)) return { ...action, payload: { ...p, patch: { ...p.patch, truckId: truck.id } } }
  }
  if (action.type === 'route/update' && p.routeId === undefined && data.route?.id) return { ...action, payload: { ...p, routeId: data.route.id } }
  return action
}

