import { useState } from 'react'
import { CalendarClock, Check } from 'lucide-react'
import Modal from '../../../components/Modal.jsx'
import Field from '../../../components/Field.jsx'
import { WEEK_DAYS } from '../../../data/schedule.js'
import { to12h, to24h } from '../../../utils/format.js'

// Add or edit one collection schedule of a route: its days, start time
// (required), end time (optional) and a label such as "Early Morning".
// Times are Philippine time. Only enter times the barangay has confirmed.
export default function ScheduleFormModal({ route, schedule, onSave, onClose }) {
  const editing = Boolean(schedule)
  const [form, setForm] = useState({
    label: schedule?.label ?? '',
    days: schedule?.days ?? [],
    start: to24h(schedule?.startTime) || '',
    end: to24h(schedule?.endTime) || '',
    active: schedule?.active !== false,
  })
  const [errors, setErrors] = useState({})
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }))
  const toggleDay = (day) => setForm((f) => ({ ...f, days: f.days.includes(day) ? f.days.filter((d) => d !== day) : [...f.days, day] }))
  // "Entire week": one tap selects every day; tapping it again clears them.
  const everyDay = WEEK_DAYS.every((d) => form.days.includes(d))
  const toggleWeek = () => setForm((f) => ({ ...f, days: everyDay ? [] : [...WEEK_DAYS] }))

  function submit(e) {
    e.preventDefault()
    const errs = {}
    if (!form.days.length) errs.days = 'Choose at least one collection day.'
    if (!form.start) errs.start = 'Start time is required.'
    if (form.end && form.end === form.start) errs.end = 'End time must be different from the start time.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    onSave({
      label: form.label.trim(),
      days: WEEK_DAYS.filter((d) => form.days.includes(d)),
      startTime: to12h(form.start),
      endTime: form.end ? to12h(form.end) : null,
      active: form.active,
    })
  }

  return (
    <Modal
      title={editing ? 'Edit Collection Schedule' : 'Add Collection Schedule'}
      subtitle={route.name}
      icon={CalendarClock}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="route-schedule-form" className="ct-btn ct-btn--primary">
            {editing ? 'Save Schedule' : 'Add Schedule'}
          </button>
        </>
      }
    >
      <form id="route-schedule-form" className="ct-form-grid" onSubmit={submit} noValidate>
        <Field label="Label" htmlFor="rs-label" hint="Optional, e.g. Early Morning or Evening" className="is-wide">
          <input id="rs-label" className="ct-input" maxLength={40} value={form.label} onChange={set('label')} />
        </Field>
        <Field
          label="Collection Days"
          required
          error={errors.days}
          className="is-wide"
          aside={
            <button type="button" className="route-days__all" aria-pressed={everyDay} onClick={toggleWeek}>
              {everyDay && <Check size={13} strokeWidth={2.5} aria-hidden="true" />}
              Entire week
            </button>
          }
        >
          <div className="route-days" role="group" aria-label="Collection days">
            {WEEK_DAYS.map((day) => (
              <label key={day} className="ct-checkbox route-day">
                <input type="checkbox" checked={form.days.includes(day)} onChange={() => toggleDay(day)} />
                {day}
              </label>
            ))}
          </div>
        </Field>
        <Field label="Start Time" htmlFor="rs-start" required error={errors.start} hint="Philippine time">
          <input id="rs-start" className="ct-input" type="time" value={form.start} onChange={set('start')} aria-invalid={!!errors.start} />
        </Field>
        <Field label="End Time" htmlFor="rs-end" error={errors.end} hint="Optional. Earlier than the start = ends after midnight">
          <input id="rs-end" className="ct-input" type="time" value={form.end} onChange={set('end')} aria-invalid={!!errors.end} />
        </Field>
        <Field label="Status" htmlFor="rs-active" className="is-wide">
          <label className="ct-checkbox">
            <input id="rs-active" type="checkbox" checked={form.active} onChange={set('active')} />
            Active (inactive schedules are kept but not used)
          </label>
        </Field>
      </form>
    </Modal>
  )
}
