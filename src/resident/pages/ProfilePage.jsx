import { useState } from 'react'
import { Bell, CalendarDays, Mail, MapPin, Pencil, Phone, Siren, Smartphone, Truck, KeyRound } from 'lucide-react'
import StatusBadge from '../../components/StatusBadge.jsx'
import ToggleRow from '../../components/ToggleRow.jsx'
import SignOutButton from '../../components/SignOutButton.jsx'
import ChangePasswordModal from '../../components/ChangePasswordModal.jsx'
import EditProfileModal from '../components/EditProfileModal.jsx'
import AvatarPicker from '../../components/AvatarPicker.jsx'
import { useData } from '../../store/dataContext.js'
import { routeMissesPurok } from '../../store/view.js'
import { useResident } from '../../auth/useAccount.js'
import { useToast } from '../../components/toast/toastContext.js'
import { barangay } from '../../data/barangay.js'
import './ResidentPages.css'

const prefRows = [
  { key: 'email', icon: Mail, label: 'Email me', hint: 'Report updates, reminders and announcements by email (needs an email address).' },
  { key: 'push', icon: Bell, label: 'Show messages in this app', hint: 'Truck and report messages.' },
  { key: 'scheduleReminders', icon: CalendarDays, label: 'Remind me on pickup days', hint: 'A reminder on the day of pickup.' },
  { key: 'truckNearby', icon: Truck, label: 'Tell me when the truck is near', hint: 'A message when the truck is coming to your area.' },
]

const tel = (n) => `tel:${n.replace(/[^\d+]/g, '')}`

