import { useState } from 'react'
import { CalendarPlus, Pencil, Power } from 'lucide-react'
import StatusBadge from '../../../components/StatusBadge.jsx'
import ScheduleFormModal from './ScheduleFormModal.jsx'
import { useData } from '../../../store/dataContext.js'
import { useToast } from '../../../components/toast/toastContext.js'
import { schedulesOf, usesOwnSchedules, windowOf } from '../../../store/fleet.js'
import { todayName } from '../../../utils/format.js'

// A route's own collection schedules (several per route, e.g. early morning
// and evening). A route without schedules follows the barangay-wide default
// schedule shown below this card.
export default function RouteSchedulesCard({ route }) {
  const { dispatch } = useData()
  const toast = useToast()
  const [editing, setEditing] = useState(null) // null | 'new' | schedule
  const schedules = schedulesOf(route)
  const today = todayName()

  const save = (form) => {
    const action =
      editing === 'new'
        ? { type: 'route/addSchedule', payload: { routeId: route.id, ...form } }
        : { type: 'route/updateSchedule', payload: { id: editing.id, routeId: route.id, patch: form } }
    dispatch(action).then((res) => {
      if (!res.ok) return
      toast(editing === 'new' ? 'Schedule added' : 'Schedule saved')
      setEditing(null)
    })
  }
  const toggle = (x) =>
    dispatch({ type: 'route/updateSchedule', payload: { id: x.id, routeId: route.id, patch: { active: x.active === false } } }).then((res) => {
      if (res.ok) toast(x.active === false ? 'Schedule active' : 'Schedule inactive')
    })

  return (
    <article className="ct-card" aria-label="Route collection schedules">
      <div className="ct-card__header">
        <div>
          <h2>Collection Schedules · {route.name}</h2>
          <p>
            {usesOwnSchedules(route)
              ? 'This route uses its own days and times (Philippine time). Residents and the driver of this route see them.'
              : 'No schedules yet: this route follows the barangay default schedule below. Add the schedules the barangay confirmed.'}
          </p>
        </div>
        <button type="button" className="ct-btn ct-btn--soft routes-add" onClick={() => setEditing('new')}>
          <CalendarPlus size={15} /> Add Schedule
        </button>
      </div>
      {schedules.length > 0 && (
        <div className="ct-card__body">
          <div className="ct-table-wrap">
            <table className="ct-table">
              <thead>
                <tr>
                  <th>Schedule</th>
                  <th>Days</th>
                  <th>Time</th>
                  <th>Status</th>
                  <th className="is-right">Edit</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((x) => (
                  <tr key={x.id} className={x.active !== false && x.days.includes(today) ? 'is-selected' : ''}>
                    <td>
                      <strong>{x.label || 'Collection'}</strong>
                      <small className="ct-mono">{x.id}</small>
                    </td>
                    <td>{x.days.join(', ')}</td>
                    <td>{windowOf(x)}</td>
                    <td>{x.active === false ? <span className="ct-tag">Inactive</span> : <StatusBadge tone="green">Active</StatusBadge>}</td>
                    <td>
                      <div className="ct-table__actions">
                        <button type="button" className="ct-icon-btn" aria-label={`Edit ${x.label || x.id}`} onClick={() => setEditing(x)}>
                          <Pencil size={16} />
                        </button>
                        <button
                          type="button"
                          className="ct-icon-btn"
                          aria-label={`${x.active === false ? 'Activate' : 'Deactivate'} ${x.label || x.id}`}
                          title={x.active === false ? 'Activate' : 'Deactivate'}
                          onClick={() => toggle(x)}
                        >
                          <Power size={16} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {editing && <ScheduleFormModal route={route} schedule={editing === 'new' ? null : editing} onSave={save} onClose={() => setEditing(null)} />}
    </article>
  )
}
