import { useState } from 'react'
import ScheduleExceptionsCard from '../components/routes/ScheduleExceptionsCard.jsx'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, CalendarDays, ChevronDown, ChevronUp, Flag, MapPin, MapPinPlus, Package, Pencil, Route as RouteIcon, Trash2, Truck, TriangleAlert, Users } from 'lucide-react'
import PageHeader from '../components/PageHeader.jsx'
import StatCard from '../components/StatCard.jsx'
import DetailPanel, { DetailSection } from '../components/DetailPanel.jsx'
import EditRouteModal from '../components/routes/EditRouteModal.jsx'
import EditStopModal from '../components/routes/EditStopModal.jsx'
import AddStopModal from '../components/routes/AddStopModal.jsx'
import AddRouteModal from '../components/routes/AddRouteModal.jsx'
import RouteSchedulesCard from '../components/routes/RouteSchedulesCard.jsx'
import ConfirmModal from '../../components/ConfirmModal.jsx'
import { driverStatusMeta } from '../../store/selectors.js'
import StatusBadge from '../../components/StatusBadge.jsx'
import { useData } from '../../store/dataContext.js'
import { useTracking } from '../../tracking/trackingContext.js'
import { useToast } from '../../components/toast/toastContext.js'
import { isCollectionStop } from '../../services/trackingSimulation.js'
import { barangay } from '../../data/barangay.js'
import { todayName } from '../../utils/format.js'
import { purokTakenBy, residentsServedBy, routeById, routeDays, routeDaysLabel, scheduleLines, shortDaysLabel, truckOfRoute } from '../../store/fleet.js'
import { SHIFTS } from '../../data/personnel.js'
import '../components/AdminPage.css'
import './RoutesSchedulesPage.css'

// Short routes list every stop (the whole driving order at a glance); only
// long ones start collapsed.
const STOPS_PREVIEW = 15

