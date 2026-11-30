// Pieces shared by the SQLite and PostgreSQL database adapters (server/db.js).
//
// Every adapter offers the same promise-based operations:
//   all(sql, params)  -> rows          get(sql, params) -> row | undefined
//   run(sql, params)  -> { changes }   exec(sql)        -> runs SQL without parameters
//   transaction(fn)   -> fn's result; all queries made inside fn (also in
//                        helpers that receive the same adapter) belong to the
//                        transaction; a nested call becomes a savepoint
//   close()
// SQL is written with `?` placeholders; the PostgreSQL adapter turns them into
// $1, $2, ... (see convertPlaceholders).

/**
 * A database error with a portable `code` (PostgreSQL SQLSTATE style).
 * It carries only what is safe to log: codes, constraint, table and column
 * names. On PostgreSQL the driver's error is NOT kept (its `detail`, `hint`
 * and `where` can contain row values: emails, password hashes, ...), and the
 * message is rebuilt from the code and names. SQLite's messages name columns
 * only, never values, so they are kept.
 */
export class DatabaseError extends Error {
  constructor(message, { code = null, constraint = null, table = null, column = null, dialect, originalCode = null, errcode, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'DatabaseError'
    this.code = code // e.g. '23505' unique, '23514' check, 'P0001' raised by a trigger
    this.constraint = constraint // PostgreSQL constraint/index name (null on SQLite)
    this.table = table
    this.column = column
    this.dialect = dialect
    // The driver's own code, unchanged (SQLite: ERR_SQLITE_ERROR + errcode; PostgreSQL: the SQLSTATE).
    this.originalCode = originalCode
    if (errcode !== undefined) this.errcode = errcode
  }
}

export const SQLSTATE = Object.freeze({
  UNIQUE: '23505',
  CHECK: '23514',
  NOT_NULL: '23502',
  FOREIGN_KEY: '23503',
  RAISED: 'P0001',
})

// SQLite extended result codes -> the matching SQLSTATE.
const SQLITE_CODES = {
  2067: SQLSTATE.UNIQUE, // SQLITE_CONSTRAINT_UNIQUE
  1555: SQLSTATE.UNIQUE, // SQLITE_CONSTRAINT_PRIMARYKEY
  275: SQLSTATE.CHECK, // SQLITE_CONSTRAINT_CHECK
  1299: SQLSTATE.NOT_NULL, // SQLITE_CONSTRAINT_NOTNULL
  787: SQLSTATE.FOREIGN_KEY, // SQLITE_CONSTRAINT_FOREIGNKEY
  1811: SQLSTATE.RAISED, // SQLITE_CONSTRAINT_TRIGGER (RAISE(ABORT, ...))
}

export function sqliteError(err) {
  if (err instanceof DatabaseError || !err || typeof err !== 'object' || !('errcode' in err)) return err
  const table = /constraint failed: (\w+)\./.exec(err.message)?.[1] ?? null
  return new DatabaseError(err.message, { code: SQLITE_CODES[err.errcode] ?? null, table, dialect: 'sqlite', originalCode: err.code ?? null, errcode: err.errcode, cause: err })
}

// SQLSTATE classes (first two characters) -> plain words, for log messages.
const SQLSTATE_CLASSES = {
  '08': 'connection exception',
  22: 'data exception',
  23: 'integrity constraint violation',
  28: 'invalid authorization',
  '3D': 'invalid database name',
  '3F': 'invalid schema name',
  40: 'transaction rollback',
  42: 'syntax error or access rule violation',
  53: 'insufficient resources',
  57: 'operator intervention',
  P0: 'raised by a database function',
  XX: 'internal error',
}
// Messages raised by CleanTrack's own triggers: fixed words, never data.
const OWN_MESSAGES = /^(PERSONNEL_SHIFT_FULL|PERSONNEL_INVALID_SHIFT)$/

/** A log-safe message for a PostgreSQL error: code, class and names only. */
function safePostgresMessage(err) {
  if (OWN_MESSAGES.test(err.message ?? '')) return err.message
  const parts = [`PostgreSQL error ${err.code} (${SQLSTATE_CLASSES[err.code.slice(0, 2)] ?? 'database error'})`]
  if (err.constraint) parts.push(`constraint "${err.constraint}"`)
  if (err.table) parts.push(`table "${err.table}"`)
  if (err.column) parts.push(`column "${err.column}"`)
  return parts.join(', ')
}

export function postgresError(err) {
  if (err instanceof DatabaseError || !err || typeof err !== 'object' || typeof err.code !== 'string' || !/^[0-9A-Z]{5}$/.test(err.code)) return err
  // Only safe fields are copied; the driver's error (detail, hint, where, values) is dropped.
  return new DatabaseError(safePostgresMessage(err), {
    code: err.code,
    constraint: err.constraint ?? null,
    table: err.table ?? null,
    column: err.column ?? null,
    dialect: 'postgres',
    originalCode: err.code,
  })
}

/**
 * `?` placeholders -> $1, $2, ... A `?` inside a 'string', "identifier",
 * $tag$ quoted text, -- comment or block comment is left alone.
 */
export function convertPlaceholders(sql) {
  let out = ''
  let n = 0
  for (let i = 0; i < sql.length; ) {
    const c = sql[i]
    const two = sql.slice(i, i + 2)
    let end = -1
    if (c === "'" || c === '"') {
      end = i + 1
      while (end < sql.length) {
        if (sql[end] === c) {
          if (sql[end + 1] === c) end += 2 // doubled quote inside the text
          else break
        } else end++
      }
      end = Math.min(end + 1, sql.length)
    } else if (two === '--') {
      end = sql.indexOf('\n', i)
      end = end === -1 ? sql.length : end
    } else if (two === '/*') {
      end = sql.indexOf('*/', i + 2)
      end = end === -1 ? sql.length : end + 2
    } else if (c === '$' && /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.test(sql.slice(i))) {
      const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(sql.slice(i))[0]
      if (!/^\$\d+\$$/.test(tag)) {
        end = sql.indexOf(tag, i + tag.length)
        end = end === -1 ? sql.length : end + tag.length
      }
    }
    if (end !== -1) {
      out += sql.slice(i, end)
      i = end
    } else if (c === '?') {
      out += `$${++n}`
      i++
    } else {
      out += c
      i++
    }
  }
  return out
}

/** Runs async jobs one at a time, in the order they were queued. */
export function createQueue() {
  let tail = Promise.resolve()
  let pending = 0
  return {
    run(job) {
      pending++
      const result = tail.then(() => job())
      tail = result.then(
        () => pending--,
        () => pending--,
      )
      return result
    },
    get pending() {
      return pending
    },
    /** Resolves once every job queued so far has finished. */
    idle() {
      return tail
    },
  }
}
