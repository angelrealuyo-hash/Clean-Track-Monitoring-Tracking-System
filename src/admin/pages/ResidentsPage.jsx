import { useState } from 'react'
import { KeyRound, Route as RouteIcon, Search, UserCheck, UserX, Users } from 'lucide-react'
import PageHeader from '../components/PageHeader.jsx'
import StatCard from '../components/StatCard.jsx'
import Avatar from '../../components/Avatar.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import ResidentPasswordModal from '../components/ResidentPasswordModal.jsx'
import { useData } from '../../store/dataContext.js'
import { useToast } from '../../components/toast/toastContext.js'
import { routeById, truckOfRoute } from '../../store/fleet.js'
import { formatDate } from '../../utils/format.js'
import '../components/AdminPage.css'

// Registered residents and the collection route each one chose. Residents
// choose their own route in the Resident app; the office can assign or
// change it here (e.g. after a phone call). Nobody is given a route by guess.
// A resident who forgot their password gets a new one from the office here.
export default function ResidentsPage() {
  const { data, dispatch } = useData()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [routeFilter, setRouteFilter] = useState('all') // 'all' | 'none' | routeId
  const [pwFor, setPwFor] = useState(null) // resident getting a new password
  const routes = data.routes ?? []
  const residents = data.residents ?? []
  const chosen = residents.filter((r) => r.routeId).length

  const q = query.trim().toLowerCase()
  const shown = residents.filter((r) => {
    if (routeFilter === 'none' && r.routeId) return false
    if (routeFilter !== 'all' && routeFilter !== 'none' && r.routeId !== routeFilter) return false
    return !q || [r.name, r.id, r.purok, r.address, r.phone, r.email].some((v) => String(v ?? '').toLowerCase().includes(q))
  })

  const assign = (resident, routeId) =>
    dispatch({ type: 'resident/assignRoute', payload: { residentId: resident.id, routeId: routeId || null } }).then((res) => {
      if (!res.ok) return
      const name = routeById(data, routeId)?.name
      toast(name ? `${resident.name}: ${name}` : `${resident.name} has no route now`)
    })

  return (
    <div className="admin-page">
      <PageHeader
        eyebrow={<>Barangay Operations / <b>Residents</b></>}
        title="Residents"
        subtitle="Registered residents and the collection route each one chose"
      />

      <section className="ct-stats" aria-label="Residents summary">
        <StatCard label="Registered Residents" icon={Users} value={residents.length} unit="residents">
          <span>Accounts created in the Resident app</span>
        </StatCard>
        <StatCard label="Route Chosen" icon={UserCheck} value={chosen} unit="residents" highlight>
          <span>Get their route's schedule and truck</span>
        </StatCard>
        <StatCard label="No Route Yet" icon={UserX} value={residents.length - chosen} unit="residents">
          <span>Follow the truck serving their purok</span>
        </StatCard>
        <StatCard label="Routes" icon={RouteIcon} value={routes.length} unit="routes">
          <span>Set up in Routes &amp; Schedules</span>
        </StatCard>
      </section>

      <article className="ct-card">
        <div className="ct-toolbar">
          <div className="ct-input-group">
            <Search size={16} />
            <input type="search" placeholder="Search name, purok, address, phone…" aria-label="Search residents" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <select className="ct-input" aria-label="Filter by route" value={routeFilter} onChange={(e) => setRouteFilter(e.target.value)}>
            <option value="all">All routes</option>
            <option value="none">No route yet</option>
            {routes.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
        <div className="ct-table-wrap">
          <table className="ct-table">
            <thead>
              <tr>
                <th>Resident</th>
                <th>Purok / Address</th>
                <th>Contact</th>
                <th>Registered</th>
                <th>Collection Route</th>
                <th>Sign-in</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={6}>
                    <p className="ct-empty">No residents match.</p>
                  </td>
                </tr>
              )}
              {shown.map((r) => {
                const route = routeById(data, r.routeId)
                const truck = route ? truckOfRoute(data, route.id) : null
                return (
                  <tr key={r.id}>
                    <td>
                      <div className="ct-person">
                        <Avatar name={r.name} photo={r.photo} initials={r.initials} />
                        <span>
                          <strong>{r.name}</strong>
                          <small className="ct-mono">{r.id}</small>
                        </span>
                      </div>
                    </td>
                    <td>
                      <strong>{r.purok}</strong>
                      <small>{r.address}</small>
                    </td>
                    <td>
                      {r.phone}
                      {r.email && <small>{r.email}</small>}
                    </td>
                    <td>{formatDate(r.createdAt)}</td>
                    <td>
                      <select className="ct-input" aria-label={`Route of ${r.name}`} value={r.routeId ?? ''} onChange={(e) => assign(r, e.target.value)}>
                        <option value="">Not chosen yet</option>
                        {routes.map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name}
                          </option>
                        ))}
                      </select>
                      {route && <small>{truck ? `Truck ${truck.id}` : <StatusBadge tone="amber">No truck yet</StatusBadge>}</small>}
                    </td>
                    <td>
                      <button type="button" className="ct-btn ct-btn--secondary ct-nowrap" aria-label={`Set new password for ${r.name}`} onClick={() => setPwFor(r)}>
                        <KeyRound size={14} /> Set Password
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="ct-table__foot">
          <span>
            Showing <strong>{shown.length}</strong> of {residents.length} residents
          </span>
        </div>
      </article>
      {pwFor && <ResidentPasswordModal resident={pwFor} onClose={() => setPwFor(null)} />}
    </div>
  )
}
