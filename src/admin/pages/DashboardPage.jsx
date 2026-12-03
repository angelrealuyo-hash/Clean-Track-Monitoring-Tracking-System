import { Link } from 'react-router-dom'
import { dayOfDate, exceptionOn } from '../../data/schedule.js'
import { collectionsOn, hasNoSchedule, routeDaysLabel } from '../../store/fleet.js'
import { useFleetTracking } from '../../tracking/useFleetTracking.js'
import { daysAgoISO, todayISO } from '../../utils/format.js'
import {
  ArrowRight,
  CircleCheck,
  ClipboardCheck,
  Contact,
  MapPin,
  TriangleAlert,
  Truck,
} from 'lucide-react'
import TrackingMap from '../../components/map/TrackingMap.jsx'
import MapLegend from '../../components/map/MapLegend.jsx'
import ErrorBoundary from '../../components/ErrorBoundary.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import StatCard from '../components/StatCard.jsx'
import StatusBar from '../components/charts/StatusBar.jsx'
import { useTracking } from '../../tracking/trackingContext.js'
import { STATUS_LABELS, STATUS_TONES, isCollectionStop } from '../../services/trackingSimulation.js'
import { reportCategories } from '../../data/reports.js'
import { useData } from '../../store/dataContext.js'
import NoTrucksYet from '../components/NoTrucksYet.jsx'
import { getCollectionSummary, getStopStatus, stopStatusMeta, truckStatusMeta } from '../../store/selectors.js'
import { formatDateTime, formatTime, todayName } from '../../utils/format.js'
import '../components/AdminPage.css'
import './DashboardPage.css'

const categoryLabel = Object.fromEntries(reportCategories.map((c) => [c.id, c.label]))

// What the truck card says for each simulation status.
const truckStatusText = {
  idle: 'At depot · simulation not started',
  running: 'On route (simulated)',
  paused: 'Paused on route (simulated)',
  stopped: 'Simulation stopped',
  completed: 'Route finished · back at depot',
}

// PDF pages 3-4
// Needs a truck: with none registered yet (e.g. a new, empty database) it shows how to start.
export default function DashboardPage() {
  const { data } = useData()
  return data.truck ? <DashboardPageContent /> : <NoTrucksYet title="Dashboard" subtitle="Today at a glance" />
}

