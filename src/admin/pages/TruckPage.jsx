import { useState } from 'react'
import { Link } from 'react-router-dom'
import {
  CalendarClock,
  CircleCheck,
  Gauge,
  Info,
  MapPin,
  Pencil,
  Phone,
  Plus,
  Route as RouteIcon,
  Trash2,
  Truck,
  UserPlus,
  Wrench,
} from 'lucide-react'
import PageHeader from '../components/PageHeader.jsx'
import StatCard from '../components/StatCard.jsx'
import DetailPanel, { DetailSection } from '../components/DetailPanel.jsx'
import TruckFormModal from '../components/truck/TruckFormModal.jsx'
import AssignDriverModal from '../components/truck/AssignDriverModal.jsx'
import AssignRouteModal from '../components/truck/AssignRouteModal.jsx'
import LogMaintenanceModal from '../components/truck/LogMaintenanceModal.jsx'
import ConfirmModal from '../../components/ConfirmModal.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { useData } from '../../store/dataContext.js'
import { useToast } from '../../components/toast/toastContext.js'
import { truckStatusMeta } from '../../store/selectors.js'
import { routeById, simulationOf } from '../../store/fleet.js'
import { RESERVE_STATUSES, allTrucks, statusesForTruck, truckDeleteBlock } from '../../data/truck.js'
import { STATUS_LABELS } from '../../services/trackingSimulation.js'
import { formatDate } from '../../utils/format.js'
import '../components/AdminPage.css'
import './TruckPage.css'

