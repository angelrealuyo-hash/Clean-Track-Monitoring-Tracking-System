// Where maps open. CleanTrack does not guess the barangay's location: the
// admin sets the map centre (Settings → General → Map Centre) from verified coordinates. Until
// then, maps fit the route's own points, or show the whole country.

// Whole-country overview, used only while no map centre and no points exist.
export const COUNTRY_VIEW = Object.freeze({ center: [12.8797, 121.774], zoom: 5 })

/** A latitude/longitude typed by a person: a number within ±limit, else null. */
export function parseCoordinate(text, limit) {
  const t = String(text ?? '').trim()
  if (!/^-?\d{1,3}(\.\d+)?$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null
}

/** A usable [latitude, longitude] pair. */
export const isCoordinate = (c) =>
  Array.isArray(c) && c.length === 2 && c.every(Number.isFinite) && Math.abs(c[0]) <= 90 && Math.abs(c[1]) <= 180

/**
 * Leaflet start view for these points: fit them (2+ different points), zoom in
 * on one point, else the configured map centre, else the country overview.
 * Returns { props, overview } where props go to <MapContainer>.
 */
export function mapStartView(points, mapCenter) {
  const pts = points.filter(isCoordinate)
  const distinct = new Set(pts.map((p) => p.join(','))).size
  if (distinct >= 2) {
    const lats = pts.map((p) => p[0])
    const lngs = pts.map((p) => p[1])
    return { props: { bounds: [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]], boundsOptions: { padding: [30, 30] } }, overview: false }
  }
  if (distinct === 1) return { props: { center: pts[0], zoom: 17 }, overview: false }
  if (isCoordinate(mapCenter)) return { props: { center: mapCenter, zoom: 16 }, overview: false }
  return { props: { ...COUNTRY_VIEW }, overview: true }
}
