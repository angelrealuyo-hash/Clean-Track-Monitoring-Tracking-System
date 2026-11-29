// Leaflet + OpenStreetMap map that DRAWS the tracking state it is given:
// route line, stop markers and the truck. It has no timer of its own.
import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleMarker, MapContainer, Marker, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { stopStatusLabels, stopStyles, truckIcon } from './mapIcons.js'
import { TILE_REFERRER_POLICY, tileProviders } from '../../config/mapTiles.js'
import { isCoordinate, mapStartView } from '../../data/mapCenter.js'
import './TrackingMap.css'

// Screen readers: the truck marker is announced by name (Leaflet leaves it unnamed).
const labelled = (label) => ({ add: (e) => e.target.getElement()?.setAttribute('aria-label', label) })

const ROUTE_PADDING = [36, 36]

// Keeps the map sized correctly when its box changes size (sidebar opening,
// phone rotation, window resize), and pauses the truck's glide animation while
// the map itself is zooming or flying so the marker does not lag behind.
function MapBehaviors() {
  const map = useMap()
  useEffect(() => {
    const el = map.getContainer()
    const observer = new ResizeObserver(() => map.invalidateSize())
    observer.observe(el)
    const startMove = () => el.classList.add('is-moving')
    const endMove = () => el.classList.remove('is-moving')
    map.on('zoomstart', startMove)
    map.on('zoomend', endMove)
    return () => {
      observer.disconnect()
      map.off('zoomstart', startMove)
      map.off('zoomend', endMove)
    }
  }, [map])
  return null
}

// "Whole Route" never zooms in closer than this (short routes stay readable)
// and fits in quarter zoom steps, so it does not zoom out further than needed.
const WHOLE_ROUTE_MAX_ZOOM = 18
const WHOLE_ROUTE_ZOOM_STEP = 0.25

// Moves the view when the page asks: { type: 'truck' | 'route', id }
// - 'route' fits every stop of the route (depots and pickup points), inside the
//   part of the map not covered by the page's own panels (fitPadding).
// Only the view moves: the simulated truck keeps running.
function MapFocus({ request, bounds, position, fitPadding }) {
  const map = useMap()
  const positionRef = useRef(position)

  useEffect(() => {
    positionRef.current = position
  })

  useEffect(() => {
    if (!request) return
    const pos = positionRef.current
    if (request.type === 'truck' && pos) {
      map.flyTo([pos.lat, pos.lng], Math.max(map.getZoom(), 17), { duration: 0.8 })
    } else if (bounds) {
      const { center, zoom } = fitView(map, bounds, safePadding(map, fitPadding?.()))
      map.flyTo(center, zoom, { duration: 0.8 })
    }
  }, [request, map, bounds, fitPadding])

  return null
}

// The closest view that shows every point of `bounds` inside the free part of
// the map (between the paddings), in quarter zoom steps, never closer than
// WHOLE_ROUTE_MAX_ZOOM. Works out the centre so the route sits in that free part.
function fitView(map, bounds, pad) {
  const tl = L.point(pad.topLeft)
  const br = L.point(pad.bottomRight)
  const room = map.getSize().subtract(tl).subtract(br)
  const z0 = map.getZoom()
  const span = map.project(bounds.getSouthEast(), z0).subtract(map.project(bounds.getNorthWest(), z0))
  // A single point (or all stops in one place) has no span: use the closest allowed zoom.
  const scale = Math.min(span.x > 0 ? room.x / span.x : Infinity, span.y > 0 ? room.y / span.y : Infinity)
  const exact = Number.isFinite(scale) ? map.getScaleZoom(scale, z0) : WHOLE_ROUTE_MAX_ZOOM
  const zoom = Math.max(map.getMinZoom(), Math.min(WHOLE_ROUTE_MAX_ZOOM, Math.floor(exact / WHOLE_ROUTE_ZOOM_STEP) * WHOLE_ROUTE_ZOOM_STEP))
  const middle = map.project(bounds.getSouthWest(), zoom).add(map.project(bounds.getNorthEast(), zoom)).divideBy(2)
  return { center: map.unproject(middle.add(br.subtract(tl).divideBy(2)), zoom), zoom }
}