function DashboardPageContent() {
  const { route, state, progress, error } = useTracking()
  const { data } = useData()
  const { truck, drivers } = data
  const driver = drivers.find((d) => d.id === truck.driverId)
  const onShift = drivers.filter((d) => d.status === 'on-shift').length
  const standby = drivers.filter((d) => d.status === 'standby').length
  const openReports = data.reports.filter((r) => r.status !== 'resolved')
  const recentActivity = data.notifications.filter((n) => n.audience === 'admin').slice(0, 3)
  const summary = error ? null : getCollectionSummary(route, progress)
  const today = todayName()
  // The viewing truck's route: today's collections (its own schedules, or
  // the barangay-wide days) and the next pickup days.
  const todayIso = todayISO()
  const suspended = exceptionOn(todayIso, data.scheduleExceptions)
  const todays = collectionsOn(data, route, todayIso)
  const upcoming = [1, 2, 3, 4, 5, 6, 7]
    .map((i) => daysAgoISO(-i))
    .map((iso) => ({ day: dayOfDate(iso), first: collectionsOn(data, route, iso)[0] }))
    .filter((x) => x.first)
    .slice(0, 3)
  // Every truck on a route (simulated positions), for "Fleet Today".
  const fleet = useFleetTracking(data)
  const moving = fleet.filter((f) => f.state.status === 'running' || f.state.status === 'paused').length
  const trucks = data.trucks ?? []

  return (
    <div className="admin-page dashboard">
      <header className="admin-page__header">
        <div>
          <p className="admin-page__eyebrow">
            Barangay Operations Hub · <b>Puroks 1 to 6</b> · <span className="ct-tag">Demo data</span>
          </p>
          <h1>Barangay Waste Management &amp; Truck Tracking</h1>
        </div>
        <div className="admin-page__actions">
          <div className="dashboard__sync">
            <StatusBadge tone={STATUS_TONES[state.status]}>Simulation: {STATUS_LABELS[state.status]}</StatusBadge>
            <small>Last update: {formatTime(state.updatedAt)}</small>
          </div>
          <Link to="/admin/live-tracking" className="ct-btn ct-btn--primary">
            <MapPin size={16} /> Open Live Tracking
          </Link>
        </div>
      </header>

      {/* Summary cards */}
      <section className="dashboard__stats" aria-label="Summary">
        <StatCard label="Registered Trucks" icon={Truck} value={trucks.length} unit={trucks.length === 1 ? 'Truck' : 'Trucks'}>
          <span>
            <b>{fleet.length}</b> on a route · {moving} moving (simulated)
          </span>
          <span>
            Viewing <b>{truck.id}</b> · {truck.type}
          </span>
          <span>
            <StatusBadge tone={truckStatusMeta[truck.status].tone}>{truckStatusMeta[truck.status].label}</StatusBadge>
          </span>
          <span>{data.activeRunId ? 'Route in progress · ' : ''}{truckStatusText[state.status]}</span>
        </StatCard>

        <StatCard label="Drivers" icon={Contact} value={drivers.length} unit="Drivers">
          <span>
            <b>{onShift} on shift</b> · {standby} standby
          </span>
          <span>Assigned: {driver?.name ?? 'None'}</span>
        </StatCard>

        <StatCard
          label="Collection Progress"
          icon={ClipboardCheck}
          value={error ? '—' : `${summary.collected} / ${summary.total}`}
          unit="Stops"
          highlight
        >
          <div className="ct-progress">
            <span style={{ width: `${summary?.percent ?? 0}%` }} />
          </div>
          <span>
            <b>{summary?.percent ?? 0}%</b> collected · target {data.settings.completionTarget}%
            {summary?.missed > 0 && <> · <b className="is-red">{summary.missed} missed</b></>}
          </span>
        </StatCard>

        <StatCard label="Open Resident Reports" icon={TriangleAlert} value={openReports.length} unit="Reports" tone="amber">
          <span className="dashboard__chips">
            {openReports.map((r) => (
              <span key={r.id} className="ct-tag">
                {r.status === 'in-progress' ? 'Reviewing' : 'Submitted'}
              </span>
            ))}
          </span>
        </StatCard>
      </section>

      {/* Every truck on a route today (simulated GPS). */}
      <article className="ct-card dashboard__fleet" aria-label="Fleet today">
        <div className="ct-card__header">
          <div>
            <h2>Fleet Today</h2>
            <p>Each route's dedicated truck, its collections today and its simulated progress.</p>
          </div>
        </div>
        <div className="ct-table-wrap">
          <table className="ct-table">
            <thead>
              <tr>
                <th>Truck</th>
                <th>Route</th>
                <th>Driver</th>
                <th>Today</th>
                <th>Simulated GPS</th>
                <th>Stops</th>
              </tr>
            </thead>
            <tbody>
              {fleet.length === 0 && (
                <tr>
                  <td colSpan={6}>
                    <p className="ct-empty">No truck has a route yet.</p>
                  </td>
                </tr>
              )}
              {fleet.map((f) => {
                const today = suspended ? [] : collectionsOn(data, f.route, todayIso)
                return (
                  <tr key={f.truck.id}>
                    <td>
                      <strong>{f.truck.id}</strong>
                      <small className="ct-mono">{f.truck.plateNumber}</small>
                    </td>
                    <td>{f.route.name}</td>
                    <td>{f.driver?.name ?? <em>Unassigned</em>}</td>
                    <td>{today.length ? today.map((c) => c.window).join(' · ') : <span className="ct-tag">No collection</span>}</td>
                    <td>
                      <StatusBadge tone={STATUS_TONES[f.state.status]}>{STATUS_LABELS[f.state.status]}</StatusBadge>
                    </td>
                    <td>
                      {f.progress.collected} / {f.progress.total}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </article>

      <section className="dashboard__row">
        {/* Map */}
        <article className="ct-card dashboard__map-card">
          <div className="ct-card__header">
            <div>
              <h2>Collection Route &amp; Truck Map</h2>
              <p>Simulated truck position on the demo route</p>
            </div>
            <StatusBadge tone="amber">SIMULATED GPS — DEMO MODE</StatusBadge>
          </div>
          <div className="ct-card__body">
            <ErrorBoundary fallback={<p className="ct-empty">The map could not be displayed.</p>}>
              <TrackingMap
                className="dashboard__map"
                route={route}
                state={state}
                progress={progress}
                truckLabel={truck.id}
                notice={error}
                mapCenter={data.settings?.mapCenter}
              />
            </ErrorBoundary>
            <div className="dashboard__map-foot">
              <MapLegend />
              {state.status === 'idle' && (
                <span>
                  Simulation not started. <Link to="/admin/live-tracking">Start it in Live Tracking</Link>
                </span>
              )}
            </div>
          </div>
        </article>

        {/* Needs attention */}
        <article className="ct-card">
          <div className="ct-card__header">
            <div>
              <h2>Needs Attention</h2>
              <p>Open resident reports</p>
            </div>
            <StatusBadge tone={openReports.length ? 'red' : 'green'}>{openReports.length} open</StatusBadge>
          </div>
          <div className="ct-card__body">
            {openReports.length === 0 ? (
              <p className="ct-empty">
                <CircleCheck size={18} /> No open reports.
              </p>
            ) : (
              <ul className="dashboard__attention">
                {openReports.map((r) => (
                  <li key={r.id} className={r.status === 'in-progress' ? 'is-progress' : 'is-new'}>
                    <div className="dashboard__attention-top">
                      <strong>{categoryLabel[r.category]}</strong>
                      <small>{formatDateTime(r.submittedAt)}</small>
                    </div>
                    <span className="ct-mono">#{r.id}</span>
                    <p>{r.location}</p>
                    <Link to={`/admin/resident-reports?id=${r.id}`} className="ct-btn ct-btn--soft">
                      Review Report <ArrowRight size={14} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </article>
      </section>

      <section className="dashboard__row">
        {/* Route, schedule and stop status */}
        <article className="ct-card">
          <div className="ct-card__header">
            <div>
              <h2>Today&apos;s Route &amp; Schedule</h2>
              <p>{today}</p>
            </div>
            <Link to="/admin/collection" className="ct-link-btn">
              Collection Monitoring →
            </Link>
          </div>
          <div className="ct-card__body dashboard__route">
            <dl className="ct-kv">
              <dt>Route</dt>
              <dd>{route.name}</dd>
              <dt>Truck / Driver</dt>
              <dd>
                {truck.id} · {driver?.name ?? 'Unassigned'}
              </dd>
              <dt>Start time</dt>
              <dd>{route.startTime}</dd>
              <dt>Today&apos;s collection</dt>
              <dd>
                {todays.length && !suspended
                  ? 'Garbage collection day'
                  : todays.length
                    ? 'No collection (suspended)'
                    : hasNoSchedule(route)
                      ? 'No collection schedule yet'
                      : `No collection (${routeDaysLabel(route)} only)`}
              </dd>
              <dt>Time window</dt>
              <dd>{todays.length && !suspended ? todays.map((c) => (c.label ? `${c.label}: ${c.window}` : c.window)).join(' · ') : '—'}</dd>
              <dt>Upcoming</dt>
              <dd>
                {upcoming.length === 0
                  ? 'No other pickup days'
                  : upcoming.map((d) => (
                      <span key={d.day} className="dashboard__upcoming">
                        {d.day}, {d.first.startTime}
                      </span>
                    ))}
              </dd>
            </dl>

            <div>
              <h3 className="dashboard__subhead">Pickup Status · stops still to do</h3>
              {summary && (
                <div className="dashboard__chart">
                  <StatusBar
                    label="Pickup points by status"
                    total={summary.total}
                    segments={[
                      { key: 'collected', label: 'Collected', value: summary.collected },
                      { key: 'next', label: 'Next', value: summary.next },
                      { key: 'pending', label: 'Not yet', value: summary.pending },
                      { key: 'missed', label: 'Missed', value: summary.missed },
                    ]}
                  />
                </div>
              )}
              {error ? (
                <p className="ct-empty">No stops to show.</p>
              ) : (
                (() => {
                  // Only stops that still need attention; the full list is in Collection Monitoring.
                  const open = route.stops.filter(isCollectionStop).filter((stop) => getStopStatus(stop, progress) !== 'collected')
                  if (open.length === 0) return <p className="ct-empty">All pickup points are collected.</p>
                  return (
                    <>
                      <ul className="dashboard__stops">
                        {open.slice(0, 5).map((stop) => {
                          const { tone, label } = stopStatusMeta[getStopStatus(stop, progress)]
                          return (
                            <li key={stop.id}>
                              <span>
                                <strong>{stop.name}</strong>
                                <small>{stop.purok}</small>
                              </span>
                              <StatusBadge tone={tone}>{label}</StatusBadge>
                            </li>
                          )
                        })}
                      </ul>
                      {open.length > 5 && (
                        <Link to="/admin/collection" className="ct-link-btn">
                          +{open.length - 5} more not yet collected →
                        </Link>
                      )}
                    </>
                  )
                })()
              )}
            </div>
          </div>
        </article>

        {/* Recent activity */}
        <article className="ct-card">
          <div className="ct-card__header">
            <div>
              <h2>Recent Activity</h2>
              <p>Latest admin notifications</p>
            </div>
          </div>
          <div className="ct-card__body">
            {recentActivity.length === 0 ? (
              <p className="ct-empty">No recent activity.</p>
            ) : (
              <ul className="dashboard__activity">
                {recentActivity.map((n) => (
                  <li key={n.id}>
                    <span className={`dashboard__dot is-${n.priority}`} />
                    <div>
                      <strong>{n.title}</strong>
                      <p>{n.body}</p>
                      <small>{formatDateTime(n.time)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <Link to="/admin/notifications" className="ct-link-btn">
              View all notifications →
            </Link>
          </div>
        </article>
      </section>
    </div>
  )
}
