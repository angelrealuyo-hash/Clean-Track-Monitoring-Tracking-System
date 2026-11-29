import { useState } from 'react'
import { KeyRound, Lock } from 'lucide-react'
import PasswordToggle from '../../components/PasswordToggle.jsx'
import Modal from '../../components/Modal.jsx'
import Field from '../../components/Field.jsx'
import { useData } from '../../store/dataContext.js'
import { useToast } from '../../components/toast/toastContext.js'

// The office sets a new password for a resident who forgot theirs (there is
// no email reset). The resident is signed out on their devices and signs in
// with the new password, which the office gives them in person or by phone.
export default function ResidentPasswordModal({ resident, onClose }) {
  const { dispatch } = useData()
  const toast = useToast()
  const [form, setForm] = useState({ next: '', again: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [show, setShow] = useState(false)
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  async function submit(e) {
    e.preventDefault()
    if (form.next.length < 6) return setError('Use at least 6 characters for the new password.')
    if (form.next.length > 128) return setError('Use at most 128 characters for the new password.')
    if (!form.next.trim()) return setError('The password cannot be only spaces.')
    if (form.next !== form.again) return setError('The two passwords do not match.')
    setBusy(true)
    const res = await dispatch({ type: 'resident/setPassword', payload: { residentId: resident.id, password: form.next } })
    setBusy(false)
    if (!res.ok) return setError(res.error)
    toast(`New password set for ${resident.name}. Give it to them privately.`)
    onClose()
  }

  return (
    <Modal
      title="Set New Password"
      icon={KeyRound}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button type="button" className="ct-btn ct-btn--secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="res-pw-form" className="ct-btn ct-btn--primary" disabled={busy}>
            {busy ? 'Saving…' : 'Set Password'}
          </button>
        </>
      }
    >
      <form id="res-pw-form" onSubmit={submit} noValidate>
        <p>
          For <strong>{resident.name}</strong> ({resident.id}) when they forgot their password. They will be signed out on their devices
          and sign in with the new password. Give it to them in person or by phone.
        </p>
        <Field label="New password" htmlFor="res-pw-next" required hint="6 to 128 characters.">
          <div className="ct-input-group">
            <Lock size={16} />
            <input id="res-pw-next" type={show ? 'text' : 'password'} autoComplete="new-password" value={form.next} onChange={set('next')} aria-invalid={!!error} />
            <PasswordToggle visible={show} onToggle={() => setShow((v) => !v)} label="new password" />
          </div>
        </Field>
        <Field label="Type it again" htmlFor="res-pw-again" required error={error}>
          <div className="ct-input-group">
            <Lock size={16} />
            <input id="res-pw-again" type={show ? 'text' : 'password'} autoComplete="new-password" value={form.again} onChange={set('again')} aria-invalid={!!error} />
          </div>
        </Field>
      </form>
    </Modal>
  )
}
