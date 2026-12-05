import { useState } from 'react'
import { MapPin } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'
import { isCollectionStop } from '../../../services/trackingSimulation.js'
import CoordinatePicker from './CoordinatePicker.jsx'
import PurokNotice from './PurokNotice.jsx'

const samePlace = (a, b) => Boolean(a && b && a[0] === b[0] && a[1] === b[1])

// Edits a stop: name, purok, households, and its place on the map (click,
// drag the pin, or type latitude and longitude). Moving the start depot can
// move the end depot with it, since routes usually start and end at one yard.
export default function EditStopModal({ stop, number, route, puroks, mapCenter, purokSharedWith, simRunning, onSave, onClose }) {
  const depot = !isCollectionStop(stop)
  const stops = route?.stops ?? []
  const endDepot = stops.length > 1 ? stops.at(-1) : null
  const isStartDepot = depot && stops[0]?.id === stop.id && endDepot && endDepot.id !== stop.id
  const [form, setForm] = useState({ name: stop.name, purok: stop.purok, households: String(stop.households) })
  const [coords, setCoords] = useState(stop.coords)
  const [moveEnd, setMoveEnd] = useState(Boolean(isStartDepot && samePlace(stop.coords, endDepot.coords)))
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))
  const moved = !samePlace(coords, stop.coords)

  function submit(e) {
    e.preventDefault()
    const errs = {}
    if (form.name.trim().length < 3) errs.name = 'Stop name is required.'
    const households = Number(form.households)
    if (!depot && (!Number.isInteger(households) || households < 1 || households > 500)) errs.households = 'Enter 1 to 500 households.'
    if (!coords) errs.coords = 'Enter a valid latitude (-90 to 90) and longitude (-180 to 180), or click the map.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    const patch = depot ? { name: form.name.trim() } : { name: form.name.trim(), purok: form.purok, households }
    if (moved) patch.coords = coords
    onSave(patch, { moveEndDepot: Boolean(isStartDepot && moved && moveEnd) })
  }

  return (
    <Modal
      title={depot ? `Edit ${stop.name}` : `Edit Stop ${number}`}
      subtitle={depot ? 'Depot (start/end point)' : 'Collection stop'}
      icon={MapPin}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="stop-form" className="ct-btn ct-btn--primary">
            Save Stop
          </button>
        </>
      }
    >
      <form id="stop-form" onSubmit={submit} noValidate>
        <Field label="Stop Name" htmlFor="s-name" required error={errors.name}>
          <input id="s-name" className="ct-input" value={form.name} onChange={set('name')} aria-invalid={!!errors.name} />
        </Field>
        {!depot && (
          <div className="ct-form-grid">
            <Field label="Purok" htmlFor="s-purok">
              <select id="s-purok" className="ct-input" value={form.purok} onChange={set('purok')}>
                {puroks.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </Field>
            <Field label="Households that bring bags here" htmlFor="s-bins" required error={errors.households}>
              <input id="s-bins" className="ct-input" type="number" min="1" max="500" value={form.households} onChange={set('households')} aria-invalid={!!errors.households} />
            </Field>
          </div>
        )}
        {!depot && <PurokNotice route={purokSharedWith?.(form.purok)} purok={form.purok} />}
        <CoordinatePicker
          id="s-loc"
          label="Location"
          value={coords}
          points={stops.filter((s) => s.id !== stop.id)}
          mapCenter={mapCenter}
          error={errors.coords}
          hint={`Saved location: ${stop.coords.join(', ')}. Click the map, drag the pin, or type new values.`}
          onChange={(c) => {
            setCoords(c)
            if (c) setErrors((er) => ({ ...er, coords: undefined }))
          }}
        />
        {isStartDepot && (
          <label className="ct-checkbox">
            <input type="checkbox" checked={moveEnd} onChange={(e) => setMoveEnd(e.target.checked)} />
            Move the end depot ({endDepot.name}) to the same place
          </label>
        )}
        {simRunning && (
          <div className="ct-alert ct-alert--warning">Saving restarts the running tracking simulation from the depot.</div>
        )}
      </form>
    </Modal>
  )
}
