import { Link } from 'react-router-dom'
import PageHeader from './PageHeader.jsx'

// Shown by pages that work on a truck (Dashboard, Live Tracking, Collector's
// Management, Collection Monitoring) while no truck is registered yet, e.g. on
// a new, empty database.
export default function NoTrucksYet({ title, subtitle }) {
  return (
    <div className="admin-page">
      <PageHeader title={title} subtitle={subtitle} />
      <article className="ct-card">
        <div className="ct-card__body">
          <p className="ct-empty">
            No trucks are registered yet. Start in <Link to="/admin/truck">Truck Management</Link> (Add Truck), set up the collection routes in{' '}
            <Link to="/admin/routes">Routes &amp; Schedules</Link>, then add each truck&apos;s driver and crew in{' '}
            <Link to="/admin/collectors">Collector&apos;s Management</Link>.
          </p>
        </div>
      </article>
    </div>
  )
}
