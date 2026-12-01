// Server-side security settings: production mode, the token signing secret,
// password rules, development-only demo sign-in, and binding tokens to the
// account's current password. Nothing here is sent to the browser.
import { createHmac, randomBytes } from 'node:crypto'

export const isProduction = () => process.env.NODE_ENV === 'production'

/** The deployed defense demo (CLEANTRACK_DEMO_MODE=true): simulated data, real security rules. */
export const isDemoMode = () => process.env.CLEANTRACK_DEMO_MODE === 'true'

/**
 * Deployment rules apply: PostgreSQL (DATABASE_URL) or demo mode. Then the
 * sign-in secret must come from the environment, new passwords need at least
 * 12 characters, the public demo passwords are refused, and password-free
 * demo sign-in is off.
 */
export const strictCredentials = () => isDemoMode() || Boolean(process.env.DATABASE_URL)

// Known placeholder values that must never be used as a real secret.
const PLACEHOLDER_SECRETS = new Set(['change-me-to-a-long-random-string', 'changeme', 'secret', 'cleantrack'])
export const MIN_SECRET_LENGTH = 32

/**
 * The secret that signs sign-in tokens.
 * - Production, PostgreSQL and demo mode: CLEANTRACK_SECRET is required (at
 *   least 32 characters, not a placeholder). Startup stops with a clear
 *   message otherwise; the value is never printed.
 * - Development and tests on SQLite: CLEANTRACK_SECRET if set; else a random
 *   secret generated once and kept in the database (as before), with a warning.
 */
export async function resolveSecret(db, { warn = (m) => console.warn(m) } = {}) {
  const fromEnv = process.env.CLEANTRACK_SECRET
  const weak = (s) => s.length < MIN_SECRET_LENGTH || PLACEHOLDER_SECRETS.has(s.trim().toLowerCase())
  if (isProduction() || strictCredentials() || db.dialect === 'postgres') {
    const where = isProduction() ? 'Production' : 'A PostgreSQL or demo-mode server'
    if (!fromEnv) throw new Error(`CLEANTRACK_SECRET is not set. ${where} needs a random secret of at least 32 characters in the server environment (see README, "Security settings").`)
    if (weak(fromEnv)) throw new Error('CLEANTRACK_SECRET is too short or a placeholder. Use a random secret of at least 32 characters (see README, "Security settings").')
    return fromEnv
  }
  if (fromEnv) {
    if (weak(fromEnv)) warn('[CleanTrack] CLEANTRACK_SECRET is weak (shorter than 32 characters or a placeholder). It would be refused in production.')
    return fromEnv
  }
  const row = await db.get("SELECT value FROM meta WHERE key = 'token_secret'")
  if (row) {
    if (process.env.NODE_ENV !== 'test') warn('[CleanTrack] Development: using the sign-in secret stored in the database. Set CLEANTRACK_SECRET in the server environment (required in production).')
    return row.value
  }
  const secret = randomBytes(32).toString('hex')
  await db.run("INSERT INTO meta (key, value) VALUES ('token_secret', ?) ON CONFLICT (key) DO NOTHING", [secret])
  // Another server may have stored one at the same moment: use the stored one.
  return (await db.get("SELECT value FROM meta WHERE key = 'token_secret'")).value
}

/**
 * Short fingerprint of an account's password hash, signed with the server
 * secret. Tokens carry it, so changing a password ends that account's other
 * sessions without any database change.
 */
export const passwordFingerprint = (secret, passwordHash) => createHmac('sha256', secret).update(`pv:${passwordHash}`).digest('base64url').slice(0, 16)

// Password rules for new passwords (sign-up, change password, driver accounts).
export const PASSWORD_MIN = 6
/** Minimum for passwords set on a PostgreSQL or demo-mode deployment. */
export const DEPLOYED_PASSWORD_MIN = 12
export const PASSWORD_MAX = 128 // upper limit keeps password hashing fast
/** The minimum length that applies on this server. */
export const passwordMinimum = () => (strictCredentials() ? DEPLOYED_PASSWORD_MIN : PASSWORD_MIN)
/** null if acceptable, else a plain message. */
export function passwordProblem(password) {
  const min = passwordMinimum()
  if (typeof password !== 'string' || password.length < min) return `Use at least ${min} characters for the password.`
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters for the password.`
  if (!password.trim()) return 'The password cannot be only spaces.'
  return null
}

/**
 * Demo sign-in without a password: development only, and only when
 * CLEANTRACK_DEMO_LOGIN=true is set on the server. Never in production, on
 * PostgreSQL or in demo mode.
 */
export const demoLoginEnabled = () => !isProduction() && !strictCredentials() && process.env.CLEANTRACK_DEMO_LOGIN === 'true'

// Basic browser protections (no secrets involved).
// Pages (production server): no MIME sniffing, no referrer sent to map-tile or
// other sites. Framing of pages is not blocked here, so editor previews keep
// working; a public deployment should add frame-ancestors / X-Frame-Options at
// its proxy (see docs/RUNBOOK.md).
export function pageSecurityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' })
  next()
}
// API responses are never framed or cached by shared caches.
export function apiSecurityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' })
  next()
}
