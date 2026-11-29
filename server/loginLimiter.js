// Limits repeated failed sign-ins (kept in server memory).
//
// - Per account (role + identifier, whether or not the account exists, so the
//   answer never reveals which accounts exist): after 5 failures within 15
//   minutes the identifier is locked for 1 minute, then 2, 4, 8, up to 15
//   minutes for each further failure. A successful sign-in clears it.
// - Per network address: after 20 failures within 15 minutes the address is
//   locked for 15 minutes, so changing the identifier does not get around
//   the limit. Successful sign-ins do not clear it (an attacker's own valid
//   account cannot reset it); it ends when the 15 minutes pass.
// Locks are temporary: nobody is locked out for good.
const MINUTE = 60 * 1000

export function createLoginLimiter({
  now = () => Date.now(),
  accountMax = 5,
  ipMax = 20,
  windowMs = 15 * MINUTE,
  baseLockMs = MINUTE,
  maxLockMs = 15 * MINUTE,
  ipLockMs = 15 * MINUTE,
  maxEntries = 10_000,
} = {}) {
  const entries = new Map() // key -> { failures, first, lockedUntil }

  function current(key) {
    const e = entries.get(key)
    if (!e) return null
    const t = now()
    // Forget old failures once the window has passed and no lock is active.
    if (e.lockedUntil <= t && t - e.first > windowMs) {
      entries.delete(key)
      return null
    }
    return e
  }

  function prune() {
    if (entries.size <= maxEntries) return
    const t = now()
    for (const [k, e] of entries) if (e.lockedUntil <= t && t - e.first > windowMs) entries.delete(k)
    // Still too many: drop the oldest.
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value)
  }

  /** Milliseconds until these keys may try again (0 = not locked). */
  function retryAfter(keys) {
    const t = now()
    let wait = 0
    for (const key of keys) {
      const e = current(key)
      if (e && e.lockedUntil > t) wait = Math.max(wait, e.lockedUntil - t)
    }
    return wait
  }

  function recordFailure({ account, ip }) {
    const t = now()
    for (const [key, max, lockFor] of [
      [account, accountMax, (n) => Math.min(maxLockMs, baseLockMs * 2 ** (n - accountMax))],
      [ip, ipMax, () => ipLockMs],
    ]) {
      if (!key) continue
      const e = current(key) ?? { failures: 0, first: t, lockedUntil: 0 }
      e.failures += 1
      if (e.failures >= max) e.lockedUntil = t + lockFor(e.failures)
      entries.set(key, e)
    }
    prune()
  }

  /** A successful sign-in clears that account's failures (not the address's). */
  function recordSuccess({ account }) {
    if (account) entries.delete(account)
  }

  return { retryAfter, recordFailure, recordSuccess, size: () => entries.size }
}

/** The message shown when locked (the same whether or not the account exists). */
export function lockedMessage(ms) {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE))
  return `Too many sign-in attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`
}
