import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, Bell, Building2, Phone, Database, KeyRound, MapPin, Save, SlidersHorizontal, Truck, UserCog } from 'lucide-react'
import ChangePasswordModal from '../../components/ChangePasswordModal.jsx'
import DemoResetPanel from '../components/DemoResetPanel.jsx'
import AvatarPicker from '../../components/AvatarPicker.jsx'
import { useAuth } from '../../auth/authContext.js'
import PageHeader from '../components/PageHeader.jsx'
import Field from '../../components/Field.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { useData } from '../../store/dataContext.js'
import { useToast } from '../../components/toast/toastContext.js'
import { defaultSettings } from '../../store/initialData.js'
import { DEFAULT_PROXIMITY_M, MAX_PROXIMITY_M, MIN_PROXIMITY_M, proximityRadius } from '../../services/proximity.js'
import { parseCoordinate } from '../../data/mapCenter.js'
import { checkTextSettings, textSetting } from '../settingsForm.js'
import '../components/AdminPage.css'
import './SettingsPage.css'

const notificationToggles = [
  {
    key: 'autoProximityAlerts',
    label: 'Truck Near Alerts',
    hint: 'When the truck comes within the alert distance of its next pickup point, residents of that purok on the truck’s route get “Garbage Truck is Near Your Area!” once per trip (in-app, and by email if they allow it). Uses the simulated truck location.',
  },
  {
    key: 'autoPickupCheck',
    label: 'Today’s Pick Up Check (in-app)',
    hint: 'About an hour before pickup, residents are asked “Are you planning to dispose of your garbage today?”. Their answers feed Reports & Analytics.',
  },
  {
    key: 'autoScheduleReminders',
    label: 'Pickup Day Reminders',
    hint: 'On pickup days, residents get a “put your garbage bags out” message in the Resident app (and by email if they allow it).',
  },
]

function Section({ icon: Icon, title, subtitle, tag, children }) {
  return (
    <section className="ct-card settings-section">
      <header className="settings-section__head">
        <span className="stat-card__icon stat-card__icon--green">
          <Icon size={18} />
        </span>
        <div>
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        {tag && <span className="ct-tag">{tag}</span>}
      </header>
      <div className="settings-section__body">{children}</div>
    </section>
  )
}

