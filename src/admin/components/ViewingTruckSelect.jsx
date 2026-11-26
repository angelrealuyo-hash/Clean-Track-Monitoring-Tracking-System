import { Truck } from 'lucide-react'
import { useData } from '../../store/dataContext.js'
import { routeById } from '../../store/fleet.js'

// Top bar: which truck the truck-specific screens show (Live Tracking,
// Collection Monitoring, Routes & Schedules, Collector's Management). Only a
// view choice for this browser; it changes no record.
export default function ViewingTruckSelect() {
  const { data, viewingTruckId, setViewingTruck } = useData()
  const trucks = data?.trucks ?? []
  if (trucks.length < 2) return null
  return (
    <label className="viewing-truck" title="The truck shown on Live Tracking, Collection Monitoring, Routes & Schedules and Collector's Management">
      <Truck size={15} aria-hidden="true" />
      <span className="viewing-truck__label">Viewing</span>
      <select className="ct-input viewing-truck__select" aria-label="Viewing truck" value={viewingTruckId ?? ''} onChange={(e) => setViewingTruck(e.target.value)}>
        {trucks.map((t) => {
          const route = routeById(data, t.routeId)
          return (
            <option key={t.id} value={t.id}>
              {t.id} · {route ? route.name : 'no route'}
            </option>
          )
        })}
      </select>
    </label>
  )
}
