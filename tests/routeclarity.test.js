// Routes & Schedules and broadcast clarity: route messages reach the resident's
// screens, residents served by a route are counted like its messages, and the
// route panel's schedule summary. Names below are TEST FIXTURES.
// Run with: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { notificationsForResident } from '../src/store/selectors.js'
import { residentsServedBy, scheduleLines, shortDaysLabel, firstStartTime } from '../src/store/fleet.js'

const routeMsg = { id: 'N1', audience: 'resident', title: 'Truck late', zone: 'Route A', routeId: 'RT-A', kind: 'advisory' }
const purokMsg = { id: 'N2', audience: 'resident', title: 'Clean-up drive', zone: 'Purok 1', kind: 'advisory' }

test('a route broadcast stays on the resident screens (they filter their own data again)', () => {
  const resident = { id: 'R1', purok: 'Purok 1', routeId: 'RT-A', prefs: {} }
  // The server builds the resident's data with their route...
  assert.deepEqual(notificationsForResident([routeMsg, purokMsg], resident, 'RT-A').map((n) => n.id), ['N1', 'N2'])
  // ...and the resident's screens filter it again without one: the route message must stay.
  assert.deepEqual(notificationsForResident([routeMsg, purokMsg], resident).map((n) => n.id), ['N1', 'N2'])
  // Another route's residents never get it.
  assert.deepEqual(notificationsForResident([routeMsg], { ...resident, routeId: 'RT-B' }, 'RT-B'), [])
})

const stop = (purok, households = 10) => ({ id: `S-${purok}-${households}`, name: purok, purok, households, coords: [0, 0] })
const depot = { id: 'D', name: 'Depot', purok: 'Depot', households: 0, coords: [0, 0] }
const state = {
  routes: [
    { id: 'RT-A', name: 'Route A', stops: [depot, stop('Purok 1'), depot] },
    { id: 'RT-B', name: 'Route B', stops: [depot, stop('Purok 2'), depot] },
  ],
  trucks: [
    { id: 'T1', routeId: 'RT-A' },
    { id: 'T2', routeId: 'RT-B' },
  ],
  residents: [
    { id: 'R1', purok: 'Purok 1', routeId: 'RT-A' }, // chose RT-A
    { id: 'R2', purok: 'Purok 1', routeId: null }, // not chosen, lives in RT-A's purok
    { id: 'R3', purok: 'Purok 1', routeId: 'RT-B' }, // chose another route
    { id: 'R4', purok: 'Purok 5', routeId: null }, // no route serves Purok 5
  ],
}

test('residents served by a route: those who chose it plus those matched by purok (like its messages)', () => {
  const a = residentsServedBy(state, 'RT-A')
  assert.deepEqual(a.all.map((r) => r.id), ['R1', 'R2'])
  assert.deepEqual(a.chose.map((r) => r.id), ['R1'])
  assert.deepEqual(a.byPurok.map((r) => r.id), ['R2'])
  assert.deepEqual(residentsServedBy(state, 'RT-B').all.map((r) => r.id), ['R3'])
  assert.deepEqual(residentsServedBy(state, null).all, [])
})

test('route panel schedule summary: one line per active schedule, earliest first', () => {
  const route = {
    schedules: [
      { id: 'A', days: ['Monday', 'Wednesday', 'Friday'], startTime: '12:00 PM', endTime: null, active: true },
      { id: 'B', days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], startTime: '08:00 AM', endTime: '01:00 PM', active: true },
      { id: 'C', days: ['Sunday'], startTime: '04:00 AM', endTime: null, active: false },
    ],
  }
  assert.deepEqual(scheduleLines(route), ['Daily · 08:00 AM - 01:00 PM', 'Mon, Wed, Fri · From 12:00 PM'])
  assert.equal(firstStartTime(route), '08:00 AM')
  assert.deepEqual(scheduleLines({ schedules: [] }), [])
  assert.equal(firstStartTime({}), null)
  assert.equal(shortDaysLabel(['Friday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday']), 'Weekdays')
})