// PDF page 41
export default function ProfilePage() {
  const [pwOpen, setPwOpen] = useState(false)
  const { data, dispatch } = useData()
  const resident = useResident()
  const toast = useToast()
  const [editing, setEditing] = useState(false)
  const update = (patch) => dispatch({ type: 'resident/update', payload: { id: resident.id, patch } })
  const activePrefs = Object.values(resident.prefs).filter(Boolean).length
  const [photoSaving, setPhotoSaving] = useState(false)

  // The collection route the resident chose (from the routes the barangay
  // office set up). It decides their pickup days, truck and route messages.
  const routes = data.routeOptions ?? []
  const [routeChoice, setRouteChoice] = useState(resident.routeId ?? '')
  const [routeSaving, setRouteSaving] = useState(false)
  const chosenRoute = routes.find((r) => r.id === resident.routeId)
  // A route whose pickup points are all in other puroks: a warning only. The
  // resident decides their route (e.g. they live at a purok border).
  const picked = routes.find((r) => r.id === routeChoice)
  const purokMismatch = routeMissesPurok(picked, resident.purok)
  function saveRoute() {
    setRouteSaving(true)
    update({ routeId: routeChoice || null }).then((res) => {
      setRouteSaving(false)
      if (res.ok) toast(routeChoice ? 'Collection route saved' : 'Collection route cleared')
    })
  }

  function setPhoto(photo) {
    setPhotoSaving(true)
    update({ photo }).then((res) => {
      setPhotoSaving(false)
      if (res.ok) toast(photo ? 'Profile picture saved' : 'Profile picture removed')
    })
  }

  return (
    <div className="m-page">
      <section className="m-card m-card--accent">
        <div className="m-row">
          <div className="m-grow">
            <strong>{resident.name}</strong>
            <div>
              <StatusBadge tone="green">Resident</StatusBadge>
            </div>
            <p className="m-muted">{resident.email || resident.phone}</p>
          </div>
        </div>
        <div className="res-gap">
          <AvatarPicker value={resident.photo ?? null} onChange={setPhoto} initials={resident.initials} name={resident.name} busy={photoSaving} size={64} />
        </div>
      </section>

      <section className="m-card" id="route" aria-label="My collection route">
        <div className="m-row m-row--between">
          <h2 className="m-h2">My Collection Route</h2>
          {chosenRoute ? <span className="ct-tag">Saved</span> : <StatusBadge tone="amber">Not chosen</StatusBadge>}
        </div>
        <p className="m-muted res-gap">
          {chosenRoute
            ? `Your pickup days, truck and route messages follow ${chosenRoute.name}.`
            : 'Choose the route that collects on your street. Until then, you follow the truck that serves your purok.'}
        </p>
        <label className="res-gap" htmlFor="pf-route">
          <span className="m-muted">Route</span>
        </label>
        <select id="pf-route" className="ct-input" value={routeChoice} onChange={(e) => setRouteChoice(e.target.value)}>
          <option value="">Not chosen</option>
          {routes.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        {purokMismatch && (
          <p className="res-route-warning res-gap" role="status">
            {picked.name} has no pickup points in {resident.purok} (it stops in {picked.puroks.join(', ')}). You can still choose it if this truck collects on your street.
          </p>
        )}
        <button type="button" className="ct-btn ct-btn--primary ct-btn--block res-gap" disabled={routeSaving || routeChoice === (resident.routeId ?? '')} onClick={saveRoute}>
          <Truck size={15} /> Save Route
        </button>
      </section>

      <section className="m-card">
        <div className="m-row m-row--between">
          <h2 className="m-h2">My Details</h2>
          <span className="ct-tag">Saved</span>
        </div>
        <dl className="m-kv res-gap">
          <dt>
            <MapPin size={13} /> Address
          </dt>
          <dd>{resident.address}</dd>
          <dt>
            <MapPin size={13} /> Area
          </dt>
          <dd>
            {resident.purok}
          </dd>
          <dt>
            <Smartphone size={13} /> Mobile
          </dt>
          <dd>{resident.phone}</dd>
          <dt>
            <Mail size={13} /> Email
          </dt>
          <dd>{resident.email || '—'}</dd>
        </dl>
        <button type="button" className="ct-btn ct-btn--soft ct-btn--block res-gap" onClick={() => setEditing(true)}>
          <Pencil size={15} /> Edit My Details
        </button>
      </section>

      <section className="m-card">
        <div className="m-row m-row--between">
          <h2 className="m-h2">Alerts</h2>
          <span className="ct-tag">{activePrefs} active</span>
        </div>
        {prefRows.map((r) => (
          <ToggleRow
            key={r.key}
            icon={r.icon}
            label={r.label}
            hint={r.hint}
            checked={resident.prefs[r.key]}
            onChange={(v) => update({ prefs: { ...resident.prefs, [r.key]: v } })}
          />
        ))}
        <p className="m-muted">Demo app: messages show in this app only. No email or text message is sent.</p>
      </section>

      <section className="m-card" id="hotlines">
        <div className="m-row m-row--between">
          <h2 className="m-h2">Need Help?</h2>
          <span className="ct-tag">Tap to call</span>
        </div>
        <a className="m-box m-row res-gap" href={tel(barangay.hotline)}>
          <Phone size={16} />
          <span className="m-grow">
            <small>Barangay garbage office</small>
            <strong>{barangay.hotline}</strong>
          </span>
        </a>
        <a className="m-box m-row res-gap" href="tel:911">
          <Siren size={16} color="var(--ct-red-600)" />
          <span className="m-grow">
            <small>Emergency</small>
            <strong>911 / Barangay Tanod: {barangay.tanodHotline}</strong>
          </span>
        </a>
      </section>

      <button type="button" className="ct-btn ct-btn--secondary ct-btn--block" onClick={() => setPwOpen(true)}>
        <KeyRound size={15} /> Change Password
      </button>
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}
      <SignOutButton role="resident" label="Sign Out" />
      <p className="m-muted" style={{ textAlign: 'center' }}>
        CleanTrack Resident · demo app
      </p>

      {editing && (
        <EditProfileModal
          resident={resident}
          onClose={() => setEditing(false)}
          onSave={async (patch) => {
            // Keep the dialog open if the server refuses (e.g. number already used).
            const res = await update(patch)
            if (!res.ok) return
            toast('Saved')
            setEditing(false)
          }}
        />
      )}
    </div>
  )
}
