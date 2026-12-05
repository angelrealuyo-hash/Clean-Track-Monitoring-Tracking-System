// CleanTrack REST API (Express). Mounted at /api by the Vite dev server and by
// server/index.js in production.
//
//   POST /api/auth/login       { role, identifier, password }      -> { token, user }
//   POST /api/auth/register    resident sign-up                     -> { token, user }
//   GET  /api/state            this user's data snapshot (role-filtered)
//   POST /api/actions          { type, payload }                    -> new snapshot
//   GET  /api/events?token=    live "data changed" stream (Server-Sent Events)
//   GET  /api/admin/email-log  email attempts (admin)
//   GET  /api/admin/locations  simulated location history (admin; ?truck= for one truck)
//   GET  /api/admin/reset      may Demo Reset run here? { allowed, reason }
//   POST /api/admin/reset      Demo Reset (demo database copies only; see server/demoReset.js)
import express from 'express'
import { DEFAULT_DB_PATH, openConfiguredDatabase } from './db.js'
import { createService } from './service.js'
import { hashPassword, signToken, verifyPassword, verifyToken } from './auth.js'
import { apiSecurityHeaders, demoLoginEnabled, passwordFingerprint, passwordProblem, resolveSecret, strictCredentials } from './security.js'
import { assertNoPublicPasswords } from './credentials.js'
import { describeError } from './logSafe.js'
import { createLoginLimiter, lockedMessage } from './loginLimiter.js'
import { findAccount, getAccountByRef, recentLocations, updateAccount } from './repository.js'
import { emailLog, emailConfig } from './email.js'
import { HttpError } from './policy.js'
import { canViewImage, getImage } from './uploads.js'
import { CONFIRM_PHRASE, DEMO_BASELINE_PATH, LOCKED_MESSAGE, demoResetStatus, restoreActivity, withBaseline } from './demoReset.js'
import { demoUsers } from '../src/data/users.js'
import { normalizePhone } from '../src/utils/validate.js'

export const DEMO_RESET_LOCKED = LOCKED_MESSAGE
const RESET_COOLDOWN_MS = 10_000

// Async: opens the configured database (unless `db` is given), loads the data
// and checks the security settings before the API is returned.
//   db: a database adapter (server/db.js); default: PostgreSQL when
//       DATABASE_URL is set, else SQLite. A database opened here is closed by close().
//   demoReset (tests only): { baselinePath, mainDbPath } for Demo Reset checks.
// Sign-ups per network address: 20 attempts within 15 minutes, then a 15-minute
// wait (generous for a sign-up drive on one barangay Wi-Fi; stops mass sign-ups).
const createSignupLimiter = () => createLoginLimiter({ ipMax: 20 })

// The background job interval from CLEANTRACK_TICK_MS: unset or empty -> 15 s;
// 0 -> OFF (no automatic reminders, Pick Up Checks, truck alerts, simulated GPS
// log points or email sending; for supervised checks only); 1000 or more -> that
// many milliseconds. Anything else is refused at startup.
export function tickMsFromEnv(value = process.env.CLEANTRACK_TICK_MS) {
  if (value === undefined || String(value).trim() === '') return 15_000
  const n = Number(value)
  if (n === 0) return 0
  if (!Number.isInteger(n) || n < 1000) throw new Error('CLEANTRACK_TICK_MS must be 0 (background job off) or a whole number of milliseconds of at least 1000.')
  return n
}

