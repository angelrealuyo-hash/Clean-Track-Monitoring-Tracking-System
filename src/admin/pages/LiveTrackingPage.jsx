import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Crosshair, Gauge, Maximize2, Phone, Route as RouteIcon, Truck } from 'lucide-react'
import TrackingMap from '../../components/map/TrackingMap.jsx'
import MapLegend from '../../components/map/MapLegend.jsx'
import ErrorBoundary from '../../components/ErrorBoundary.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import SimulationControls from '../components/SimulationControls.jsx'
import RouteProgressModal from '../components/RouteProgressModal.jsx'
import LocationLogCard from '../components/LocationLogCard.jsx'
import { useTracking } from '../../tracking/trackingContext.js'
import { useFleetTracking } from '../../tracking/useFleetTracking.js'
import { STATUS_LABELS, STATUS_TONES } from '../../services/trackingSimulation.js'
import { useData } from '../../store/dataContext.js'
import NoTrucksYet from '../components/NoTrucksYet.jsx'
import { formatCoords, formatTime, todayISO } from '../../utils/format.js'
import { exceptionOn } from '../../data/schedule.js'
import { isRouteCollectionDate, routeDaysLabel, truckOfRoute } from '../../store/fleet.js'
import '../components/AdminPage.css'
import './LiveTrackingPage.css'

// PDF pages 8-11 (Track, Live Tracking, View Route)
// Needs a truck: with none registered yet (e.g. a new, empty database) it shows how to start.
export default function LiveTrackingPage() {
  const { data } = useData()
  return data.truck ? <LiveTrackingPageContent /> : <NoTrucksYet title="Live Tracking" subtitle="Simulated truck positions (demo GPS)" />
}

