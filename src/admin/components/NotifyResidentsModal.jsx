import { useState } from 'react'
import { Bell, Mail, MapPinned, Megaphone, Route as RouteIcon, Send, Users } from 'lucide-react'
import Modal from '../../components/Modal.jsx'
import Field from '../../components/Field.jsx'
import { barangay } from '../../data/barangay.js'
import { useData } from '../../store/dataContext.js'
import { residentsServedBy } from '../../store/fleet.js'

// Who a broadcast goes to. Purok = where residents live (community notices);
// route = the truck that serves them (late truck, schedule change). The server
// takes the same values as before: 'All Puroks', a purok, or 'route:<id>'.
const TARGETS = [
  { key: 'all', label: 'All residents', hint: 'Everyone registered', icon: Users },
  { key: 'purok', label: 'One purok', hint: 'Where residents live', icon: MapPinned },
  { key: 'route', label: 'One route', hint: 'Residents served by a truck', icon: RouteIcon },
]

// PDF page 28 (Create Resident Broadcast)
export default function NotifyResidentsModal({ onSend, onClose }) {
  const { data } = useData()
  const routes = data?.routes ?? []
  const residents = data?.residents ?? []
  const [form, setForm] = useState({
    target: 'all',
    purok: barangay.puroks[0],
    routeId: routes[0]?.id ?? '',
    subject: '',
    message: '',
    email: false,
  })
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }))

  const route = routes.find((r) => r.id === form.routeId) ?? null
  // The residents it reaches, by the same rules the server uses to deliver it.
  const recipients =
    form.target === 'all'
      ? residents
      : form.target === 'purok'
        ? residents.filter((r) => r.purok === form.purok)
        : route
          ? residentsServedBy(data, route.id).all
          : []
  const withEmail = recipients.filter((r) => r.email && r.prefs?.email).length
  const recipientLabel = form.target === 'all' ? 'all residents' : form.target === 'purok' ? form.purok : route?.name ?? 'a route'

  function submit(e) {
    e.preventDefault()
    const errs = {}
    if (form.target === 'route' && !route) errs.routeId = 'Choose a route.'
    if (form.subject.trim().length < 4) errs.subject = 'Write a short subject.'
    if (form.message.trim().length < 10) errs.message = 'Write the message residents should read (at least 10 characters).'
    setErrors(errs)
    if (Object.keys(errs).length) return
    onSend(
      {
        zone: form.target === 'all' ? 'All Puroks' : form.target === 'purok' ? form.purok : `route:${route.id}`,
        subject: form.subject.trim(),
        message: form.message.trim(),
        // In-app is the only real delivery. Email/SMS is only logged as simulated.
        channels: ['App', form.email && 'Email'].filter(Boolean),
      },
      recipientLabel,
    )
  }

  return (
    <Modal
      title="Create Resident Broadcast"
      subtitle="Send an advisory to registered residents"
      icon={Megaphone}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="broadcast-form" className="ct-btn ct-btn--primary">
            <Send size={15} /> Send Broadcast
          </button>
        </>
      }
    >
      <form id="broadcast-form" onSubmit={submit} noValidate>
        <fieldset className="ct-field broadcast-target">
          <legend className="ct-label">Send to</legend>
          <div className="broadcast-target__options">
            {TARGETS.map((t) => (
              <label key={t.key} className="ct-option">
                <input
                  type="radio"
                  name="b-target"
                  value={t.key}
                  checked={form.target === t.key}
                  disabled={t.key === 'route' && routes.length === 0}
                  onChange={set('target')}
                />
                <t.icon size={16} />
                <span>
                  <strong>{t.label}</strong>
                  <small>{t.key === 'route' && routes.length === 0 ? 'No routes yet' : t.hint}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {form.target === 'purok' && (
          <Field label="Purok" htmlFor="b-purok">
            <select id="b-purok" className="ct-input" value={form.purok} onChange={set('purok')}>
              {barangay.puroks.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </Field>
        )}
        {form.target === 'route' && (
          <Field
            label="Route"
            htmlFor="b-route"
            error={errors.routeId}
            hint="Residents who chose this route, plus those who have not chosen one yet but live in a purok it collects from."
          >
            <select id="b-route" className="ct-input" value={form.routeId} onChange={set('routeId')}>
              {routes.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </Field>
        )}

        <p className="broadcast-reach" aria-live="polite">
          Reaches <strong>{recipients.length}</strong> registered {recipients.length === 1 ? 'resident' : 'residents'}
          {form.target === 'all' ? '' : ` in ${recipientLabel}`}.
          {recipients.length === 0 && ' Nobody will receive this message yet.'}
        </p>

        <Field label="Subject" htmlFor="b-subject" required error={errors.subject}>
          <input id="b-subject" className="ct-input" maxLength={80} placeholder="e.g. Truck running late today" value={form.subject} onChange={set('subject')} aria-invalid={!!errors.subject} />
        </Field>
        <Field label="Message" htmlFor="b-message" required error={errors.message} hint={`${form.message.length}/300`}>
          <textarea id="b-message" className="ct-input" maxLength={300} placeholder="e.g. The truck is running 20 minutes late due to road clearing. Please keep your garbage bags tied." value={form.message} onChange={set('message')} aria-invalid={!!errors.message} />
        </Field>
        <div className="ct-field">
          <span className="ct-label">Delivery</span>
          <div className="broadcast-channels">
            <label className="ct-option">
              <input type="checkbox" checked disabled />
              <Bell size={16} />
              <span>
                <strong>In-app message</strong>
                <small>Always sent, in the CleanTrack Resident app</small>
              </span>
            </label>
            <label className="ct-option">
              <input type="checkbox" checked={form.email} onChange={set('email')} />
              <Mail size={16} />
              <span>
                <strong>Also email</strong>
                <small>
                  {withEmail} of {recipients.length} allow email. Results appear in the Email Log.
                </small>
              </span>
            </label>
          </div>
        </div>
      </form>
    </Modal>
  )
}