// PDF pages 32-33
export default function SettingsPage() {
  const { data, dispatch } = useData()
  const toast = useToast()
  const [draft, setDraft] = useState(data.settings)
  // Map centre typed as text (empty = not set; nothing is guessed).
  const centerText = (c) => ({ lat: c ? String(c[0]) : '', lng: c ? String(c[1]) : '' })
  const [center, setCenter] = useState(() => centerText(data.settings.mapCenter))
  const [errors, setErrors] = useState({})
  const [pwOpen, setPwOpen] = useState(false)
  const [photoSaving, setPhotoSaving] = useState(false)

  // The profile picture saves right away (separate from Save Changes below).
  function setPhoto(photo) {
    setPhotoSaving(true)
    dispatch({ type: 'admin/setPhoto', payload: { photo } }).then((res) => {
      setPhotoSaving(false)
      if (res.ok) toast(photo ? 'Profile picture saved' : 'Profile picture removed')
    })
  }
  const { sessions } = useAuth()

  const dirty = JSON.stringify(draft) !== JSON.stringify(data.settings) || JSON.stringify(center) !== JSON.stringify(centerText(data.settings.mapCenter))
  const set = (key, cast = (v) => v) => (e) =>
    setDraft((d) => ({ ...d, [key]: cast(e.target.type === 'checkbox' ? e.target.checked : e.target.value) }))

  function save() {
    // Barangay Name / Office Phone may be missing or null in the database: never assumed to be text.
    const { patch: text, errors: errs } = checkTextSettings(draft, data.settings)
    const lat = parseCoordinate(center.lat, 90)
    const lng = parseCoordinate(center.lng, 180)
    const centerEmpty = !center.lat.trim() && !center.lng.trim()
    if (!centerEmpty && (lat === null || lng === null)) errs.mapCenter = 'Enter both: latitude -90 to 90 and longitude -180 to 180 (e.g. 14.123456 and 121.123456), or leave both empty.'
    if ('proximityRadiusM' in draft) {
      const m = draft.proximityRadiusM
      if (!Number.isInteger(m) || m < MIN_PROXIMITY_M || m > MAX_PROXIMITY_M) errs.proximityRadiusM = `Enter a whole number from ${MIN_PROXIMITY_M} to ${MAX_PROXIMITY_M}.`
    }
    setErrors(errs)
    if (Object.keys(errs).length) {
      toast('Please fix the highlighted fields', 'error')
      return
    }
    const mapCenter = centerEmpty ? null : [Number(lat.toFixed(6)), Number(lng.toFixed(6))]
    // An unset text setting left empty stays unset (nothing is written for it).
    const clean = { ...draft, mapCenter }
    delete clean.barangayName
    delete clean.officePhone
    Object.assign(clean, text)
    dispatch({ type: 'settings/update', payload: clean }).then((res) => {
      if (!res.ok) return
      setDraft(clean)
      setCenter(centerText(mapCenter))
      toast('Settings saved')
    })
  }

  function cancel() {
    setDraft(data.settings)
    setCenter(centerText(data.settings.mapCenter))
    setErrors({})
  }

  const actions = (
    <>
      <button type="button" className="ct-btn ct-btn--secondary" onClick={cancel} disabled={!dirty}>
        Cancel
      </button>
      <button type="button" className="ct-btn ct-btn--primary" onClick={save} disabled={!dirty}>
        <Save size={16} /> Save Changes
      </button>
    </>
  )

  return (
    <div className="admin-page settings-page">
      <PageHeader
        eyebrow={
          <>
            <Link to="/admin" className="settings-back">
              <ArrowLeft size={12} /> Dashboard
            </Link>{' '}
            / <b>Account &amp; Settings</b>
          </>
        }
        title="System Settings"
        subtitle="Barangay details, collection rules, and notification preferences"
        actions={actions}
      />

      {dirty && (
        <div className="ct-alert ct-alert--warning" role="status">
          You have unsaved changes.
        </div>
      )}

      <section className="ct-card settings-section">
        <header className="settings-section__head">
          <span className="stat-card__icon stat-card__icon--green">
            <UserCog size={18} />
          </span>
          <div>
            <h2>My Account</h2>
            <p>Your personal sign-in (separate from the system settings below)</p>
          </div>
        </header>
        <div className="settings-section__body settings-account">
          <div className="settings-account__photo">
            <span className="ct-label">Profile Picture</span>
            <AvatarPicker value={data.adminPhoto ?? null} onChange={setPhoto} initials={sessions.admin?.initials ?? 'A'} name={sessions.admin?.name} busy={photoSaving} size={56} />
          </div>
          <dl className="settings-account__info">
            <div>
              <dt>Name</dt>
              <dd>{sessions.admin?.name}</dd>
            </div>
            <div>
              <dt>Position</dt>
              <dd>{sessions.admin?.title}</dd>
            </div>
            <div>
              <dt>Sign-in email</dt>
              <dd>admin@cleantrack.gov</dd>
            </div>
          </dl>
          <button type="button" className="ct-btn ct-btn--secondary settings-account__btn" onClick={() => setPwOpen(true)}>
            <KeyRound size={15} /> Change Password
          </button>
        </div>
      </section>

      <h2 className="settings-group-title">System Settings</h2>

      <Section icon={Building2} title="1. General" subtitle="The barangay this system serves" tag="Primary">
        <Field label="Barangay Name (optional)" htmlFor="st-name" error={errors.barangayName} hint="Leave empty to show no barangay name in the apps.">
          <div className="ct-input-group">
            <Building2 size={16} />
            <input id="st-name" value={textSetting(draft.barangayName)} onChange={set('barangayName')} aria-invalid={!!errors.barangayName} />
          </div>
        </Field>
        <Field
          label="Office Phone for Drivers (optional)"
          htmlFor="st-phone"
          error={errors.officePhone}
          hint="Used by the “Call the Office” button in the Driver app. Leave empty until you have the official number."
        >
          <div className="ct-input-group">
            <Phone size={16} />
            <input
              id="st-phone"
              type="tel"
              inputMode="tel"
              placeholder="Not set"
              value={textSetting(draft.officePhone)}
              onChange={set('officePhone')}
              aria-invalid={!!errors.officePhone}
            />
          </div>
        </Field>
        <Field
          label="Map Centre (optional)"
          htmlFor="st-center-lat"
          error={errors.mapCenter}
          hint="Where maps open when a route has no pins yet (e.g. while placing a new route's depot). Use verified coordinates of the barangay; leave empty until you have them."
        >
          <div className="ct-form-grid">
            <div className="ct-input-group">
              <MapPin size={16} />
              <input id="st-center-lat" inputMode="decimal" placeholder="Latitude (not set)" aria-label="Map centre latitude" value={center.lat} onChange={(e) => setCenter((c) => ({ ...c, lat: e.target.value }))} aria-invalid={!!errors.mapCenter} />
            </div>
            <div className="ct-input-group">
              <MapPin size={16} />
              <input id="st-center-lng" inputMode="decimal" placeholder="Longitude (not set)" aria-label="Map centre longitude" value={center.lng} onChange={(e) => setCenter((c) => ({ ...c, lng: e.target.value }))} aria-invalid={!!errors.mapCenter} />
            </div>
          </div>
        </Field>
      </Section>

      <Section icon={Truck} title="2. Collection Target" subtitle="Used on the Dashboard and in Reports & Analytics" tag="Rules">
        <div className="ct-form-grid">
          <div className="settings-box">
            <div className="settings-box__row">
              <label className="ct-label" htmlFor="st-target">
                Daily Completion Target
              </label>
              <strong className="settings-value">{draft.completionTarget}%</strong>
            </div>
            <p className="ct-field__hint">Share of stops that should be collected each day. Used on the Dashboard and Reports.</p>
            <input
              id="st-target"
              className="settings-range"
              type="range"
              min="70"
              max="100"
              step="1"
              value={draft.completionTarget}
              onChange={set('completionTarget', Number)}
            />
            <div className="settings-range__labels">
              <span>70% (relaxed)</span>
              <span>100% (strict)</span>
            </div>
          </div>
        </div>
      </Section>

      <Section icon={SlidersHorizontal} title="3. Tracking Simulation" subtitle="Controls the demo truck on the Live Tracking map" tag="Demo">
        <div className="settings-toggle">
          <div>
            <strong>Simulated GPS update interval</strong>
            <p>How often the demo truck moves. Saving a new value restarts the simulation.</p>
          </div>
          <select className="ct-input settings-select" aria-label="Simulated GPS update interval" value={draft.simulationIntervalMs} onChange={set('simulationIntervalMs', Number)}>
            <option value={1000}>Every 1 second</option>
            <option value={2000}>Every 2 seconds</option>
            <option value={5000}>Every 5 seconds</option>
          </select>
        </div>
        <p className="ct-field__hint">
          <StatusBadge tone="amber">Simulated</StatusBadge> CleanTrack has no GPS hardware; truck positions are always simulated.
        </p>
      </Section>

      <Section
        icon={Bell}
        title="4. Automatic Resident Messages"
        subtitle="Always in the Resident app. Truck Near Alerts and Pickup Day Reminders are also emailed when the server has email set up (see Notifications → Email Log). No SMS."
        tag="Automatic"
      >
        <ul className="settings-toggles">
          {notificationToggles.map((t) => (
            <li key={t.key} className="settings-toggle">
              <div>
                <strong id={`lbl-${t.key}`}>{t.label}</strong>
                <p>{t.hint}</p>
              </div>
              <label className="ct-switch">
                <input type="checkbox" role="switch" aria-labelledby={`lbl-${t.key}`} checked={Boolean(draft[t.key] ?? defaultSettings[t.key])} onChange={set(t.key)} />
                <span />
              </label>
              {t.key === 'autoProximityAlerts' && (
                <div className="settings-radius">
                  <Field
                    label="Alert distance (meters)"
                    htmlFor="set-radius"
                    error={errors.proximityRadiusM}
                    hint={`${MIN_PROXIMITY_M} to ${MAX_PROXIMITY_M} m. Default ${DEFAULT_PROXIMITY_M} m.`}
                  >
                    <input
                      id="set-radius"
                      className="ct-input"
                      type="number"
                      min={MIN_PROXIMITY_M}
                      max={MAX_PROXIMITY_M}
                      step={50}
                      value={draft.proximityRadiusM ?? proximityRadius(draft)}
                      onChange={set('proximityRadiusM', (v) => (v === '' ? '' : Number(v)))}
                      disabled={draft.autoProximityAlerts === false}
                    />
                  </Field>
                </div>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section icon={Database} title="5. Demo Data" subtitle="Demo Reset works only on a demo copy of the database">
        <DemoResetPanel />
      </Section>

      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}
    </div>
  )
}