// PDF pages 12-17. The barangay's garbage trucks. Each collection route has
// one dedicated truck (Assign Route); each truck has its own driver on duty
// (Assign Driver, from its shift roster), simulated GPS and maintenance.
export default function TruckPage() {
  const { data, dispatch } = useData()
  const toast = useToast()
  // { kind: 'add' | 'edit' | 'route' | 'assign' | 'maintenance' | 'delete', truckId }
  const [modal, setModal] = useState(null)
  const [selectedId, setSelectedId] = useState(data.truck?.id)

  const { drivers } = data
  const trucks = allTrucks(data)
  // Falls back to the first truck when the selected one was deleted.
  const truck = trucks.find((t) => t.id === selectedId) ?? trucks[0]
  const routeOf = (t) => (t ? routeById(data, t.routeId) : null)
  const driverOf = (t) => (t ? drivers.find((d) => d.id === t.driverId) : null)
  const route = routeOf(truck)
  const driver = driverOf(truck)
  const status = truckStatusMeta[truck?.status] ?? truckStatusMeta.active
  const lastService = truck?.maintenance?.[0]
  const maintenance = truck?.maintenance ?? []
  const onRoutes = trucks.filter((t) => routeOf(t)).length

  const open = (kind, t = truck) => setModal({ kind, truckId: t.id })
  const close = () => setModal(null)
  const target = modal && trucks.find((t) => t.id === modal.truckId)
  const run = (action, message, after) =>
    dispatch(action).then((res) => {
      if (!res.ok) return
      toast(message)
      after?.()
      close()
    })

  const header = (
    <PageHeader
      eyebrow={<>Fleet Operations / <b>Truck Management</b></>}
      title="Truck Management"
      subtitle="The barangay's garbage trucks: one dedicated truck per collection route"
      actions={
        <>
          <button type="button" className="ct-btn ct-btn--primary" onClick={() => setModal({ kind: 'add' })}>
            <Plus size={16} /> Add Truck
          </button>
        </>
      }
    />
  )
  const addModal = modal?.kind === 'add' && (
    <TruckFormModal
      trucks={trucks}
      statuses={RESERVE_STATUSES}
      onClose={close}
      onSave={(form) => run({ type: 'truck/add', payload: form }, `${form.id} added`, () => setSelectedId(form.id))}
    />
  )

  // No trucks yet (e.g. a new, empty database): only Add Truck.
  if (!truck)
    return (
      <div className="admin-page">
        {header}
        <article className="ct-card">
          <div className="ct-card__body">
            <p className="ct-empty">
              No trucks are registered yet. Use <b>Add Truck</b> to add the barangay's first truck, then give it its route (Assign Route) and its driver on duty.
            </p>
          </div>
        </article>
        {addModal}
      </div>
    )

  return (
    <div className="admin-page">
      {header}

      <section className="ct-stats" aria-label="Truck summary">
        <StatCard label="Registered Trucks" icon={Truck} value={trucks.length} unit={trucks.length === 1 ? 'truck' : 'trucks'}>
          <span>
            <b>{onRoutes}</b> on a route{trucks.length - onRoutes > 0 && <> · {trucks.length - onRoutes} without a route</>}
          </span>
        </StatCard>
        <StatCard label="Vehicle Status" icon={CircleCheck} value={status.label} highlight tone={truck.status === 'active' ? 'green' : 'amber'}>
          <span>
            <b>{truck.id}</b> · set by the barangay office
          </span>
        </StatCard>
        <StatCard label="Odometer" icon={Gauge} value={(truck.odometerKm ?? 0).toLocaleString()} unit="km">
          <span>
            <b>{truck.id}</b> · updated when maintenance is logged
          </span>
        </StatCard>
        <StatCard label="Next Service" icon={CalendarClock} value={formatDate(truck.nextServiceDate)}>
          <span>Last: {lastService ? formatDate(lastService.date) : 'none recorded'}</span>
        </StatCard>
      </section>

      <div className="ct-split">
        <div className="truck-main">
          <article className="ct-card">
            <div className="ct-table-wrap">
              <table className="ct-table">
                <thead>
                  <tr>
                    <th>Truck ID / Plate</th>
                    <th>Vehicle Type</th>
                    <th>Assigned Driver</th>
                    <th>Route</th>
                    <th>Status</th>
                    <th className="is-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {trucks.map((t) => {
                    const d = driverOf(t)
                    const r = routeOf(t)
                    const meta = truckStatusMeta[t.status] ?? truckStatusMeta.active
                    const deleteBlock = truckDeleteBlock(data, t)
                    return (
                      <tr
                        key={t.id}
                        className={`is-clickable ${t.id === truck.id ? 'is-selected' : ''}`}
                        onClick={() => setSelectedId(t.id)}
                        tabIndex={0}
                        aria-label={`Show ${t.id} details`}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setSelectedId(t.id)
                          }
                        }}
                      >
                        <td>
                          <div className="ct-person">
                            <Truck size={18} color="var(--ct-green-900)" />
                            <span>
                              <strong>{t.id}</strong>
                              <small className="ct-mono">{t.plateNumber}</small>
                            </span>
                          </div>
                        </td>
                        <td>{t.type}</td>
                        <td>
                          {d ? (
                            <div className="ct-person">
                              <span className="ct-avatar">{d.initials}</span>
                              {d.name}
                            </div>
                          ) : (
                            <em className="truck-muted">Unassigned</em>
                          )}
                        </td>
                        <td>{r ? <span className="truck-role is-service">{r.name}</span> : <span className="ct-tag">No route</span>}</td>
                        <td>
                          <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                        </td>
                        <td>
                          <div className="ct-table__actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                            <button type="button" className="ct-icon-btn" aria-label={`Edit ${t.id}`} title="Edit vehicle" onClick={() => open('edit', t)}>
                              <Pencil size={16} />
                            </button>
                            <button
                              type="button"
                              className="ct-icon-btn truck-delete"
                              aria-label={`Delete ${t.id}`}
                              title={deleteBlock ?? 'Delete truck'}
                              disabled={Boolean(deleteBlock)}
                              onClick={() => open('delete', t)}
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="ct-table__foot">
              <span>
                Showing <strong>{trucks.length}</strong> registered barangay {trucks.length === 1 ? 'truck' : 'trucks'}
              </span>
              <span>
                <Info size={12} /> One dedicated truck per route
              </span>
            </div>
          </article>

          <article className="ct-card">
            <div className="ct-card__header">
              <div>
                <h2>Maintenance History · {truck.id}</h2>
                <p>{maintenance.length} record(s)</p>
              </div>
            </div>
            <div className="ct-card__body">
              {maintenance.length === 0 ? (
                <p className="ct-empty">No maintenance has been logged yet.</p>
              ) : (
                <div className="ct-table-wrap">
                  <table className="ct-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Service</th>
                        <th>Odometer</th>
                        <th>Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {maintenance.map((m, i) => (
                        <tr key={`${m.date}-${i}`}>
                          <td>{formatDate(m.date)}</td>
                          <td>{m.type}</td>
                          <td>{m.odometerKm ? `${m.odometerKm.toLocaleString()} km` : '—'}</td>
                          <td>{m.notes || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </article>
        </div>

        <div id="truck-details">
          <DetailPanel
            icon={Truck}
            title={`${truck.id} · ${truck.plateNumber}`}
            subtitle={`${truck.type} · ${route ? route.name : 'No route'}`}
            badge={<StatusBadge tone={status.tone}>{status.label}</StatusBadge>}
            footer={
              <>
                <button type="button" className="ct-btn ct-btn--secondary" onClick={() => open('edit')}>
                  <Pencil size={15} /> Edit Vehicle
                </button>
                <button type="button" className="ct-btn ct-btn--secondary" onClick={() => open('route')}>
                  <RouteIcon size={15} /> Assign Route
                </button>
                <button type="button" className="ct-btn ct-btn--secondary is-wide" onClick={() => open('assign')}>
                  <UserPlus size={15} /> Assign Driver
                </button>
                <button type="button" className="ct-btn ct-btn--primary is-wide" onClick={() => open('maintenance')}>
                  <Wrench size={15} /> Log Maintenance
                </button>
              </>
            }
          >
            <DetailSection icon={Info} title="Vehicle Information">
              <dl className="ct-kv">
                <dt>Compaction Capacity</dt>
                <dd>{truck.capacityTons} metric tons</dd>
                <dt>Fuel / Power Type</dt>
                <dd>{truck.fuel}</dd>
                <dt>Odometer Reading</dt>
                <dd>{(truck.odometerKm ?? 0).toLocaleString()} km</dd>
                <dt>Year &amp; Model</dt>
                <dd>{truck.model || '—'}</dd>
              </dl>
            </DetailSection>

            <DetailSection icon={RouteIcon} title="Operational Details">
              <div>
                <small>Assigned Driver</small>
                {driver ? (
                  <div className="truck-driver">
                    <span className="ct-avatar">{driver.initials}</span>
                    <strong>{driver.name}</strong>
                    <span className="truck-phone">
                      <Phone size={12} /> {driver.phone}
                    </span>
                  </div>
                ) : (
                  <p>
                    <em>Unassigned</em>
                  </p>
                )}
              </div>
              <div>
                <small>Assigned Route</small>
                <p>{route ? <strong>{route.name}</strong> : <em>No route assigned</em>}</p>
              </div>
              {route ? (
                <div>
                  <small>Current Location (simulated)</small>
                  <p>
                    <MapPin size={13} /> {STATUS_LABELS[simulationOf(data, truck.id).status]} · <Link to="/admin/live-tracking">Open Live Tracking</Link>
                  </p>
                </div>
              ) : null}
              <div>
                <small>Collection Runs</small>
                <p>{(data.runs ?? []).filter((r) => r.truckId === truck.id).length} saved run(s)</p>
              </div>
            </DetailSection>

            <DetailSection icon={Wrench} title="Maintenance">
              <dl className="ct-kv">
                <dt>Last Maintenance</dt>
                <dd>{lastService ? formatDate(lastService.date) : '—'}</dd>
                <dt>Next Scheduled Service</dt>
                <dd className="truck-amber">{formatDate(truck.nextServiceDate)}</dd>
              </dl>
              {lastService && (
                <p className="truck-last">
                  <CircleCheck size={14} /> {lastService.type}
                  {lastService.notes && <small>{lastService.notes}</small>}
                </p>
              )}
            </DetailSection>
          </DetailPanel>
        </div>
      </div>

      {addModal}
      {modal?.kind === 'edit' && target && (
        <TruckFormModal
          truck={target}
          trucks={trucks}
          statuses={statusesForTruck(target)}
          onClose={close}
          onSave={(patch) => run({ type: 'truck/update', payload: patch }, `${target.id} updated`)}
        />
      )}
      {modal?.kind === 'route' && target && (
        <AssignRouteModal
          truck={target}
          data={data}
          onClose={close}
          onSave={(routeId) => {
            const name = routeById(data, routeId)?.name
            run({ type: 'truck/assignRoute', payload: { id: target.id, routeId } }, name ? `${target.id} now runs ${name}` : `${target.id} has no route now`)
          }}
        />
      )}
      {modal?.kind === 'assign' && target && (
        <AssignDriverModal
          truck={target}
          drivers={drivers}
          onClose={close}
          onSave={(driverId) => {
            const name = drivers.find((d) => d.id === driverId)?.name
            run({ type: 'truck/assignDriver', payload: { truckId: target.id, driverId } }, name ? `${name} assigned to ${target.id}` : `${target.id} has no driver now`)
          }}
        />
      )}
      {modal?.kind === 'maintenance' && target && (
        <LogMaintenanceModal
          truck={target}
          statuses={statusesForTruck(target)}
          onClose={close}
          onSave={(record) => run({ type: 'truck/logMaintenance', payload: { ...record, truckId: target.id } }, `Maintenance logged for ${target.id}`)}
        />
      )}
      {modal?.kind === 'delete' && target && (
        <ConfirmModal
          title={`Delete ${target.id}?`}
          confirmLabel="Delete Truck"
          onClose={close}
          onConfirm={() => run({ type: 'truck/delete', payload: { id: target.id } }, `${target.id} deleted`)}
        >
          <p>
            <strong>
              {target.id} · {target.plateNumber}
            </strong>{' '}
            and its {(target.maintenance ?? []).length} maintenance record(s) will be removed. This cannot be undone.
          </p>
          <p className="truck-muted">To keep the record, set the truck to Inactive instead.</p>
        </ConfirmModal>
      )}
    </div>
  )
}
