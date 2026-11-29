import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Headset, IdCard, Phone, Route as RouteIcon, Siren, Truck, KeyRound } from 'lucide-react'
import StatusBadge from '../../components/StatusBadge.jsx'
import Avatar from '../../components/Avatar.jsx'
import MyCrewCard from '../components/MyCrewCard.jsx'
import SignOutButton from '../../components/SignOutButton.jsx'
import ChangePasswordModal from '../../components/ChangePasswordModal.jsx'
import { useDriverRoute } from '../components/useDriverRoute.js'
import { driverStatusMeta, summarizeRun, truckStatusMeta } from '../../store/selectors.js'
import { findSchedule } from '../../store/fleet.js'
import { formatDate } from '../../utils/format.js'
import { barangay } from '../../data/barangay.js'
import './DriverPages.css'
import { shiftWithHours } from '../../data/personnel.js'

const tel = (n) => `tel:${n.replace(/[^\d+]/g, '')}`

// PDF page 49
export default function ProfilePage() {
  const [pwOpen, setPwOpen] = useState(false)
  const r = useDriverRoute()
  const { driver, truck, route, summary, assigned } = r
  const status = driverStatusMeta[driver.status]
  const officePhone = r.data.settings.officePhone ?? ''
  // The server sends only this truck's runs (newest first).
  const trips = (r.data.runs ?? []).filter((x) => x.truckId === truck.id).slice(0, 5).map((run) => ({ run, ...summarizeRun(run) }))

  return (
    <div className="m-page">
      <div>
        <h1 className="m-h1">My Profile</h1>
        <p className="m-muted">My truck and my work today</p>
      </div>

      <section className="m-card m-card--accent m-row">
        <Avatar photo={driver.photo} initials={driver.initials} name={driver.name} style={{ width: 52, height: 52, fontSize: 16 }} />
        <div className="m-grow">
          <strong>{driver.name}</strong>
          <p className="m-muted">
            <span className="ct-mono">{driver.id}</span>{r.data.settings.barangayName ? ` · ${r.data.settings.barangayName}` : ''}
          </p>
          <div className="m-row drv-gap" style={{ flexWrap: 'wrap', gap: 6 }}>
            <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            <span className="ct-tag">
              <IdCard size={11} /> {driver.license}
            </span>
          </div>
        </div>
      </section>

      <section className="m-card">
        <div className="m-row m-row--between">
          <strong>
            <Truck size={14} /> My Truck Today
          </strong>
          <StatusBadge tone={truckStatusMeta[truck.status].tone}>{truckStatusMeta[truck.status].label}</StatusBadge>
        </div>
        {assigned ? (
          <>
            <div className="m-box-grid drv-gap">
              <div className="m-box">
                <small>Truck</small>
                <strong>{truck.id}</strong>
                <span className="m-muted">Garbage truck</span>
              </div>
              <div className="m-box">
                <small>Plate number</small>
                <strong className="ct-mono">{truck.plateNumber}</strong>
              </div>
            </div>
            <div className="m-box drv-gap">
              <small>
                <RouteIcon size={10} /> My route
              </small>
              <strong>{route.name}</strong>
            </div>
          </>
        ) : (
          <p className="m-muted drv-gap">You are not driving {truck.id} today.</p>
        )}
      </section>

      <section className="m-card">
        <div className="m-row m-row--between">
          <strong>My Work Today</strong>
          <span className="m-muted">{shiftWithHours(driver.shift)}</span>
        </div>
        <div className="m-box-grid drv-gap">
          <div className="m-box">
            <small>Stops done</small>
            <strong className="m-big">
              {summary.collected}
              <small> / {summary.total}</small>
            </strong>
            <div className="ct-progress">
              <span style={{ width: `${summary.percent}%` }} />
            </div>
          </div>
        </div>
        {/* Shifts start with Start Route (Home) and end with END MY SHIFT (My Route). */}
        <p className="m-muted drv-gap">
          {r.data.activeRunId ? (
            <>
              Your route is in progress. Mark each stop in <Link to="/driver/route">My Route</Link>; when every stop is collected, end your shift there.
            </>
          ) : (
            <>
              Start your shift with <Link to="/driver">Start Route</Link>. When every stop is collected, end it in{' '}
              <Link to="/driver/route">My Route</Link>.
            </>
          )}
        </p>
      </section>

      <MyCrewCard crew={r.crew} assigned={assigned} />

      {/* Collection history: this truck's recent trips (own truck only). */}
      <section className="m-card" aria-label="Recent trips">
        <div className="m-row m-row--between">
          <strong>Recent Trips</strong>
          <span className="m-muted">{truck.id}</span>
        </div>
        {trips.length === 0 ? (
          <p className="m-muted drv-gap">No trips saved yet.</p>
        ) : (
          <ul className="drv-slots drv-gap">
            {trips.map(({ run, collected, total }) => (
              <li key={run.id}>
                <span>
                  <strong>{formatDate(run.date)}</strong>
                  {run.scheduleId && ` · ${findSchedule(r.data, run.scheduleId)?.schedule.label || 'Collection'}`} · {collected}/{total} stops
                </span>
                <StatusBadge tone={run.status === 'completed' ? 'green' : run.status === 'in-progress' ? 'amber' : 'gray'}>
                  {run.status === 'completed' ? 'Completed' : run.status === 'in-progress' ? 'In progress' : 'Ended early'}
                </StatusBadge>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="m-card">
        <strong>Need Help?</strong>
        {officePhone ? (
          <a className="m-box m-row drv-gap" href={tel(officePhone)}>
            <Headset size={16} />
            <span className="m-grow">
              <small>Barangay office</small>
              <strong>{officePhone}</strong>
            </span>
            <Phone size={14} />
          </a>
        ) : (
          <div className="m-box m-row drv-gap">
            <Headset size={16} />
            <span className="m-grow">
              <small>Barangay office</small>
              <strong>No office number yet (the admin can add it in Settings)</strong>
            </span>
          </div>
        )}
        <a className="m-box m-row drv-gap" href="tel:911">
          <Siren size={16} color="var(--ct-red-600)" />
          <span className="m-grow">
            <small>Emergency</small>
            <strong>911 / Tanod {barangay.tanodHotline}</strong>
          </span>
          <Phone size={14} />
        </a>
      </section>

      <p className="m-muted" style={{ textAlign: 'center' }}>
        CleanTrack Driver · demo app (the truck location is simulated)
      </p>
      <button type="button" className="ct-btn ct-btn--secondary ct-btn--block" onClick={() => setPwOpen(true)}>
        <KeyRound size={15} /> Change Password
      </button>
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}
      <SignOutButton role="driver" label="Sign Out" />
    </div>
  )
}