// Padding (px) around the route: at least ROUTE_PADDING, plus what the page's
// panels cover, but never so much that no room is left for the route.
function safePadding(map, wanted) {
  const size = map.getSize()
  const tl = [Math.max(ROUTE_PADDING[0], wanted?.topLeft?.[0] ?? 0), Math.max(ROUTE_PADDING[1], wanted?.topLeft?.[1] ?? 0)]
  const br = [Math.max(ROUTE_PADDING[0], wanted?.bottomRight?.[0] ?? 0), Math.max(ROUTE_PADDING[1], wanted?.bottomRight?.[1] ?? 0)]
  const MIN_ROOM = 160
  if (size.x - tl[0] - br[0] < MIN_ROOM) [tl[0], br[0]] = [ROUTE_PADDING[0], ROUTE_PADDING[0]]
  if (size.y - tl[1] - br[1] < MIN_ROOM) [tl[1], br[1]] = [ROUTE_PADDING[1], ROUTE_PADDING[1]]
  return { topLeft: tl, bottomRight: br }
}

// otherTrucks (optional): [{ id, path, position, status }] drawn lighter, so
// every truck is visible on one map while one truck is shown in detail.
// notice (optional): why there is no route to draw (e.g. "No collection route
// is set up for this truck yet."). The map is still shown, opened on the
// saved map centre (mapCenter, Settings → General → Map Centre), with the
// notice on top, so other trucks and the area stay visible.
// extraRoutes (optional): routes without a truck yet, drawn lighter.
// fitPadding (optional): () => { topLeft: [x, y], bottomRight: [x, y] } in px,
// the map area the page covers with its own panels (used by "Whole Route").
export default function TrackingMap({ route, state, progress, focusRequest, truckLabel, otherTrucks = [], extraRoutes = [], mapCenter = null, notice = null, fitPadding = null, className = '' }) {
  // 'loading' until the first map tile arrives; 'error' if no provider works.
  const [tiles, setTiles] = useState('loading')
  // Which entry of tileProviders is in use. Moves to the next one if the
  // current one fails before showing any tile.
  const [providerIndex, setProviderIndex] = useState(0)
  const provider = tileProviders[providerIndex]

  // A route to draw in detail: at least one stop with a valid location and no notice.
  const stops = useMemo(() => (notice ? [] : (route?.stops ?? []).filter((s) => isCoordinate(s.coords))), [route, notice])
  const hasRoute = stops.length > 0
  const bounds = useMemo(() => (hasRoute ? L.latLngBounds(stops.map((s) => s.coords)) : null), [hasRoute, stops])
  const fullPath = useMemo(() => stops.map((s) => s.coords), [stops])
  // Where the map opens: the route; else the other routes/trucks on it; else
  // the saved map centre; else a whole-country view (no location is guessed).
  const startView = useMemo(
    () =>
      hasRoute
        ? { bounds, boundsOptions: { padding: ROUTE_PADDING } }
        : mapStartView([...otherTrucks.flatMap((t) => t.path ?? []), ...extraRoutes.flatMap((r) => r.stops.map((s) => s.coords))], mapCenter).props,
    // Only when the map opens (it is re-opened when the route changes, see the key below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hasRoute, bounds],
  )

  const truckPos = hasRoute && state.position ? [state.position.lat, state.position.lng] : null
  const travelledPath =
    state.status === 'idle' || !truckPos
      ? []
      : [...stops.slice(0, state.legIndex + 1).map((s) => s.coords), truckPos]

  // True once any tile has shown; after that, a single bad tile is ignored.
  const anyTileLoaded = useRef(false)

  const tileEvents = useMemo(
    () => ({
      tileload: () => {
        anyTileLoaded.current = true
        setTiles('ready')
      },
      tileerror: () => {
        if (anyTileLoaded.current) return
        if (providerIndex < tileProviders.length - 1) {
          // Only switch once per failing provider, even if many tiles fail.
          setProviderIndex((i) => (i === providerIndex ? i + 1 : i))
        } else {
          setTiles('error')
        }
      },
    }),
    [providerIndex],
  )

  return (
    <div className={`ct-map ${className}`}>
      {/* Re-opened (and re-fitted) when the route shown changes. */}
      <MapContainer key={hasRoute ? `route-${route.id ?? 'demo'}` : 'no-route'} {...startView} className="ct-map__leaflet">
        <TileLayer
          key={provider.id}
          url={provider.url}
          subdomains={provider.subdomains}
          attribution={provider.attribution}
          maxZoom={provider.maxZoom}
          // Required by OpenStreetMap; see config/mapTiles.js
          referrerPolicy={TILE_REFERRER_POLICY}
          eventHandlers={tileEvents}
        />

        {/* Routes without a truck yet: lighter line and pickup points. */}
        {extraRoutes.map((r) => (
          <Polyline key={`extra-${r.id}`} positions={r.stops.map((s) => s.coords)} pathOptions={{ color: '#6b7f74', weight: 3, opacity: 0.5, dashArray: '4 8' }} />
        ))}
        {extraRoutes.flatMap((r) =>
          r.stops
            .filter((stop, i) => !(i === r.stops.length - 1 && stop.households === 0 && r.stops[0]?.coords.join() === stop.coords.join()))
            .map((stop) => (
              <CircleMarker key={`extra-${stop.id}`} center={stop.coords} radius={stop.households > 0 ? 6 : 5} pathOptions={{ color: '#6b7f74', weight: 2, fillColor: '#fff', fillOpacity: 1 }}>
                <Tooltip>
                  <strong>{stop.name}</strong>
                  <br />
                  {r.name} · no truck yet
                </Tooltip>
              </CircleMarker>
            )),
        )}

        {/* Planned route (dashed) and the part already driven (solid). */}
        {hasRoute && <Polyline positions={fullPath} pathOptions={{ color: '#17704a', weight: 4, opacity: 0.45, dashArray: '6 8' }} />}
        {travelledPath.length > 1 && (
          <Polyline positions={travelledPath} pathOptions={{ color: '#064e32', weight: 5, opacity: 0.9 }} />
        )}

        {stops.map((stop, i) => {
          const status = progress?.statusOf(stop) ?? (stop.households > 0 ? 'pending' : 'depot')
          // The end depot sits on the start depot; skip drawing it twice.
          if (i === stops.length - 1 && status === 'depot') return null
          return (
            <CircleMarker key={stop.id} center={stop.coords} pathOptions={stopStyles[status]} radius={stopStyles[status].radius}>
              <Tooltip>
                <strong>{stop.name}</strong>
                <br />
                {stop.purok} · {stopStatusLabels[status]}
                {stop.households > 0 && ` · ${stop.households} households`}
              </Tooltip>
            </CircleMarker>
          )
        })}

        {otherTrucks.map((t) => (
          <Polyline key={`path-${t.id}`} positions={t.path} pathOptions={{ color: '#6b7f74', weight: 3, opacity: 0.35, dashArray: '4 8' }} />
        ))}
        {otherTrucks
          .filter((t) => t.position)
          .map((t) => (
            <Marker key={t.id} position={[t.position.lat, t.position.lng]} icon={truckIcon(t.status)} opacity={0.75} zIndexOffset={900} eventHandlers={labelled(`Truck ${t.id}, simulated position`)}>
              <Tooltip direction="top" offset={[0, -18]}>
                {t.id} · {t.routeName} · simulated position
              </Tooltip>
            </Marker>
          ))}

        {truckPos && (
          <Marker position={truckPos} icon={truckIcon(state.status)} zIndexOffset={1000} eventHandlers={labelled(`Truck ${truckLabel ?? ''}, simulated position`)}>
            <Tooltip direction="top" offset={[0, -18]}>
              {truckLabel} · simulated position
            </Tooltip>
          </Marker>
        )}

        <MapBehaviors />
        <MapFocus request={focusRequest} bounds={bounds} position={state.position} fitPadding={fitPadding} />
      </MapContainer>

      {notice && (
        <div className="ct-map__notice" role="status">
          {notice}
        </div>
      )}
      {tiles === 'loading' && (
        <div className="ct-map__loading" role="status">
          Loading map…
        </div>
      )}
      {tiles === 'error' && (
        <div className="ct-map__banner" role="alert">
          The map background could not load. Check the internet connection. The route and truck are
          still shown.
        </div>
      )}
    </div>
  )
}
