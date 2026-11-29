import { useState } from 'react'
import { Route as RouteIcon } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'
import { to12h } from '../../../utils/format.js'
import CoordinatePicker from './CoordinatePicker.jsx'

// A new collection route: its name as the barangay calls it (e.g. M.L.Q.) and
// its depot (where the truck starts and ends). Pickup points, schedules and
// its truck are added afterwards.
export default function AddRouteModal({ routes, mapCenter, onSave, onClose }) {
  // Suggest the first route's depot (one yard for every truck is common);
  // with no route yet, the office places it.
  const suggested = routes[0]?.stops?.[0]?.coords ?? null
  const [form, setForm] = useState({ name: '', shortName: '', start: '' })
  const [depot, setDepot] = useState(suggested)
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  function submit(e) {
    e.preventDefault()
    const errs = {}
    const name = form.name.trim().replace(/\s+/g, ' ')
    if (name.length < 3) errs.name = 'Enter the route name (at least 3 characters).'
    else if (routes.some((r) => r.name.toLowerCase() === name.toLowerCase())) errs.name = `There is already a route called ${name}.`
    if (!depot) errs.depot = 'Place the depot on the map, or type its latitude and longitude.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    onSave({ name, shortName: form.shortName.trim(), startTime: form.start ? to12h(form.start) : '', depot })
  }

  return (
    <Modal
      title="Add Route"
      subtitle="A collection route with its own truck and schedule"
      icon={RouteIcon}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="add-route-form" className="ct-btn ct-btn--primary">
            Add Route
          </button>
        </>
      }
    >
      <form id="add-route-form" onSubmit={submit} noValidate>
        <div className="ct-form-grid">
          <Field label="Route Name" htmlFor="ar-name" required error={errors.name} className="is-wide">
            <input id="ar-name" className="ct-input" maxLength={80} value={form.name} onChange={set('name')} placeholder="As the barangay names it" aria-invalid={!!errors.name} />
          </Field>
          <Field label="Short Name" htmlFor="ar-short" hint="Optional">
            <input id="ar-short" className="ct-input" maxLength={40} value={form.shortName} onChange={set('shortName')} />
          </Field>
          <Field label="Daily Start" htmlFor="ar-start" hint="Optional">
            <input id="ar-start" className="ct-input" type="time" value={form.start} onChange={set('start')} />
          </Field>
        </div>
        <CoordinatePicker
          id="ar-depot"
          label="Depot (start and end of the route)"
          value={depot}
          points={(routes[0]?.stops ?? []).slice(0, 1)}
          mapCenter={mapCenter}
          error={errors.depot}
          hint={suggested ? 'Starts at the first route’s depot. Click the map, drag the pin, or type new values to change it.' : 'Click the map, drag the pin, or type the latitude and longitude.'}
          onChange={(c) => {
            setDepot(c)
            if (c) setErrors((er) => ({ ...er, depot: undefined }))
          }}
        />
      </form>
    </Modal>
  )
}
