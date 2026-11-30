// Turns an error into a log line that cannot leak personal data or secrets.
// Every server log of an error goes through describeError().
//
// - Database errors: name, dialect, code, constraint, table and column only
//   (DatabaseError already holds nothing else; see server/dbShared.js).
// - Other errors: name, code, message and stack frames. The error object's
//   other fields are never printed (e.g. a URL error's `input`, which would
//   hold a connection string with its password), and the text is scrubbed of
//   connection strings, email addresses, password hashes, tokens and
//   password=... style values, in case one is part of a message.
// SQL parameter values are never logged anywhere.
import { DatabaseError } from './dbShared.js'

const PATTERNS = [
  // Connection strings (user, password, host): postgres://, postgresql://, ...
  [/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s'"<>)]+/gi, '$1://[redacted]'],
  // Email addresses.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '[email]'],
  // CleanTrack password hashes (scrypt:salt:hash).
  [/scrypt:[0-9a-f]+:[0-9a-f]+/gi, '[password-hash]'],
  // Signed sign-in tokens (body.signature) and JWT-like values.
  [/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]{8,})?\b/g, '[token]'],
  // password=..., secret: ..., token=..., api_key=...
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|service[_-]?role[_-]?key)(\s*[=:]\s*)[^\s,;'"]+/gi, '$1$2[redacted]'],
]

/** Removes connection strings, emails, password hashes, tokens and secret values from text. */
export function scrub(text) {
  return PATTERNS.reduce((t, [re, replacement]) => t.replace(re, replacement), String(text))
}

/**
 * A log-safe description of an error. `stack: false` gives one line (startup
 * messages); otherwise the stack frames follow (they hold file names and line
 * numbers, never data).
 */
export function describeError(err, { stack = true } = {}) {
  if (err instanceof DatabaseError) {
    const fields = [`code=${err.code ?? 'none'}`]
    if (err.constraint) fields.push(`constraint=${err.constraint}`)
    if (err.table) fields.push(`table=${err.table}`)
    if (err.column) fields.push(`column=${err.column}`)
    return `DatabaseError (${err.dialect}) ${fields.join(' ')}: ${scrub(err.message)}`
  }
  if (err instanceof Error) {
    const head = `${err.name}${err.code ? ` [${err.code}]` : ''}: ${err.message}`
    const frames = stack && typeof err.stack === 'string' ? err.stack.split('\n').filter((l) => /^\s+at /.test(l)) : []
    return scrub([head, ...frames].join('\n'))
  }
  return scrub(String(err))
}