// PDF pages 21-24. The barangay's collection routes (six in Barangay
// Hagonoy), each with its own dedicated truck, stops and collection schedules.
export default function RoutesSchedulesPage() {
  const { data, dispatch, setViewingTruck } = useData()
  const tracking = useTracking()
  const toast = useToast()
  const [modal, setModal] = useState(null) // { type: 'route' } | { type: 'stop', stop, number } | { type: 'addRoute' } | { type: 'deleteRoute' }

  const { drivers } = data
  // The route shown: chosen here, else the viewing truck's route.
  const [routeId, setRouteId] = useState(data.route?.id ?? data.routes?.[0]?.id)
  const route = routeById(data, routeId) ?? data.route
  const truck = truckOfRoute(data, route.id)
  const driver = truck ? drivers.find((d) => d.id === truck.driverId) : null
  // The running demo truck (only the viewing truck's): edits restart it from the depot.
  const live = Boolean(truck) && truck.id === data.truck?.id
  const sim = live ? tracking.state : { status: 'idle' }
  const pickRoute = (id) => {
    setRouteId(id)
    const owner = truckOfRoute(data, id)
    if (owner) setViewingTruck(owner.id)
  }
  // Counted like the route's messages: chose it, or no route yet but live in its purok.
  const served = residentsServedBy(data, route.id)
  const schedules = scheduleLines(route)
  const collectionStops = route.stops.filter(isCollectionStop)
  const totalHouseholds = collectionStops.reduce((n, s) => n + s.households, 0)
  const puroks = [...new Set(collectionStops.map((s) => s.purok))]
  const days = routeDays(route)
  const simRunning = sim.status === 'running' || sim.status === 'paused'
  const today = todayName()
  const close = () => setModal(null)
  // Truck for this route (picked here or in Truck Management; the server
  // checks the rules: one truck per route, not while its route is running).
  const [assigning, setAssigning] = useState(false)
  async function assignTruck(newId) {
    const current = truck?.id ?? ''
    if (newId === current || assigning) return
    setAssigning(true)
    try {
      if (current) {
        const off = await dispatch({ type: 'truck/assignRoute', payload: { id: current, routeId: null } })
        if (!off.ok) return
      }
      if (newId) {
        const on = await dispatch({ type: 'truck/assignRoute', payload: { id: newId, routeId: route.id } })
        if (!on.ok) return
      }
      toast(newId ? `${newId} now serves ${route.name}` : `${route.name} has no truck now`)
    } finally {
      setAssigning(false)
    }
  }
  const hasRoutes = (data.routes ?? []).length > 0
  // Map start point for the location pickers (Settings → General → Map Centre; not set = none guessed).
  const mapCenter = data.settings?.mapCenter ?? null
  // Another route with pickup points in this purok (a reminder only, never a block).
  const purokSharedWith = (purok) => purokTakenBy(data, purok, route.id)

  // Show the first few stops and only the collection days at first; each
  // card's own "Show All" lists every stop or every day of the week.
  const [showAll, setShowAll] = useState({ stops: false, days: false })
  // Collapsed: the first pickup points and the end depot, so the loop stays visible.
  const shownStops = showAll.stops || route.stops.length <= STOPS_PREVIEW + 2 ? route.stops : [...route.stops.slice(0, STOPS_PREVIEW + 1), route.stops.at(-1)]
  const canExpand = { stops: route.stops.length > STOPS_PREVIEW + 2 }
  const flip = (key) => setShowAll((v) => ({ ...v, [key]: !v[key] }))


  return (
    <div className="admin-page">
      <PageHeader
        title="Routes & Schedules"
        badge="Barangay Operations"
        subtitle="Collection routes, their stops, schedules and dedicated trucks"
        actions={
          <>
            {hasRoutes && (
            <label className="routes-picker">
              <span>Route</span>
              <select className="ct-input" aria-label="Route" value={route.id ?? ''} onChange={(e) => pickRoute(e.target.value)}>
                {(data.routes ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            )}
            <button type="button" className={`ct-btn ${hasRoutes ? 'ct-btn--secondary' : 'ct-btn--primary'}`} onClick={() => setModal({ type: 'addRoute' })}>
              <RouteIcon size={16} /> Add Route
            </button>
          </>
        }
      />

      {!hasRoutes ? (
        <div className="routes-main">
          <article className="ct-card">
            <div className="ct-empty-state">
              <RouteIcon size={28} />
              <h2>No collection routes yet</h2>
              <p>
                Add the first route: give it a name and place its depot (where the truck starts and ends) on the map or by typing the
                latitude and longitude. Then add its pickup points, its schedules and its truck.
              </p>
              <button type="button" className="ct-btn ct-btn--primary" onClick={() => setModal({ type: 'addRoute' })}>
                <RouteIcon size={16} /> Add Route
              </button>
            </div>
          </article>
          <ScheduleExceptionsCard />
        </div>
      ) : (
      <>
      <section className="ct-stats" aria-label="Route summary">
        <StatCard label="Pickup Points" icon={MapPin} value={collectionStops.length} unit="points">
          <span>{puroks.length ? `In ${puroks.join(', ')}` : 'No pickup points yet'}</span>
        </StatCard>
        <StatCard label="Households" icon={Package} value={totalHouseholds} unit="households">
          <span>Sum of all pickup points</span>
        </StatCard>
        <StatCard label="Residents Served" icon={Users} value={served.all.length} unit="residents" highlight>
          <span>
            {served.chose.length} chose this route · {served.byPurok.length} by purok
          </span>
        </StatCard>
        <StatCard label="Collection Days" icon={CalendarDays} value={days.length === 7 ? 'Daily' : days.length} unit={days.length === 7 ? '' : 'days / week'}>
          <span>
            {days.length === 7 ? 'Every day' : days.length ? shortDaysLabel(days) : routeDaysLabel(route)} · today {days.includes(today) ? 'is a collection day' : 'no collection'}
          </span>
        </StatCard>
      </section>

      <div className="ct-split">
        <div className="routes-main">
          <article className="ct-card">
            <div className="ct-card__header">
              <div>
                <h2>Collection Stops Sequence</h2>
                <p>The truck&apos;s driving order, from the depot and back.</p>
              </div>
              <button type="button" className="ct-btn ct-btn--soft routes-add" onClick={() => setModal({ type: 'add' })}>
                <MapPinPlus size={15} /> Add Pickup Point
              </button>
            </div>
            <div className="ct-card__body">
              <div className="ct-table-wrap">
                <table className="ct-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Pickup Point</th>
                      <th>Purok</th>
                      <th>Households</th>
                      <th className="is-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownStops.map((stop) => {
                      const i = route.stops.indexOf(stop) // position on the route (not in the shortened list)
                      const editBtn = (
                        <button
                          type="button"
                          className="ct-icon-btn"
                          aria-label={`Edit ${stop.name}`}
                          onClick={() => setModal({ type: 'stop', stop, number: i })}
                        >
                          <Pencil size={16} />
                        </button>
                      )
                      if (!isCollectionStop(stop)) {
                        const end = i > 0
                        return (
                          <tr key={stop.id} className="routes-depot">
                            <td>
                              <Flag size={14} aria-hidden="true" />
                            </td>
                            <td colSpan={3}>
                              <span className="routes-depot__label">{end ? 'End' : 'Start'}</span> <strong>{stop.name}</strong>
                            </td>
                            <td>
                              <div className="ct-table__actions">{editBtn}</div>
                            </td>
                          </tr>
                        )
                      }
                      return (
                        <tr key={stop.id}>
                          <td className="ct-mono">{i}</td>
                          <td>
                            <strong>{stop.name}</strong>
                          </td>
                          <td>{stop.purok}</td>
                          <td>{stop.households}</td>
                          <td>
                            <div className="ct-table__actions">
                              <button
                                type="button"
                                className="ct-icon-btn"
                                aria-label={`Move ${stop.name} up`}
                                disabled={i <= 1}
                                onClick={() => dispatch({ type: 'route/moveStop', payload: { id: stop.id, dir: -1 } })}
                              >
                                <ArrowUp size={16} />
                              </button>
                              <button
                                type="button"
                                className="ct-icon-btn"
                                aria-label={`Move ${stop.name} down`}
                                disabled={i >= route.stops.length - 2}
                                onClick={() => dispatch({ type: 'route/moveStop', payload: { id: stop.id, dir: 1 } })}
                              >
                                <ArrowDown size={16} />
                              </button>
                              {editBtn}
                              <button
                                type="button"
                                className="ct-icon-btn"
                                aria-label={`Remove ${stop.name}`}
                                disabled={collectionStops.length <= 1}
                                onClick={() => setModal({ type: 'remove', stop })}
                              >
                                <Trash2 size={16} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            <ShowAllFoot
              shown={shownStops.filter(isCollectionStop).length}
              total={collectionStops.length}
              noun="pickup points"
              note={`${totalHouseholds} households`}
              expanded={showAll.stops}
              canExpand={canExpand.stops}
              onToggle={() => flip('stops')}
            />
          </article>

          <RouteSchedulesCard route={route} />


          <ScheduleExceptionsCard />
        </div>

        <DetailPanel
          icon={RouteIcon}
          title={route.name}
          subtitle={route.shortName ? `Short name: ${route.shortName}` : 'Route details'}
          footer={
            <>
              <button type="button" className="ct-btn ct-btn--secondary" onClick={() => setModal({ type: 'route' })}>
                <Pencil size={15} /> Edit Route
              </button>
              {truck && (
                <Link to="/admin/live-tracking" className="ct-btn ct-btn--primary">
                  <MapPin size={15} /> View on Map
                </Link>
              )}
            </>
          }
        >
          <DetailSection icon={RouteIcon} title="Route Overview">
            <div>
              <small>Puroks Covered</small>
              <p>
                <strong>{puroks.length ? puroks.join(', ') : 'No pickup points yet'}</strong>
              </p>
            </div>
            <div>
              <small>Collection Schedule</small>
              {schedules.length ? (
                <ul className="routes-schedule-lines">
                  {schedules.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              ) : (
                <p>
                  <em>No active schedule yet. Add one under Collection Schedules.</em>
                </p>
              )}
            </div>
          </DetailSection>

          <DetailSection icon={Truck} title="Truck & Driver">
            <label className="ct-field routes-truck" htmlFor="rt-truck">
              <span className="ct-label">Truck for this route</span>
              <select id="rt-truck" className="ct-input" value={truck?.id ?? ''} onChange={(e) => assignTruck(e.target.value)} disabled={assigning}>
                <option value="">No truck</option>
                {(data.trucks ?? []).map((t) => {
                  const other = t.routeId && t.routeId !== route.id ? routeById(data, t.routeId) : null
                  return (
                    <option key={t.id} value={t.id} disabled={Boolean(other)}>
                      {t.id} · {t.plateNumber}
                      {other ? ` (on ${other.name})` : ''}
                      {t.status !== 'active' ? ` · ${t.status}` : ''}
                    </option>
                  )
                })}
              </select>
              <span className="ct-field__hint">One truck per route. A truck already on another route cannot be picked.</span>
            </label>
            {truck && (
              <div className="routes-driver">
                <small>Driver on duty</small>
                {driver ? (
                  <>
                    <p>
                      <strong>{driver.name}</strong>
                    </p>
                    <p className="routes-driver__meta">
                      {driver.shift && SHIFTS[driver.shift] ? SHIFTS[driver.shift].label : 'No shift'}
                      {driverStatusMeta[driver.status] && <StatusBadge tone={driverStatusMeta[driver.status].tone}>{driverStatusMeta[driver.status].label}</StatusBadge>}
                    </p>
                  </>
                ) : (
                  <p>Unassigned</p>
                )}
              </div>
            )}
            <p>
              <Link to="/admin/truck">{truck ? 'Change the driver in Truck Management →' : 'Truck details in Truck Management →'}</Link>
            </p>
          </DetailSection>

          <DetailSection icon={Users} title="Residents">
            <p>
              <strong>{served.all.length}</strong> {served.all.length === 1 ? 'resident gets' : 'residents get'} this route&apos;s reminders and
              broadcasts.
            </p>
            <small className="routes-residents-note">
              {served.chose.length} chose this route · {served.byPurok.length} not chosen yet, matched by purok
            </small>
          </DetailSection>

          {!driver && (
            <div className="ct-alert ct-alert--warning" style={{ marginTop: 14 }}>
              <TriangleAlert size={16} /> {truck ? 'The truck has no driver assigned.' : 'This route has no truck yet.'}
            </div>
          )}
        </DetailPanel>
      </div>
      </>
      )}

      {modal?.type === 'route' && (
        <EditRouteModal
          route={route}
          simRunning={simRunning}
          deleteBlock={truck ? `it is assigned to ${truck.id}. Set the truck to "No truck" first.` : served.chose.length ? `${served.chose.length} resident(s) chose this route.` : null}
          onDelete={() => setModal({ type: 'deleteRoute' })}
          onClose={close}
          onSave={(patch) => {
            dispatch({ type: 'route/update', payload: { ...patch, routeId: route.id } }).then((res) => {
              if (!res.ok) return
              toast('Route saved')
              close()
            })
          }}
        />
      )}
      {modal?.type === 'stop' && (
        <EditStopModal
          stop={modal.stop}
          number={modal.number}
          route={route}
          puroks={barangay.puroks}
          mapCenter={mapCenter}
          purokSharedWith={purokSharedWith}
          simRunning={simRunning}
          onClose={close}
          onSave={(patch, { moveEndDepot } = {}) => {
            dispatch({ type: 'route/updateStop', payload: { id: modal.stop.id, patch, moveEndDepot } }).then((res) => {
              if (!res.ok) return
              toast(`${modal.stop.name} saved`)
              close()
            })
          }}
        />
      )}
      {modal?.type === 'add' && (
        <AddStopModal
          route={route}
          puroks={barangay.puroks}
          mapCenter={mapCenter}
          purokSharedWith={purokSharedWith}
          onClose={close}
          onSave={(stop) => {
            dispatch({ type: 'route/addStop', payload: stop }).then((res) => {
              if (!res.ok) return
              toast(`${stop.name} added to the route`)
              close()
            })
          }}
        />
      )}
      {modal?.type === 'remove' && (
        <ConfirmModal
          title="Remove Pickup Point"
          confirmLabel="Remove"
          onClose={close}
          onConfirm={() => {
            dispatch({ type: 'route/removeStop', payload: { id: modal.stop.id } }).then((res) => {
              if (!res.ok) return
              toast(`${modal.stop.name} removed`)
            })
          }}
        >
          <p>
            Remove <strong>{modal.stop.name}</strong> from the route? Past collection records keep their copy of this stop.
          </p>
          {simRunning && <div className="ct-alert ct-alert--warning">This restarts the running demo truck from the depot.</div>}
        </ConfirmModal>
      )}
      {modal?.type === 'addRoute' && (
        <AddRouteModal
          routes={data.routes ?? []}
          mapCenter={mapCenter}
          onClose={close}
          onSave={(form) => {
            dispatch({ type: 'route/add', payload: form }).then((res) => {
              if (!res.ok) return
              const added = res.data.routes.find((r) => r.name === form.name)
              if (added) setRouteId(added.id)
              toast(`${form.name} added. Add its pickup points and schedules, then assign its truck.`)
              close()
            })
          }}
        />
      )}
      {modal?.type === 'deleteRoute' && (
        <ConfirmModal
          title={`Delete ${route.name}?`}
          confirmLabel="Delete Route"
          onClose={close}
          onConfirm={() =>
            dispatch({ type: 'route/delete', payload: { id: route.id } }).then((res) => {
              if (!res.ok) return
              toast(`${route.name} deleted`)
              setRouteId(data.route?.id)
            })
          }
        >
          <p>
            <strong>{route.name}</strong>, its stops and its schedules will be removed. Past collection runs keep their copy of the route.
          </p>
        </ConfirmModal>
      )}
    </div>
  )
}

// Table footer: "Showing 5 of 10 stops" with a Show All / Show Less button.
function ShowAllFoot({ shown, total, noun, note, expanded, canExpand, onToggle }) {
  return (
    <div className="ct-table__foot routes-foot">
      <span>
        Showing {shown} of {total} {noun}
        {note ? ` · ${note}` : ''}
      </span>
      {canExpand && (
        <button type="button" className="ct-btn ct-btn--soft routes-foot__btn" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? (
            <>
              <ChevronUp size={15} /> Show Less
            </>
          ) : (
            <>
              <ChevronDown size={15} /> Show All ({total})
            </>
          )}
        </button>
      )}
    </div>
  )
}
