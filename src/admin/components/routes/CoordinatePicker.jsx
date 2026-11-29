import { useEffect, useRef, useState } from 'react'
import { CircleMarker, MapContainer, Marker, Polyline, TileLayer, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { TILE_REFERRER_POLICY, tileProviders } from '../../../config/mapTiles.js'
import { mapStartView, parseCoordinate } from '../../../data/mapCenter.js'
import '../../../components/map/TrackingMap.css'
import './AddStopModal.css'

const pin = L.divIcon({ className: 'add-stop-pin', html: '<span></span>', iconSize: [22, 22], iconAnchor: [11, 11] })
const round6 = (n) => Number(n.toFixed(6))

function ClickToPlace({ onPick }) {
  useMapEvents({ click: (e) => onPick([round6(e.latlng.lat), round6(e.latlng.lng)]) })
  return null
}

// Brings a typed location into view (clicks and drags are already in view).
function FollowTyped({ target }) {
  const map = useMap()
  useEffect(() => {
    if (target && !map.getBounds().contains(target)) map.panTo(target)
  }, [map, target])
  return null
}

// Pick a location: click the map, drag the pin, or type the latitude and
// longitude (e.g. copied from a map app). Values have 6 decimals (~10 cm).
// `points` are the route's other stops, drawn for reference.
export default function CoordinatePicker({ id, label, value, onChange, points = [], mapCenter = null, error, hint }) {
  const [text, setText] = useState({ lat: value ? String(value[0]) : '', lng: value ? String(value[1]) : '' })
  const [typed, setTyped] = useState(null)
  const markerRef = useRef(null)
  const provider = tileProviders[0]
  // Where the map opens: the route's points (and the chosen spot), else the
  // configured map centre, else a whole-country view (no location is guessed).
  // Computed once: the map keeps its own position after it opens.
  const [view] = useState(() => mapStartView([...points.map((p) => p.coords), ...(value ? [value] : [])], mapCenter))

  const pick = (coords) => {
    setText({ lat: String(coords[0]), lng: String(coords[1]) })
    onChange(coords)
  }
  const type = (key) => (e) => {
    const next = { ...text, [key]: e.target.value }
    setText(next)
    const lat = parseCoordinate(next.lat, 90)
    const lng = parseCoordinate(next.lng, 180)
    const coords = lat !== null && lng !== null ? [round6(lat), round6(lng)] : null
    onChange(coords)
    if (coords) setTyped(coords)
  }

  return (
    <div className="ct-field">
      <span className="ct-label" id={`${id}-label`}>
        {label} *
      </span>
      <div className="ct-map add-stop-map" aria-labelledby={`${id}-label`}>
        <MapContainer {...view.props} className="ct-map__leaflet" scrollWheelZoom>
          <TileLayer url={provider.url} attribution={provider.attribution} maxZoom={provider.maxZoom} referrerPolicy={TILE_REFERRER_POLICY} />
          {points.length > 1 && <Polyline positions={points.map((p) => p.coords)} pathOptions={{ color: '#17704a', weight: 3, opacity: 0.5, dashArray: '6 8' }} />}
          {points.map((p) => (
            <CircleMarker key={p.id} center={p.coords} radius={5} pathOptions={{ color: '#17704a', fillColor: '#fff', fillOpacity: 1, weight: 2 }} />
          ))}
          {value && (
            <Marker
              position={value}
              icon={pin}
              draggable
              ref={markerRef}
              eventHandlers={{ dragend: () => { const p = markerRef.current?.getLatLng(); if (p) pick([round6(p.lat), round6(p.lng)]) } }}
            />
          )}
          <ClickToPlace onPick={pick} />
          <FollowTyped target={typed} />
        </MapContainer>
      </div>
      <div className="ct-form-grid coord-fields">
        <label className="ct-field" htmlFor={`${id}-lat`}>
          <span className="ct-label">Latitude</span>
          <input id={`${id}-lat`} className="ct-input" inputMode="decimal" placeholder="e.g. 14.123456" value={text.lat} onChange={type('lat')} aria-invalid={!!error} />
        </label>
        <label className="ct-field" htmlFor={`${id}-lng`}>
          <span className="ct-label">Longitude</span>
          <input id={`${id}-lng`} className="ct-input" inputMode="decimal" placeholder="e.g. 121.123456" value={text.lng} onChange={type('lng')} aria-invalid={!!error} />
        </label>
      </div>
      {error ? (
        <span className="ct-field__error" role="alert">
          {error}
        </span>
      ) : (
        <span className="ct-field__hint">
          {hint ?? 'Click the map, drag the pin, or type the latitude and longitude.'} {view.overview ? 'The map centre is not set yet (Settings → General → Map Centre), so the map shows the whole country.' : ''}
        </span>
      )}
    </div>
  )
}
