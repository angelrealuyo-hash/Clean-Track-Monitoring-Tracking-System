// Phase C: every truck's simulated position at once (Live Tracking map,
// Dashboard "Fleet Today"). Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInitialData } from '../src/store/initialData.js'
import { dataReducer } from '../src/store/dataReducer.js'
import { fleetPositions } from '../src/tracking/useFleetTracking.js'
import { SIMULATION_LABEL } from '../src/services/trackingSimulation.js'

test('each truck with a route is simulated independently; trucks without a route are left out', () => {
  let s = createInitialData()
  s = dataReducer(s, { type: 'truck/add', payload: { id: 'TRK-02', plateNumber: 'X 2', type: 'Mini Compactor', capacityTons: 5, fuel: 'Diesel', status: 'active' } })
  s = dataReducer(s, { type: 'truck/add', payload: { id: 'TRK-03', plateNumber: 'X 3', type: 'Mini Compactor', capacityTons: 5, fuel: 'Diesel', status: 'active' } })
  s = dataReducer(s, { type: 'route/add', payload: { name: 'Test Route Two', depot: [14.6, 120.98] } })
  s = dataReducer(s, { type: 'route/addStop', payload: { afterId: s.routes[1].stops[0].id, name: 'Corner', purok: 'Purok 1', households: 10, coords: [14.61, 120.99] } })
  s = dataReducer(s, { type: 'truck/assignRoute', payload: { id: 'TRK-02', routeId: 'RT-02' } })

  s = dataReducer(s, { type: 'sim/start', payload: { truckId: 'TRK-02' } })
  const startedAt = Date.parse(s.sessions['TRK-02'].simulation.startedAt)
  const fleet = fleetPositions(s, startedAt + 3000)
  assert.deepEqual(fleet.map((f) => f.truck.id), ['TRK-01', 'TRK-02'], 'TRK-03 has no route: not on the map')
  const [one, two] = fleet
  assert.equal(one.state.status, 'idle')
  assert.equal(two.state.status, 'running')
  assert.equal(two.route.id, 'RT-02')
  assert.ok(two.state.position && one.state.position, 'both have a (simulated) position')
  assert.notDeepEqual(two.state.position, one.state.position)
  assert.equal(one.progress.total, 8)
  assert.equal(two.progress.total, 1)
  assert.match(SIMULATION_LABEL, /SIMULATED GPS — DEMO MODE/)
})