export async function createApi({ db, tickMs = 15_000, limiter = createLoginLimiter(), signupLimiter = createSignupLimiter(), demoReset = {} } = {}) {
  const ownsDb = !db
  db ??= await openConfiguredDatabase()
  let service, secret
  try {
    // One server per PostgreSQL database (npm start / npm run dev open it here):
    // a second one refuses to start instead of running a second background job.
    if (ownsDb && db.holdInstanceLock) await db.holdInstanceLock()
    // Production, PostgreSQL and demo mode refuse to start without a strong
    // CLEANTRACK_SECRET (server/security.js), checked before anything is written.
    secret = await resolveSecret(db)
    service = await createService(db)
    // PostgreSQL and demo mode never run with the public demo passwords (server/credentials.js).
    if (db.dialect === 'postgres' || strictCredentials()) await assertNoPublicPasswords(db)
  } catch (err) {
    if (ownsDb) await db.close()
    throw err
  }
  const demoResetPaths = { baselinePath: demoReset.baselinePath ?? DEMO_BASELINE_PATH, mainDbPath: demoReset.mainDbPath ?? DEFAULT_DB_PATH }
  const api = express.Router()
  api.use(apiSecurityHeaders)
  api.use(express.json({ limit: '1mb' }))

  // Background job: automatic notifications + email queue (in the service's
  // one-at-a-time queue). A tick is skipped while the previous one still waits
  // or runs. Cleared by close().
  let ticking = false
  const timer = tickMs ? setInterval(() => safeTick(), tickMs) : null
  // The "truck is near" check also runs on its own, every 3 s at most, so an
  // alert goes out soon after the simulated truck comes within range (the
  // full tick above may be 15 s apart). Off when the background job is off.
  const PROXIMITY_MS = 3000
  let checkingNear = false
  const nearTimer = tickMs > PROXIMITY_MS ? setInterval(() => safeNearCheck(), PROXIMITY_MS) : null
  async function safeNearCheck() {
    if (checkingNear || ticking) return
    checkingNear = true
    try {
      await service.checkProximity()
    } catch (err) {
      console.error('CleanTrack truck alert check failed:', describeError(err))
    } finally {
      checkingNear = false
    }
  }
  async function safeTick() {
    if (ticking) return
    ticking = true
    try {
      await service.tick()
    } catch (err) {
      console.error('CleanTrack tick failed:', describeError(err))
    } finally {
      ticking = false
    }
  }

  const userFromToken = async (token) => {
    const payload = verifyToken(secret, token)
    if (!payload) return null
    // The account must still exist and be active (e.g. a disabled driver), and
    // the token must be from its current password: changing a password ends
    // the account's other sessions.
    const account = await getAccountByRef(db, payload.role, payload.refId)
    if (!account || !account.active) return null
    if (payload.pv !== passwordFingerprint(secret, account.password_hash)) return null
    return { role: payload.role, refId: payload.refId, name: payload.name }
  }

  const requireUser = (roles) => async (req, res, next) => {
    const header = req.get('authorization') ?? ''
    const user = await userFromToken(header.startsWith('Bearer ') ? header.slice(7) : '')
    if (!user) return res.status(401).json({ error: 'Please sign in again.' })
    if (roles && !roles.includes(user.role)) return res.status(403).json({ error: 'You are not allowed to do that.' })
    req.user = user
    next()
  }

  const nameFor = (role, refId) => {
    if (role === 'admin') return demoUsers.admin.name
    const list = role === 'driver' ? service.state.drivers : service.state.residents
    return list.find((x) => x.id === refId)?.name ?? ''
  }

  const issue = async (role, refId) => {
    const user = { role, refId, name: nameFor(role, refId) }
    const account = await getAccountByRef(db, role, refId)
    const pv = passwordFingerprint(secret, account.password_hash)
    return { token: signToken(secret, { ...user, pv }), user: { ...user, ...(role === 'admin' ? { title: demoUsers.admin.title, initials: demoUsers.admin.initials } : {}) } }
  }

  // Failed sign-in limits (server/loginLimiter.js). The address is the
  // connection's (set "trust proxy" in server/index.js behind a proxy).
  const clientIp = (req) => `ip:${req.ip ?? req.socket?.remoteAddress ?? 'unknown'}`
  const accountKey = (role, identifier) => {
    const id = identifier.trim().toLowerCase()
    // The same resident phone written differently counts as one identifier.
    return `acct:${role}:${(role === 'resident' && normalizePhone(id)) || id}`
  }
  const refuseIfLocked = (res, keys) => {
    const wait = limiter.retryAfter(keys)
    if (!wait) return false
    res.set('Retry-After', String(Math.ceil(wait / 1000)))
    res.status(429).json({ error: lockedMessage(wait) })
    return true
  }

  // ---------- Auth ----------
  api.post('/auth/login', async (req, res) => {
    const { role, identifier, password } = req.body ?? {}
    if (!['admin', 'driver', 'resident'].includes(role) || typeof identifier !== 'string' || typeof password !== 'string')
      return res.status(400).json({ error: 'Enter your sign-in details.' })
    const id = identifier.trim()
    const keys = { account: accountKey(role, id), ip: clientIp(req) }
    // Locked (too many failures): refused before the password is checked, with
    // the same answer whether or not the account exists.
    if (refuseIfLocked(res, [keys.account, keys.ip])) return
    // Residents may also sign in with their mobile number in any common format.
    const phone = role === 'resident' ? normalizePhone(id) : null
    const account = (await findAccount(db, role, id.toLowerCase())) ?? (phone ? await findAccount(db, role, phone) : null)
    if (!account || password.length > 1024 || !verifyPassword(password, account.password_hash)) {
      limiter.recordFailure(keys)
      return res.status(401).json({ error: 'Wrong email or password.' })
    }
    limiter.recordSuccess(keys)
    if (!account.active) return res.status(403).json({ error: 'This account is disabled. Please contact the barangay office.' })
    res.json(await issue(role, account.ref_id))
  })

  api.post('/auth/register', async (req, res, next) => {
    // Every attempt counts (successful or not), per network address.
    const key = `signup:${clientIp(req)}`
    const wait = signupLimiter.retryAfter([key])
    if (wait) {
      const minutes = Math.max(1, Math.ceil(wait / 60_000))
      res.set('Retry-After', String(Math.ceil(wait / 1000)))
      return res.status(429).json({ error: `Too many sign-ups from this network. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.` })
    }
    signupLimiter.recordFailure({ ip: key })
    try {
      const user = await service.register(req.body ?? {})
      res.status(201).json(await issue('resident', user.refId))
    } catch (err) {
      next(err)
    }
  })

  api.get('/me', requireUser(), (req, res) => res.json({ user: req.user }))

  // Change your own password (any role). Requires the current password (with
  // the same attempt limits as sign-in). Other sessions of this account end;
  // this one continues with the new token returned.
  api.post('/auth/password', requireUser(), async (req, res) => {
    const { current, next } = req.body ?? {}
    const keys = { account: `pw:${req.user.role}:${req.user.refId}`, ip: clientIp(req) }
    if (refuseIfLocked(res, [keys.account, keys.ip])) return
    const account = await getAccountByRef(db, req.user.role, req.user.refId)
    if (!account || typeof current !== 'string' || current.length > 1024 || !verifyPassword(current, account.password_hash)) {
      limiter.recordFailure(keys)
      return res.status(400).json({ error: 'Your current password is not correct.' })
    }
    limiter.recordSuccess(keys)
    const problem = passwordProblem(next)
    if (problem) return res.status(400).json({ error: problem.replace('the password', 'the new password') })
    if (next === current) return res.status(400).json({ error: 'Choose a new password that is different from the current one.' })
    await updateAccount(db, req.user.role, req.user.refId, { password_hash: hashPassword(next) })
    res.json({ ok: true, token: (await issue(req.user.role, req.user.refId)).token })
  })

  // Demo sign-in without a password: DEVELOPMENT ONLY, and only when the
  // server sets CLEANTRACK_DEMO_LOGIN=true (server/security.js). Always off in
  // production. The demo screens' buttons use it; no password is in the app.
  const DEMO_REF = { admin: 'ADMIN', driver: demoUsers.driver.id, resident: demoUsers.resident.id }
  api.get('/auth/demo', (req, res) => res.json({ enabled: demoLoginEnabled() }))
  api.post('/auth/demo', async (req, res) => {
    if (!demoLoginEnabled()) return res.status(404).json({ error: 'Demo sign-in is turned off.' })
    const role = req.body?.role
    const account = DEMO_REF[role] && (await getAccountByRef(db, role, DEMO_REF[role]))
    if (!account || !account.active) return res.status(404).json({ error: 'The demo account is not available.' })
    res.json(await issue(role, account.ref_id))
  })

  // ---------- Data ----------
  api.get('/state', requireUser(), async (req, res) => res.json(await service.snapshotFor(req.user)))

  api.post('/actions', requireUser(), async (req, res, next) => {
    try {
      res.json(await service.perform(req.user, req.body))
    } catch (err) {
      next(err)
    }
  })

  // Live updates: tells open screens to reload their snapshot.
  api.get('/events', async (req, res) => {
    const user = await userFromToken(String(req.query.token ?? ''))
    if (!user) return res.status(401).end()
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    res.flushHeaders?.()
    res.write(`data: ${service.state.version}\n\n`)
    const off = service.subscribe((version) => res.write(`data: ${version}\n\n`))
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
    req.on('close', () => {
      off()
      clearInterval(ping)
    })
  })

  // ---------- Images (report photos, profile pictures) ----------
  // Only for signed-in users allowed to see that image (never public).
  api.get('/images/:id', requireUser(), async (req, res) => {
    const row = await getImage(db, req.params.id)
    if (!row) return res.status(404).json({ error: 'Image not found.' })
    if (!canViewImage(req.user, row, service.state)) return res.status(403).json({ error: 'You are not allowed to see this image.' })
    res.set({ 'Content-Type': row.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' })
    res.send(Buffer.from(row.data))
  })

  // ---------- Admin tools ----------
  api.get('/admin/email-log', requireUser(['admin']), async (req, res) => res.json({ config: emailConfig(), entries: await emailLog(db) }))
  // ?truck=TRK-02 limits the history to one truck.
  api.get('/admin/locations', requireUser(['admin']), async (req, res) => {
    const truck = typeof req.query.truck === 'string' && /^[A-Za-z0-9-]{1,12}$/.test(req.query.truck) ? req.query.truck : null
    res.json({ entries: await recentLocations(db, 25, truck) })
  })
  // Demo Reset (server/demoReset.js): only on a marked demo database copy,
  // never in production or where Supabase/PostgreSQL is configured; checked
  // here on every request. Locked by default (e.g. the main database).
  api.get('/admin/reset', requireUser(['admin']), async (req, res) => res.json(await demoResetStatus(db, demoResetPaths)))
  let resetRunning = false
  let lastReset = 0
  api.post('/admin/reset', requireUser(['admin']), async (req, res, next) => {
    const status = await demoResetStatus(db, demoResetPaths)
    if (!status.allowed) return res.status(403).json({ error: status.reason === LOCKED_MESSAGE ? DEMO_RESET_LOCKED : status.reason })
    if (req.body?.confirm !== CONFIRM_PHRASE) return res.status(400).json({ error: `Type ${CONFIRM_PHRASE} to confirm the reset.` })
    // One reset at a time, and not twice in a row by accident.
    if (resetRunning) return res.status(409).json({ error: 'A reset is already running.' })
    if (Date.now() - lastReset < RESET_COOLDOWN_MS) return res.status(429).json({ error: 'The demo data was just reset. Please wait a few seconds.' })
    resetRunning = true
    try {
      const counts = await withBaseline(db, demoResetPaths.baselinePath, () => service.replaceFromDatabase((d) => restoreActivity(d)))
      lastReset = Date.now()
      res.json({ ok: true, restored: counts })
    } catch (err) {
      next(err)
    } finally {
      resetRunning = false
    }
  })

  // ---------- Errors ----------
  api.use((req, res) => res.status(404).json({ error: 'Not found.' }))
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message })
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large.' })
    if (err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid request.' })
    // Log-safe: codes and names only, never values (server/logSafe.js).
    console.error('CleanTrack API error:', describeError(err))
    res.status(500).json({ error: 'Something went wrong on the server. Please try again.' })
  })

  return {
    router: api,
    service,
    db,
    /** Stops the background job, waits for queued work, and closes a database opened by createApi. */
    async close() {
      if (timer) clearInterval(timer)
      if (nearTimer) clearInterval(nearTimer)
      await service.idle()
      if (ownsDb) await db.close()
    },
  }
}

