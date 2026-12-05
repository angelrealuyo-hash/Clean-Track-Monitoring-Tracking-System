import { useState } from 'react'
import { Route, Trash2 } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'

// Collection times come from the route's schedules (Collection Schedules
// card), so there is no separate start time here.
export default function EditRouteModal({ route, simRunning, deleteBlock, onDelete, onSave, onClose }) {
  const [form, setForm] = useState({ name: route.name, shortName: route.shortName ?? '' })
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  function submit(e) {
    e.preventDefault()
    const errs = {}
    if (form.name.trim().length < 3) errs.name = 'Route name is required.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    onSave({ name: form.name.trim(), shortName: form.shortName.trim() })
  }

  return (
    <Modal
      title="Edit Route"
      subtitle={`${route.id} · ${route.name}`}
      icon={Route}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="route-form" className="ct-btn ct-btn--primary">
            Save Route
          </button>
        </>
      }
    >
      <form id="route-form" onSubmit={submit} noValidate>
        <Field label="Route Name" htmlFor="r-name" required error={errors.name}>
          <input id="r-name" className="ct-input" value={form.name} onChange={set('name')} aria-invalid={!!errors.name} />
        </Field>
        <Field label="Short Name" htmlFor="r-short" hint="Optional. Shown on maps and cards; the route name is used when empty.">
          <input id="r-short" className="ct-input" maxLength={40} value={form.shortName} onChange={set('shortName')} />
        </Field>
        {simRunning && (
          <div className="ct-alert ct-alert--warning">Saving restarts the running tracking simulation from the depot.</div>
        )}
        {onDelete && (
          <div className="route-danger">
            <div>
              <strong>Delete this route</strong>
              <small>{deleteBlock ? `Not possible yet: ${deleteBlock}` : 'Removes its pickup points and schedules. Past trips keep their copy.'}</small>
            </div>
            <button type="button" className="ct-btn ct-btn--danger" disabled={Boolean(deleteBlock)} onClick={onDelete}>
              <Trash2 size={15} /> Delete Route
            </button>
          </div>
        )}
      </form>
    </Modal>
  )
}
