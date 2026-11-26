// Every truck's SIMULATED position at once (Live Tracking map, Dashboard).
// Each truck is calculated from its own route, demo GPS controls and current
// run's stop records, exactly as the single-truck tracker does, so all views
// agree. One timer refreshes the clock while any truck is moving.
import { useEffect, useMemo, useState } from 'react'
import { computeSimulation, getRouteProgress, validateRoute } from '../services/trackingSimulation.js'
import { currentRunOf, routeOfTruck, simulationOf } from '../store/fleet.js'
import { todayISO } from '../utils/format.js'

/** [{ truck, route, driver, state, progress }] for trucks that have a usable route. */
export function fleetPositions(data, nowMs = Date.now()) {
  const tickMs = data?.settings?.simulationIntervalMs ?? 1000
  return (data?.trucks ?? []).flatMap((truck) => {
    const route = routeOfTruck(data, truck.id)
    if (!route || validateRoute(route)) return []
    const results = currentRunOf(data, truck.id, todayISO(nowMs))?.results ?? {}
    const state = computeSimulation({ route, control: simulationOf(data, truck.id), results, nowMs, tickMs })
    const driver = (data.drivers ?? []).find((d) => d.id === truck.driverId) ?? null
    return [{ truck, route, driver, state, progress: getRouteProgress(route, state, results) }]
  })
}

export function useFleetTracking(data) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const anyRunning = (data?.trucks ?? []).some((t) => simulationOf(data, t.id).status === 'running')
  const tickMs = data?.settings?.simulationIntervalMs ?? 1000
  useEffect(() => {
    if (!anyRunning) return undefined
    const id = setInterval(() => setNowMs(Date.now()), tickMs)
    return () => clearInterval(id)
  }, [anyRunning, tickMs])
  return useMemo(() => fleetPositions(data, nowMs), [data, nowMs])
}
