// Keeps the public demo passwords (server/demoAccounts.js, visible in the
// source code) out of PostgreSQL and demo-mode deployments.
//
// - credentialProblem(): a password that may not be used for an account on
//   such a deployment (too short, or one of the public demo passwords).
// - publicPasswordAccounts(): accounts whose stored hash matches a public
//   demo password (checked by hashing; nothing is printed).
// - assertNoPublicPasswords(): stops startup if there are any.
// Passwords and hashes are never logged: messages name account IDs only.
import { verifyPassword } from './auth.js'
import { demoPasswords } from './demoAccounts.js'
import { DEPLOYED_PASSWORD_MIN, passwordProblem } from './security.js'

const PUBLIC_PASSWORDS = Object.freeze(Object.values(demoPasswords))

export const isPublicDemoPassword = (password) => PUBLIC_PASSWORDS.includes(password)

/** Why `password` cannot be used for a deployed account (null = fine). */
export function credentialProblem(password, label = 'password') {
  if (typeof password !== 'string' || password.length < DEPLOYED_PASSWORD_MIN) return `The ${label} needs at least ${DEPLOYED_PASSWORD_MIN} characters.`
  if (isPublicDemoPassword(password)) return `The ${label} is one of the public demo passwords in the source code. Choose a private one.`
  return passwordProblem(password)
}

/** IDs of accounts whose password is a public demo password. */
export async function publicPasswordAccounts(db) {
  const rows = await db.all('SELECT id, password_hash FROM accounts')
  return rows.filter((a) => PUBLIC_PASSWORDS.some((p) => verifyPassword(p, a.password_hash))).map((a) => a.id)
}

export class UnsafeCredentialsError extends Error {
  constructor(ids) {
    super(
      `Refusing to start: ${ids.length} account(s) (${ids.join(', ')}) use a public demo password from the source code. ` +
        'A PostgreSQL or demo-mode server never runs with them. Give these accounts private passwords on a development copy first. No data was changed.',
    )
    this.name = 'UnsafeCredentialsError'
    this.accounts = ids
  }
}

export async function assertNoPublicPasswords(db) {
  const ids = await publicPasswordAccounts(db)
  if (ids.length) throw new UnsafeCredentialsError(ids)
}
