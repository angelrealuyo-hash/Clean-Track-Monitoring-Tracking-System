import { useState } from 'react'
import { Route as RouteIcon } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import { truckOfRoute } from '../../../store/fleet.js'

// Gives a truck its collection route. One dedicated truck per route: a route
// that already has another truck is shown but cannot be chosen.
export default function AssignRouteModal({ truck, data, onSave, onClose }) {
  const [routeId, setRouteId] = useState(truck.routeId ?? '')
  const routes = data.routes ?? []
  return (
    <Modal
      title="Assign Route"
      icon={RouteIcon}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ct-btn ct-btn--primary" onClick={() => onSave(routeId || null)}>
            Assign Route
          </button>
        </>
      }
    >
      <p>
        Choose the collection route for <strong>{truck.id}</strong>. Each route has one dedicated truck. Changing the route
        sends the simulated truck back to the depot.
      </p>
      <div className="ct-options" role="radiogroup" aria-label="Route">
        {routes.map((r) => {
          const owner = truckOfRoute(data, r.id)
          const taken = owner && owner.id !== truck.id
          return (
            <label key={r.id} className={`ct-option ${taken ? 'is-disabled' : ''}`}>
              <input type="radio" name="route" value={r.id} checked={routeId === r.id} disabled={taken} onChange={() => setRouteId(r.id)} />
              <span className="ct-avatar">{r.id.replace('RT-', '')}</span>
              <span>
                <strong>{r.name}</strong>
                <small>{taken ? `Assigned to ${owner.id}` : owner ? 'Current route' : 'No truck yet'}</small>
              </span>
            </label>
          )
        })}
        <label className="ct-option">
          <input type="radio" name="route" value="" checked={routeId === ''} onChange={() => setRouteId('')} />
          <span className="ct-avatar">—</span>
          <span>
            <strong>
              <em>No route</em>
            </strong>
            <small>The truck is kept for maintenance or as a spare</small>
          </span>
        </label>
      </div>
    </Modal>
  )
}
