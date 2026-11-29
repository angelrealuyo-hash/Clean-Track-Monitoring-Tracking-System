// Server-side security settings: production mode, the token signing secret,
// password rules, development-only demo sign-in, and binding tokens to the
// account's current password. Nothing here is sent to the browser.
import { createHmac, randomBytes } from 'node:crypto'

export const isProduction = () => process.env.NODE_ENV === 'production'

// Known placeholder values that must never be used as a real secret.
const PLACEHOLDER_SECRETS = new Set(['change-me-to-a-long-random-string', 'changeme', 'secret', 'cleantrack'])
export const MIN_SECRET_LENGTH = 32

/**
 * The secret that signs sign-in tokens.
 * - Production: CLEANTRACK_SECRET is required (at least 32 characters, not a
 *   placeholder). Startup stops with a clear message otherwise; the value is
 *   never printed.
 * - Development and tests: CLEANTRACK_SECRET if set; else a random secret
 *   generated once and kept in the database (as before), with a warning.
 */
export function resolveSecret(db, { warn = (m) => console.warn(m) } = {}) {
  const fromEnv = process.env.CLEANTRACK_SECRET
  const weak = (s) => s.length < MIN_SECRET_LENGTH || PLACEHOLDER_SECRETS.has(s.trim().toLowerCase())
  if (isProduction()) {
    if (!fromEnv) throw new Error('CLEANTRACK_SECRET is not set. Production needs a random secret of at least 32 characters in the server environment (see README, "Security settings").')
    if (weak(fromEnv)) throw new Error('CLEANTRACK_SECRET is too short or a placeholder. Use a random secret of at least 32 characters (see README, "Security settings").')
    return fromEnv
  }
  if (fromEnv) {
    if (weak(fromEnv)) warn('[CleanTrack] CLEANTRACK_SECRET is weak (shorter than 32 characters or a placeholder). It would be refused in production.')
    return fromEnv
  }
  const row = db.prepare("SELECT value FROM meta WHERE key = 'token_secret'").get()
  if (row) {
    if (process.env.NODE_ENV !== 'test') warn('[CleanTrack] Development: using the sign-in secret stored in the database. Set CLEANTRACK_SECRET in the server environment (required in production).')
    return row.value
  }
  const secret = randomBytes(32).toString('hex')
  db.prepare("INSERT INTO meta (key, value) VALUES ('token_secret', ?)").run(secret)
  return secret
}

/**
 * Short fingerprint of an account's password hash, signed with the server
 * secret. Tokens carry it, so changing a password ends that account's other
 * sessions without any database change.
 */
export const passwordFingerprint = (secret, passwordHash) => createHmac('sha256', secret).update(`pv:${passwordHash}`).digest('base64url').slice(0, 16)

// Password rules for new passwords (sign-up, change password, driver accounts).
export const PASSWORD_MIN = 6
export const PASSWORD_MAX = 128 // upper limit keeps password hashing fast
/** null if acceptable, else a plain message. */
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters for the password.`
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters for the password.`
  if (!password.trim()) return 'The password cannot be only spaces.'
  return null
}

/**
 * Demo sign-in without a password: development only, and only when
 * CLEANTRACK_DEMO_LOGIN=true is set on the server. Never in production.
 */
export const demoLoginEnabled = () => !isProduction() && process.env.CLEANTRACK_DEMO_LOGIN === 'true'