function LiveTrackingPageContent() {
  const { route, state, progress, error, tickMs } = useTracking()
  const { data, setViewingTruck } = useData()
  const { truck } = data
  // Every truck with a route (simulated positions); the viewing truck is shown in detail.
  const fleet = useFleetTracking(data)
  const others = fleet
    .filter((f) => f.truck.id !== truck.id)
    .map((f) => ({ id: f.truck.id, routeName: f.route.name, path: f.route.stops.map((x) => x.coords), position: f.state.position, status: f.state.status }))
  const noRoute = (data.trucks ?? []).filter((t) => !fleet.some((f) => f.truck.id === t.id))
  // Routes that no truck drives yet: their pins are shown lighter on the map.
  const unassignedRoutes = (data.routes ?? []).filter((r) => !truckOfRoute(data, r.id) && r.stops?.length)
  const mapCenter = data.settings?.mapCenter ?? null
  const driver = data.drivers.find((d) => d.id === truck.driverId)
  const [routeOpen, setRouteOpen] = useState(false)
  const [focusRequest, setFocusRequest] = useState(null)

  const focus = (type) => setFocusRequest({ type, id: Date.now() })
  // The map area covered by this page's own panels (hint, map buttons, legend,
  // truck card), so "Whole Route" fits the route in the part that stays visible.
  // Panels below the map (narrow screens) cover nothing.
  const mapAreaRef = useRef(null)
  const fitPadding = useCallback(() => {
    const area = mapAreaRef.current
    if (!area) return null
    const box = area.getBoundingClientRect()
    const over = (selector) => {
      const el = area.querySelector(selector)
      return el && getComputedStyle(el).position === 'absolute' ? el.getBoundingClientRect() : null
    }
    const GAP = 16
    let top = 0
    let right = 0
    let bottom = 0
    const left = 56 // the + / - zoom buttons
    const hint = over('.lt-map-hint')
    if (hint) top = Math.max(top, hint.bottom - box.top + GAP)
    const legend = over('.lt-legend')
    if (legend) bottom = Math.max(bottom, box.bottom - legend.top + GAP)
    const card = over('.lt-detail')
    if (card) right = Math.max(right, box.right - card.left + GAP)
    // The Whole Route button: in the truck card's column when the card is on
    // the map, else in the top-right corner.
    const tools = over('.lt-map-tools')
    if (tools && card) right = Math.max(right, box.right - tools.left + GAP)
    else if (tools) top = Math.max(top, tools.bottom - box.top + GAP)
    return { topLeft: [left, top], bottomRight: [right, bottom] }
  }, [])

  // Whole Route sits just above the truck card (right edges aligned) while the
  // card is on the map; it follows the card as its height changes. Without
  // room above the card, it goes beside the card's top edge. When the card is
  // below the map (narrow screens), the button keeps its top-right corner.
  const [toolsPos, setToolsPos] = useState(null)
  useLayoutEffect(() => {
    const area = mapAreaRef.current
    const card = area?.querySelector('.lt-detail')
    const tools = area?.querySelector('.lt-map-tools')
    if (!area || !card || !tools) return undefined
    const place = () => {
      if (getComputedStyle(card).position !== 'absolute') return setToolsPos(null)
      const GAP = 10
      const right = area.clientWidth - (card.offsetLeft + card.offsetWidth)
      const top = card.offsetTop - tools.offsetHeight - GAP
      setToolsPos(top >= 12 ? { top, right } : { top: card.offsetTop, right: right + card.offsetWidth + GAP })
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(area)
    observer.observe(card)
    return () => observer.disconnect()
  }, [])
  const waitingStop = progress?.waitingAt ? route.stops.find((s) => s.id === progress.waitingAt) : null
  const statusBadge = waitingStop ? (
    <StatusBadge tone="amber">Waiting at stop</StatusBadge>
  ) : (
    <StatusBadge tone={STATUS_TONES[state.status]}>{STATUS_LABELS[state.status]}</StatusBadge>
  )
  // Current stop: where the truck is standing (or waiting). Next stop: the
  // next pickup point not yet recorded.
  const atStop = state.step === 0 && state.legIndex > 0 && state.status !== 'idle'
  const currentStop = waitingStop ?? (atStop ? route.stops[state.legIndex] : null)
  const fromIndex = currentStop ? route.stops.indexOf(currentStop) : state.legIndex
  const nextStop = route.stops.slice(fromIndex + 1).find((s) => s.households > 0 && !['collected', 'missed'].includes(progress?.statusOf(s)))

  return (
    <div className="admin-page lt-page">
      <header className="admin-page__header">
        <div>
          <p className="admin-page__eyebrow">
            Fleet Operations / <b>Live Tracking</b>
          </p>
          <h1>Live Tracking</h1>
        </div>
        <div className="admin-page__actions">
          <StatusBadge tone={(isRouteCollectionDate(data, data.route, todayISO()) && !exceptionOn(todayISO(), data.scheduleExceptions)) ? 'green' : 'gray'}>
            {(isRouteCollectionDate(data, data.route, todayISO()) && !exceptionOn(todayISO(), data.scheduleExceptions))
              ? 'Collection day today'
              : exceptionOn(todayISO(), data.scheduleExceptions)
                ? `No collection today · ${exceptionOn(todayISO(), data.scheduleExceptions).reason}`
                : `No collection today · ${routeDaysLabel(data.route)}`}
          </StatusBadge>
          <StatusBadge tone="amber">SIMULATED GPS — DEMO MODE</StatusBadge>
          <SimulationControls />
        </div>
      </header>

      {waitingStop && (
        <div className="ct-alert" role="status">
          <span>
            The demo truck is waiting at <strong>{waitingStop.name}</strong> until the driver (or the office, in
            Collection Monitoring) records this pickup point as collected or missed.
          </span>
        </div>
      )}

      {!route.coordinatesVerified && (
        <div className="ct-alert ct-alert--warning">
          <span>
            <strong>Demo route:</strong> stop positions are illustrative and are not verified locations in
            the barangay. The truck position is simulated, not real GPS.
          </span>
        </div>
      )}

      {error ? (
        // No route for this truck: the map still shows the area (saved map
        // centre), the other trucks and any routes without a truck yet.
        <section className="ct-card lt-map-area">
          <ErrorBoundary fallback={<div className="ct-empty lt-map">The map could not be displayed. Try refreshing the page.</div>}>
            <TrackingMap
              className="lt-map"
              route={route}
              state={state}
              progress={progress}
              truckLabel={truck.id}
              otherTrucks={others}
              extraRoutes={unassignedRoutes}
              mapCenter={mapCenter}
              notice={`${truck.id} has no collection route yet.${unassignedRoutes.length ? ' Routes without a truck are shown in grey; assign one in Truck Management.' : ''}`}
            />
          </ErrorBoundary>
          <MapLegend className="lt-legend" />
        </section>
      ) : (
        <div className="lt-body">
          {/* Every truck; the selected one is shown in detail on the map. */}
          <aside className="ct-card lt-list" aria-label="Trucks">
            <div className="lt-list__head">
              <strong>Trucks</strong>
              <span className="ct-tag">{(data.trucks ?? []).length} registered</span>
            </div>
            {fleet
              .filter((f) => f.truck.id !== truck.id)
              .map((f) => (
                <button key={f.truck.id} type="button" className="lt-truck lt-truck--other" onClick={() => setViewingTruck(f.truck.id)} aria-label={`Show ${f.truck.id} in detail`}>
                  <div className="lt-truck__row">
                    <strong>{f.truck.id}</strong>
                    <StatusBadge tone={STATUS_TONES[f.state.status]}>{STATUS_LABELS[f.state.status]}</StatusBadge>
                  </div>
                  <div className="lt-truck__meta">
                    <span>{f.driver?.name ?? 'Driver unassigned'}</span>
                    <span>{f.route.shortName || f.route.name}</span>
                  </div>
                  <small>
                    {f.progress.collected} of {f.progress.total} stops collected
                  </small>
                </button>
              ))}
            {noRoute.length > 0 && <p className="lt-list__foot">No route (not on the map): {noRoute.map((t) => t.id).join(', ')}</p>}
            <div className="lt-truck is-selected">
              <div className="lt-truck__row">
                <strong>{truck.id}</strong>
                {statusBadge}
                <span className="lt-truck__speed">{state.speedKmh} km/h</span>
              </div>
              <small>
                {truck.type} · {truck.plateNumber}
              </small>
              <div className="lt-truck__meta">
                <span>{driver?.name ?? 'Driver unassigned'}</span>
                <span>{route.shortName || route.name}</span>
              </div>
              <small className="lt-truck__updated">
                {state.updatedAt ? `Updated ${formatTime(state.updatedAt)} (simulated)` : 'Waiting for simulation'}
              </small>
            </div>
            <p className="lt-list__foot">
              {progress.collected} of {progress.total} stops collected
            </p>
          </aside>

          <section className="ct-card lt-map-area" ref={mapAreaRef}>
            <ErrorBoundary
              fallback={
                <div className="ct-empty lt-map">
                  The map could not be displayed. Try refreshing the page.
                </div>
              }
            >
              <TrackingMap
                className="lt-map"
                route={route}
                state={state}
                progress={progress}
                focusRequest={focusRequest}
                truckLabel={truck.id}
                otherTrucks={others}
                extraRoutes={unassignedRoutes}
                mapCenter={mapCenter}
                fitPadding={fitPadding}
              />
            </ErrorBoundary>

            {state.status === 'idle' && (
              <div className="lt-map-hint" role="status">
                Simulation not started. Press <strong>Start Simulation</strong> to move {truck.id} along the
                demo route.
              </div>
            )}

            <div className="lt-map-tools" style={toolsPos ?? undefined}>
              <button type="button" className="ct-btn ct-btn--secondary" onClick={() => focus('route')} disabled={!route?.stops?.length}>
                <Maximize2 size={15} /> Whole Route
              </button>
            </div>

            <MapLegend className="lt-legend" />

            {/* Truck detail card (PDF page 9, bottom right) */}
            <article
              className="ct-card lt-detail"
              aria-label={`${truck.id} details`}
              data-leg={state.legIndex}
              data-step={state.step}
            >
              <header className="lt-detail__head">
                <span className="ct-logo" style={{ width: 36, height: 36 }}>
                  <Truck size={18} />
                </span>
                <div>
                  <strong>
                    {truck.id} <span className="ct-mono">{truck.plateNumber}</span>
                  </strong>
                  <small>{truck.type} (Barangay Truck)</small>
                </div>
                {statusBadge}
              </header>

              <div className="lt-detail__driver">
                <span className="admin-avatar admin-avatar--small">{driver?.initials ?? '—'}</span>
                <div>
                  <strong>{driver?.name ?? 'Unassigned'}</strong>
                  <small>Assigned Driver</small>
                </div>
                {driver && (
                  <span className="lt-detail__phone">
                    <Phone size={13} /> {driver.phone}
                  </span>
                )}
              </div>

              <div className="lt-detail__grid">
                <div>
                  <small>Assigned Route</small>
                  <strong>{route.shortName || route.name}</strong>
                </div>
                <div>
                  <small>Current Speed</small>
                  <strong>
                    <Gauge size={14} /> {state.speedKmh} km/h
                  </strong>
                </div>
              </div>

              <dl className="ct-kv lt-detail__kv">
                <dt>GPS Source</dt>
                <dd className="lt-amber">Simulated location (demo mode)</dd>
                <dt>Position</dt>
                <dd className="ct-mono" data-testid="truck-position">
                  {formatCoords(state.position)}
                </dd>
                <dt>Current stop</dt>
                <dd>{currentStop?.name ?? (state.status === 'idle' ? 'At the depot' : 'Driving')}</dd>
                <dt>Next stop</dt>
                <dd>{nextStop?.name ?? '—'}</dd>
                <dt>Last update</dt>
                <dd>{formatTime(state.updatedAt)}</dd>
              </dl>

              <div className="lt-detail__progress">
                <div>
                  <span>Collection Progress</span>
                  <strong>
                    {progress.percent}% ({progress.collected} / {progress.total} stops)
                  </strong>
                </div>
                <div className="ct-progress">
                  <span style={{ width: `${progress.percent}%` }} />
                </div>
              </div>

              <div className="lt-detail__actions">
                <button type="button" className="ct-btn ct-btn--primary" onClick={() => setRouteOpen(true)}>
                  <RouteIcon size={15} /> View Route
                </button>
                <button type="button" className="ct-btn ct-btn--secondary" onClick={() => focus('truck')}>
                  <Crosshair size={15} /> Center on Map
                </button>
              </div>
            </article>
          </section>
        </div>
      )}

      {!error && <LocationLogCard refreshKey={`${data.simulation.status}-${data.activeRunId}-${progress?.collected}-${progress?.waitingAt}`} />}

      <footer className="lt-statusbar">
        <span>● Simulated GPS · updates every {tickMs / 1000}s</span>
        <span>{route.coordinatesVerified ? 'Verified route coordinates' : 'Demo route · coordinates not verified'}</span>
        <span>Map data © OpenStreetMap contributors</span>
      </footer>

      {routeOpen && <RouteProgressModal truckId={truck.id} onClose={() => setRouteOpen(false)} />}
    </div>
  )
}
