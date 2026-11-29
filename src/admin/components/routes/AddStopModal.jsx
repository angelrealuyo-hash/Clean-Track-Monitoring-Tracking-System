import { useState } from 'react'
import { MapPinPlus } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'
import { isCollectionStop } from '../../../services/trackingSimulation.js'
import CoordinatePicker from './CoordinatePicker.jsx'
import PurokNotice from './PurokNotice.jsx'

// Add a pickup point: name, purok, households, and its place on the map
// (click the map, drag the pin, or type latitude and longitude).
export default function AddStopModal({ route, puroks, mapCenter, purokSharedWith, onSave, onClose }) {
  const pickups = route.stops.filter(isCollectionStop)
  const [form, setForm] = useState({ name: '', purok: puroks[0], households: '20', afterId: pickups.at(-1)?.id ?? route.stops[0].id })
  const [coords, setCoords] = useState(null)
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  function submit(e) {
    e.preventDefault()
    const errs = {}
    if (form.name.trim().length < 3) errs.name = 'Enter a name people will recognise (e.g. a street corner).'
    const households = Number(form.households)
    if (!Number.isInteger(households) || households < 1 || households > 500) errs.households = 'Enter 1 to 500 households.'
    if (!coords) errs.coords = 'Click the map where the truck should stop, or type the latitude and longitude.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    onSave({ name: form.name.trim(), purok: form.purok, households, coords, afterId: form.afterId })
  }

  return (
    <Modal
      title="Add Pickup Point"
      subtitle="Where residents bring their garbage bags"
      icon={MapPinPlus}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="add-stop-form" className="ct-btn ct-btn--primary">
            Add to Route
          </button>
        </>
      }
    >
      <form id="add-stop-form" onSubmit={submit} noValidate>
        <Field label="Pickup point name" htmlFor="as-name" required error={errors.name}>
          <input id="as-name" className="ct-input" placeholder="e.g. Sampaguita St. corner" value={form.name} onChange={set('name')} aria-invalid={!!errors.name} />
        </Field>
        <div className="ct-form-grid">
          <Field label="Purok" htmlFor="as-purok">
            <select id="as-purok" className="ct-input" value={form.purok} onChange={set('purok')}>
              {puroks.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </Field>
          <Field label="Households (approx.)" htmlFor="as-hh" required error={errors.households}>
            <input id="as-hh" className="ct-input" type="number" min="1" max="500" value={form.households} onChange={set('households')} aria-invalid={!!errors.households} />
          </Field>
        </div>
        <Field label="Comes after" htmlFor="as-after" hint="Position in the driving order.">
          <select id="as-after" className="ct-input" value={form.afterId} onChange={set('afterId')}>
            {route.stops.slice(0, -1).map((s, i) => (
              <option key={s.id} value={s.id}>
                {i + 1}. {s.name}
              </option>
            ))}
          </select>
        </Field>
        <PurokNotice route={purokSharedWith?.(form.purok)} purok={form.purok} />
        <CoordinatePicker
          id="as-loc"
          label="Location"
          value={coords}
          points={route.stops}
          mapCenter={mapCenter}
          error={errors.coords}
          onChange={(c) => {
            setCoords(c)
            if (c) setErrors((er) => ({ ...er, coords: undefined }))
          }}
        />
      </form>
    </Modal>
  )
}
