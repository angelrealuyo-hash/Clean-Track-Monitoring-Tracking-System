import { useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { Info, KeyRound, Lock, LogIn, User } from 'lucide-react'
import PasswordToggle from '../../components/PasswordToggle.jsx'
import logoUrl from '../../assets/cleantrack-logo.png'
import Modal from '../../components/Modal.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { useAuth } from '../../auth/authContext.js'
import { useIsSignedIn } from '../../auth/useAccount.js'
import { useDemoLogin } from '../../auth/useDemoLogin.js'
import { barangay } from '../../data/barangay.js'
import './LoginPage.css'

// PDF pages 1-2
export default function LoginPage() {
  const { login, loginDemo } = useAuth()
  // Development only, when the server allows it (never in production builds).
  const demoEnabled = useDemoLogin()
  const signedIn = useIsSignedIn('admin')
  const location = useLocation()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [remember, setRemember] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [forgotOpen, setForgotOpen] = useState(false)

  // Once signed in, go to the page they originally asked for (or the app's home).
  if (signedIn) return <Navigate to={location.state?.from || '/admin'} replace />

  // Demo sign-in (development only): the server signs in the demo office
  // account; no password is stored in the website.
  async function demoSignIn() {
    if (busy) return
    setBusy(true)
    setError('')
    const res = await loginDemo('admin', remember)
    setBusy(false)
    if (!res.ok) setError(res.error || 'Demo sign-in is not available.')
  }

  async function handleSubmit(e) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    const res = await login('admin', email, password, remember)
    setBusy(false)
    // On success, the redirect at the top of this component takes over.
    if (!res.ok) setError(res.error || 'Incorrect email or password.')
  }


  function closeForgot() {
    setForgotOpen(false)
  }

  return (
    <div className="admin-login">
      {/* Left: branding */}
      <section className="admin-login__hero" aria-label="CleanTrack">
        <div className="admin-login__hero-inner">
          <img className="admin-login__logo" src={logoUrl} alt="CleanTrack logo" />
          <h1>CleanTrack</h1>
          <p className="admin-login__tagline">Cleaner communities, one pickup at a time.</p>
          <p className="admin-login__sub">Track the garbage truck, follow every route, and hear from residents in one place.</p>
        </div>
        <p className="admin-login__hero-foot">{barangay.lgu}</p>
      </section>

      {/* Right: sign in */}
      <main className="admin-login__panel">
        <form className="admin-login__card" onSubmit={handleSubmit} aria-labelledby="admin-login-title" aria-busy={busy}>
          <div className="admin-login__head">
            <StatusBadge tone="green">Simulated Demo Mode</StatusBadge>
            <h2 id="admin-login-title">Admin Sign In</h2>
            <p>Barangay Waste Management Portal</p>
          </div>

          {error && (
            <div className="ct-alert ct-alert--error" role="alert">
              <span>
                <strong>Sign-in failed.</strong> {error}
              </span>
            </div>
          )}

          {import.meta.env.DEV && demoEnabled && (
            <div className="ct-alert admin-login__demo">
              <KeyRound size={16} />
              <span>
                <strong>Demo Mode (development):</strong> sign in to the demo office account
              </span>
              <button type="button" className="ct-link-btn" onClick={demoSignIn} disabled={busy}>
                Demo Sign-In
              </button>
            </div>
          )}

          <div className="ct-field">
            <label className="ct-label" htmlFor="admin-email">
              Username or Email
            </label>
            <div className="ct-input-group">
              <User size={16} />
              <input
                id="admin-email"
                type="email"
                autoComplete="username"
                placeholder="admin@cleantrack.gov"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="ct-field">
            <div className="ct-field__row">
              <label className="ct-label" htmlFor="admin-password">
                Password
              </label>
              <button
                type="button"
                className="ct-link-btn"
                onClick={() => setForgotOpen(true)}
              >
                Forgot Password?
              </button>
            </div>
            <div className="ct-input-group">
              <Lock size={16} />
              <input
                id="admin-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
              <PasswordToggle visible={showPassword} onToggle={() => setShowPassword((v) => !v)} />
            </div>
          </div>

          <label className="ct-checkbox admin-login__remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember this computer
          </label>

          <button type="submit" className="ct-btn ct-btn--primary ct-btn--block admin-login__submit" disabled={busy}>
            {busy ? <span className="admin-login__spinner" aria-hidden="true" /> : <LogIn size={16} />}
            {busy ? 'Signing in…' : 'Sign In'}
          </button>

          <p className="admin-login__help">
            Need assistance? Call the Barangay Office at <strong>{barangay.hotline}</strong>
          </p>
        </form>
        <footer className="admin-login__footer">
          <span>© 2025 CleanTrack</span>
          <span>Student project prototype · All truck locations are simulated</span>
        </footer>
      </main>

      {forgotOpen && (
        <Modal
          title="Forgot Password?"
          icon={KeyRound}
          onClose={closeForgot}
          footer={
            <button type="button" className="ct-btn ct-btn--primary" onClick={closeForgot}>
              OK
            </button>
          }
        >
          <div className="ct-alert">
            <Info size={16} />
            <span>Password reset by email is not available yet, so no reset link can be sent.</span>
          </div>
          <ul className="admin-login__forgot">
            <li>
              Still signed in on another device? Open <strong>Settings → Change Password</strong> there.
            </li>
            <li>Otherwise, ask the person who manages the CleanTrack server to set a new office password.</li>
          </ul>
        </Modal>
      )}
    </div>
  )
}
