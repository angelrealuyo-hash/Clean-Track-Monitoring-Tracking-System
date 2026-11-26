import { useState } from 'react'
import { Route as RouteIcon } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'
import { to12h } from '../../../utils/format.js'

// A new collection route: its name as the barangay calls it (e.g. M.L.Q.).
// It starts with a start and end depot; pickup points, schedules and its
// truck are added afterwards.
export default function AddRouteModal({ routes, onSave, onClose }) {
  const [form, setForm] = useState({ name: '', shortName: '', start: '' })
  const [error, setError] = useState('')
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  function submit(e) {
    e.preventDefault()
    const name = form.name.trim().replace(/\s+/g, ' ')
    if (name.length < 3) return setError('Enter the route name (at least 3 characters).')
    if (routes.some((r) => r.name.toLowerCase() === name.toLowerCase())) return setError(`There is already a route called ${name}.`)
    onSave({ name, shortName: form.shortName.trim(), startTime: form.start ? to12h(form.start) : '' })
  }

  return (
    <Modal
      title="Add Route"
      subtitle="A collection route with its own truck and schedule"
      icon={RouteIcon}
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
      <form id="add-route-form" className="ct-form-grid" onSubmit={submit} noValidate>
        <Field label="Route Name" htmlFor="ar-name" required error={error} className="is-wide">
          <input id="ar-name" className="ct-input" maxLength={80} value={form.name} onChange={set('name')} placeholder="As the barangay names it" aria-invalid={!!error} />
        </Field>
        <Field label="Short Name" htmlFor="ar-short" hint="Optional">
          <input id="ar-short" className="ct-input" maxLength={40} value={form.shortName} onChange={set('shortName')} />
        </Field>
        <Field label="Daily Start" htmlFor="ar-start" hint="Optional">
          <input id="ar-start" className="ct-input" type="time" value={form.start} onChange={set('start')} />
        </Field>
      </form>
      <p className="ct-muted">The route starts and ends at the same depot as the first route; move it later if needed.</p>
    </Modal>
  )
}
