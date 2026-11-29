import { useEffect, useRef, useState } from 'react'
import { Lock, RotateCcw, TriangleAlert } from 'lucide-react'
import Modal from '../../components/Modal.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { api } from '../../api/client.js'
import { useData } from '../../store/dataContext.js'
import { useToast } from '../../components/toast/toastContext.js'

// Must match server/demoReset.js (the server checks it again).
const CONFIRM_PHRASE = 'RESET DEMO DATA'

const RESTORED = [
  'Routes, pickup points, depots and schedules',
  'Which route each truck and each resident has',
  'Collection runs and pickup records',
  'Resident reports and pick-up check answers',
  'Driver problem reports',
  'Notifications, broadcasts and the email log',
  'Simulated GPS history (every truck back at the depot)',
]
const KEPT = ['Accounts and passwords', 'Truck and driver records, and crew', 'Resident details', 'Suspended pickup dates', 'Settings (including the Hagonoy map centre)']

// Settings → Demo Data. The SERVER decides whether Demo Reset may run (demo
// database copy only; never production or a Supabase/PostgreSQL setup); this
// panel only shows that answer and asks twice before a reset.
export default function DemoResetPanel() {
  const { token } = useData()
  const toast = useToast()
  const [status, setStatus] = useState(null) // { allowed, reason } | null while loading
  const [step, setStep] = useState(0) // 0 closed, 1 explain, 2 type to confirm
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  useEffect(() => {
    let live = true
    api('/admin/reset', { token })
      .then((s) => live && setStatus(s))
      .catch(() => live && setStatus({ allowed: false, reason: 'The server did not answer, so Demo Reset stays locked.' }))
    return () => {
      live = false
    }
  }, [token])

  const close = () => {
    if (busyRef.current) return
    setStep(0)
    setTyped('')
  }

  async function reset() {
    if (busyRef.current || typed !== CONFIRM_PHRASE) return
    busyRef.current = true
    setBusy(true)
    try {
      const res = await api('/admin/reset', { token, body: { confirm: CONFIRM_PHRASE } })
      const r = res.restored ?? {}
      toast(`Demo data reset: ${r.collection_runs ?? 0} collection run(s), ${r.reports ?? 0} report(s) and ${r.notifications ?? 0} notification(s) from the demo starting point.`)
      busyRef.current = false
      close()
    } catch (err) {
      toast(err.message, 'error')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  if (!status || !status.allowed) {
    return (
      <div className="settings-toggle">
        <div>
          <strong>Demo Reset is locked</strong>
          <p>
            {status ? status.reason : 'Checking…'} Your data is kept. Demo Reset only works on a demo copy of the database (
            <code>npm run demo:setup</code>, then <code>npm run dev:demo</code>), never in production.
          </p>
        </div>
        {/* A status, not a button: the server refuses a reset here. */}
        <StatusBadge tone="gray">
          <Lock size={12} /> Locked
        </StatusBadge>
      </div>
    )
  }

  return (
    <>
      <div className="settings-toggle">
        <div>
          <strong>Demo database</strong>
          <p>
            Reset puts this demo copy&apos;s route setup and activity records back to the demo starting point, so you can test again. Accounts,
            truck, driver and resident records, and settings are kept.
          </p>
        </div>
        <button type="button" className="ct-btn ct-btn--danger" onClick={() => setStep(1)} disabled={busy}>
          <RotateCcw size={15} /> Reset Demo Data
        </button>
      </div>

      {step === 1 && (
        <Modal
          title="Reset demo data?"
          icon={TriangleAlert}
          onClose={close}
          footer={
            <>
              <button type="button" className="ct-btn ct-btn--secondary" onClick={close}>
                Cancel
              </button>
              <button type="button" className="ct-btn ct-btn--danger" onClick={() => setStep(2)}>
                Continue
              </button>
            </>
          }
        >
          <p>These are replaced with the ones saved in the demo starting point (anything added or changed since is lost):</p>
          <ul className="demo-reset__list">
            {RESTORED.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
          <p>Kept as they are:</p>
          <ul className="demo-reset__list">
            {KEPT.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </Modal>
      )}

      {step === 2 && (
        <Modal
          title="Confirm Demo Reset"
          icon={RotateCcw}
          onClose={close}
          footer={
            <>
              <button type="button" className="ct-btn ct-btn--secondary" onClick={close} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="ct-btn ct-btn--danger-solid" onClick={reset} disabled={busy || typed !== CONFIRM_PHRASE}>
                {busy ? 'Resetting…' : 'Reset Demo Data'}
              </button>
            </>
          }
        >
          <p>
            This cannot be undone. Type <strong>{CONFIRM_PHRASE}</strong> to confirm.
          </p>
          <input
            className="ct-input"
            aria-label="Type RESET DEMO DATA to confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && reset()}
            autoComplete="off"
            disabled={busy}
          />
        </Modal>
      )}
    </>
  )
}
