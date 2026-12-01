import { useState } from 'react'
import { CircleCheck, ClipboardList, Download, History, Info, MapPin, Target, TriangleAlert } from 'lucide-react'
import PageHeader from '../components/PageHeader.jsx'
import StatCard from '../components/StatCard.jsx'
import BarList from '../components/charts/BarList.jsx'
import StatusBar from '../components/charts/StatusBar.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import FeedbackAnalytics from '../components/FeedbackAnalytics.jsx'
import { useData } from '../../store/dataContext.js'
import { useTracking } from '../../tracking/trackingContext.js'
import { useToast } from '../../components/toast/toastContext.js'
import { getCollectionSummary, summarizeRun } from '../../store/selectors.js'
import { reportCategories } from '../../data/reports.js'
import { downloadCsv } from '../../utils/csv.js'
import { formatDate, formatStamp, formatTime, manilaDateISO, todayISO } from '../../utils/format.js'
import { findSchedule } from '../../store/fleet.js'
import '../components/AdminPage.css'
import './ReportsAnalyticsPage.css'

const runStatus = {
  'in-progress': ['amber', 'In progress'],
  completed: ['green', 'Completed'],
  'ended-early': ['red', 'Ended early'],
}

// PDF pages 30-31. Every figure is computed from records saved by the app:
// collection runs (driver/office stop records) and resident reports.
export default function ReportsAnalyticsPage() {
  const { data } = useData()
  const { route, progress } = useTracking()
  const toast = useToast()
  const { settings } = data
  // Filters: route, truck, date range and one collection run (trip). Every
  // figure below uses only the matching runs, reports and answers.
  const [filter, setFilter] = useState({ routeId: '', truckId: '', from: '', to: '', runId: '' })
  const setF = (key) => (e) => setFilter((f) => ({ ...f, [key]: e.target.value, ...(key !== 'runId' ? { runId: '' } : {}) }))
  const inRange = (date) => (!filter.from || date >= filter.from) && (!filter.to || date <= filter.to)
  const runs = data.runs.filter(
    (r) => (!filter.routeId || r.routeId === filter.routeId) && (!filter.truckId || r.truckId === filter.truckId) && inRange(r.date) && (!filter.runId || r.id === filter.runId),
  )
  const runOptions = data.runs.filter((r) => (!filter.routeId || r.routeId === filter.routeId) && (!filter.truckId || r.truckId === filter.truckId) && inRange(r.date))
  const reports = data.reports.filter(
    (r) =>
      (!filter.routeId || r.routeId === filter.routeId) &&
      (!filter.truckId || r.truckId === filter.truckId) &&
      inRange(manilaDateISO(r.submittedAt)) &&
      (!filter.runId || r.runId === filter.runId),
  )
  const feedback = (data.collectionFeedback ?? []).filter(
    (f) => (!filter.routeId || f.routeId === filter.routeId) && inRange(f.date) && (!filter.runId || f.runId === filter.runId) && (!filter.truckId || runs.some((r) => r.id === f.runId)),
  )
  const filtered = Object.values(filter).some(Boolean)

  const history = runs.map((run) => ({ run, ...summarizeRun(run) })) // newest first
  const recorded = history.filter((h) => h.collected + h.missed > 0)
  const avgCompletion = recorded.length ? Math.round(recorded.reduce((n, h) => n + h.percent, 0) / recorded.length) : null
  const totalCollected = history.reduce((n, h) => n + h.collected, 0)
  const totalMissed = history.reduce((n, h) => n + h.missed, 0)
  const resolved = reports.filter((r) => r.status === 'resolved').length
  const resolution = reports.length ? Math.round((resolved / reports.length) * 100) : 0
  const today = getCollectionSummary(route, progress)

  const trend = history
    .slice(0, 7)
    .reverse()
    .map((h) => ({ label: `${formatDate(h.run.date)} · ${h.run.id.split('-').pop()}`, value: h.percent, detail: `${h.collected} of ${h.total} collected` }))

  const byCategory = reportCategories
    .map((c) => {
      const inCat = reports.filter((r) => r.category === c.id)
      return { label: c.label, value: inCat.length, detail: `${inCat.filter((r) => r.status !== 'resolved').length} open` }
    })
    .filter((c) => c.value > 0)
    .sort((a, b) => b.value - a.value)

  // Per purok, across all saved runs.
  const puroks = {}
  for (const { run } of history) {
    for (const stop of run.stops) {
      const p = (puroks[stop.purok] ??= { purok: stop.purok, collected: 0, missed: 0, notDone: 0 })
      const r = run.results[stop.id]?.status
      if (r === 'collected') p.collected += 1
      else if (r === 'missed') p.missed += 1
      else if (run.endedAt) p.notDone += 1
    }
  }
  const purokRows = Object.values(puroks).sort((a, b) => a.purok.localeCompare(b.purok))

  function exportCsv() {
    downloadCsv(
      `cleantrack-collection-runs-${todayISO()}.csv`,
      ['Run', 'Date', 'Route', 'Truck', 'Schedule', 'Driver', 'Started', 'Ended', 'Pickup points', 'Collected', 'Missed', 'Not done', 'Completion %', 'Status'],
      history.map((h) => [
        h.run.id,
        h.run.date,
        h.run.routeName ?? '',
        h.run.truckId ?? '',
        h.run.scheduleId ? (findSchedule(data, h.run.scheduleId)?.schedule.label || h.run.scheduleId) : '',
        h.run.driverName,
        formatStamp(h.run.startedAt),
        formatStamp(h.run.endedAt),
        h.total,
        h.collected,
        h.missed,
        h.notDone,
        h.percent,
        runStatus[h.run.status][1],
      ]),
    )
    toast('Collection run history exported')
  }

  return (
    <div className="admin-page">
      <PageHeader
        title="Reports & Analytics"
        badge="From saved records"
        subtitle="Collection results and resident feedback"
        actions={
          <button type="button" className="ct-btn ct-btn--primary" onClick={exportCsv} disabled={history.length === 0}>
            <Download size={16} /> Export Collection Runs (CSV)
          </button>
        }
      />

      <div className="ct-toolbar analytics-filters" role="group" aria-label="Report filters">
        <select className="ct-input" aria-label="Filter by route" value={filter.routeId} onChange={setF('routeId')}>
          <option value="">All routes</option>
          {(data.routes ?? []).map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select className="ct-input" aria-label="Filter by truck" value={filter.truckId} onChange={setF('truckId')}>
          <option value="">All trucks</option>
          {(data.trucks ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.id}
            </option>
          ))}
        </select>
        <input className="ct-input" type="date" aria-label="From date" value={filter.from} onChange={setF('from')} />
        <input className="ct-input" type="date" aria-label="To date" value={filter.to} onChange={setF('to')} />
        <select className="ct-input" aria-label="Filter by collection run" value={filter.runId} onChange={setF('runId')}>
          <option value="">All collection runs</option>
          {runOptions.map((r) => (
            <option key={r.id} value={r.id}>
              {r.id} · {r.truckId ?? '—'}
            </option>
          ))}
        </select>
        {filtered && (
          <button type="button" className="ct-btn ct-btn--secondary" onClick={() => setFilter({ routeId: '', truckId: '', from: '', to: '', runId: '' })}>
            Clear filters
          </button>
        )}
      </div>

      <div className="ct-alert analytics-source">
        <Info size={16} />
        <span>
          Source: <strong>{runs.length}</strong> run{runs.length === 1 ? '' : 's'} · <strong>{reports.length}</strong> report{reports.length === 1 ? '' : 's'} ·{' '}
          <strong>{feedback.length}</strong> resident answers{filtered ? ' (filtered)' : ''} · truck GPS simulated
        </span>
      </div>

      <section className="ct-stats" aria-label="Key figures">
        <StatCard label="Average Completion" icon={Target} value={avgCompletion === null ? '—' : `${avgCompletion}%`} highlight>
          <span>
            Target {settings.completionTarget}% ·{' '}
            {avgCompletion === null ? 'no recorded runs yet' : avgCompletion >= settings.completionTarget ? <b>target met</b> : 'below target'}
          </span>
        </StatCard>
        <StatCard label="Pickups Recorded" icon={CircleCheck} value={totalCollected} unit="collected">
          <span>Across {runs.length} run(s)</span>
        </StatCard>
        <StatCard label="Missed Pickups" icon={TriangleAlert} value={totalMissed} unit="missed" tone="amber">
          <span>Driver or office records</span>
        </StatCard>
        <StatCard label="Resident Reports" icon={ClipboardList} value={reports.length} unit="reports">
          <span>
            <b>{resolution}%</b> resolved ({resolved}/{reports.length})
          </span>
        </StatCard>
      </section>

      <div className="analytics-row">
        <article className="ct-card">
          <div className="ct-card__header">
            <div>
              <h2>Completion per Run</h2>
              <p>Last {trend.length || 0} run(s) · % collected</p>
            </div>
          </div>
          <div className="ct-card__body">
            {trend.length ? (
              <BarList items={trend} unit="%" max={100} label="Completion per run" />
            ) : (
              <p className="ct-empty">No collection runs yet.</p>
            )}
          </div>
        </article>

        <article className="ct-card">
          <div className="ct-card__header">
            <div>
              <h2>Resident Reports by Category</h2>
              <p>
                {reports.length} reports · {reports.length - resolved} open
              </p>
            </div>
          </div>
          <div className="ct-card__body">
            <BarList items={byCategory} unit="reports" label="Reports per category" />
          </div>
        </article>
      </div>

      <article className="ct-card analytics-gap">
        <div className="ct-card__header">
          <div>
            <h2>Current Run: Pickup Point Status</h2>
            <p>{today.total} pickup points</p>
          </div>
        </div>
        <div className="ct-card__body">
          <StatusBar
            label="Pickup points by status"
            total={today.total}
            segments={[
              { key: 'collected', label: 'Collected', value: today.collected },
              { key: 'next', label: 'Truck heading there', value: today.next },
              { key: 'pending', label: 'Not yet', value: today.pending },
              { key: 'missed', label: 'Missed', value: today.missed },
            ]}
          />
        </div>
      </article>

      <article className="ct-card analytics-gap">
        <div className="ct-card__header">
          <div>
            <h2>
              <History size={16} /> Collection Run History
            </h2>
            <p>Newest first</p>
          </div>
        </div>
        <div className="ct-card__body">
          {history.length === 0 ? (
            <p className="ct-empty">No runs saved yet.</p>
          ) : (
            <div className="ct-table-wrap">
              <table className="ct-table analytics-table">
                <thead>
                  <tr>
                    <th>Date / Run</th>
                    <th>Driver</th>
                    <th>Time</th>
                    <th className="is-right">Collected</th>
                    <th className="is-right">Missed</th>
                    <th className="is-right">Not done</th>
                    <th className="is-right">Completion</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.run.id}>
                      <td>
                        <strong>{formatDate(h.run.date)}</strong>
                        <small className="ct-mono">{h.run.id}</small>
                        {h.run.special && <small>Special (not a scheduled collection day)</small>}
                      </td>
                      <td>{h.run.driverName}</td>
                      <td>
                        {formatTime(h.run.startedAt)} – {h.run.endedAt ? formatTime(h.run.endedAt) : 'now'}
                      </td>
                      <td className="is-right is-green">{h.collected}</td>
                      <td className={`is-right ${h.missed ? 'is-red' : ''}`}>{h.missed}</td>
                      <td className="is-right">{h.notDone}</td>
                      <td className="is-right">
                        <strong>{h.percent}%</strong>
                      </td>
                      <td>
                        <StatusBadge tone={runStatus[h.run.status][0]}>{runStatus[h.run.status][1]}</StatusBadge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </article>

      <article className="ct-card">
        <div className="ct-card__header">
          <div>
            <h2>Results by Purok</h2>
            <p>All runs combined</p>
          </div>
        </div>
        <div className="ct-card__body">
          {purokRows.length === 0 ? (
            <p className="ct-empty">No results yet.</p>
          ) : (
            <div className="ct-table-wrap">
              <table className="ct-table analytics-table">
                <thead>
                  <tr>
                    <th>Purok</th>
                    <th className="is-right">Collected</th>
                    <th className="is-right">Missed</th>
                    <th className="is-right">Not done</th>
                    <th className="is-right">Resident reports</th>
                  </tr>
                </thead>
                <tbody>
                  {purokRows.map((p) => (
                    <tr key={p.purok}>
                      <td>
                        <MapPin size={13} /> <strong>{p.purok}</strong>
                      </td>
                      <td className="is-right is-green">{p.collected}</td>
                      <td className={`is-right ${p.missed ? 'is-red' : ''}`}>{p.missed}</td>
                      <td className="is-right">{p.notDone}</td>
                      <td className="is-right">{reports.filter((r) => r.location.includes(p.purok)).length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </article>

      <FeedbackAnalytics feedback={feedback} runs={runs} residentCount={data.residents.length} />
    </div>
  )
}
