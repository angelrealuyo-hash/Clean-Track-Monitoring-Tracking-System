// SQLite adapter (Node's built-in node:sqlite). The default database.
//
// One connection is shared, so a transaction must not pick up queries from
// other requests: while a transaction runs, queries from outside it wait for
// it to finish (queries inside it, found through AsyncLocalStorage, run at
// once). The outermost transaction is BEGIN IMMEDIATE, which takes the write
// lock before anything is read (a second server on the same file waits).
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import { createQueue, sqliteError } from './dbShared.js'

const adapters = new WeakMap()

/** Wraps an open DatabaseSync (the same adapter is returned for the same connection). */
export function sqliteAdapter(raw) {
  if (!(raw instanceof DatabaseSync)) throw new TypeError('sqliteAdapter needs a node:sqlite DatabaseSync')
  let adapter = adapters.get(raw)
  if (!adapter) {
    adapter = new SqliteAdapter(raw)
    adapters.set(raw, adapter)
  }
  return adapter
}

class SqliteAdapter {
  dialect = 'sqlite'
  // SQLite compares text byte by byte already (BINARY), like COLLATE "C".
  collateC = ''

  #raw
  #lock = createQueue()
  #tx = new AsyncLocalStorage()
  #statements = new Map()

  constructor(raw) {
    this.#raw = raw
  }

  /** The node:sqlite connection (SQLite-only code: migrations, Demo Reset, tests). */
  get raw() {
    return this.#raw
  }

  /** The database file (null for an in-memory database). */
  location() {
    return this.#raw.location?.() || null
  }

  #prepare(sql) {
    let st = this.#statements.get(sql)
    if (!st) {
      st = this.#raw.prepare(sql)
      if (this.#statements.size > 500) this.#statements.clear()
      this.#statements.set(sql, st)
    }
    return st
  }

  // Inside this connection's transaction: run now. Otherwise wait for any
  // transaction in progress, then run.
  #use(fn) {
    const call = () => {
      try {
        return fn()
      } catch (err) {
        throw sqliteError(err)
      }
    }
    if (this.#tx.getStore()) return Promise.resolve().then(call)
    return this.#lock.run(call)
  }

  all(sql, params = []) {
    return this.#use(() => this.#prepare(sql).all(...params))
  }

  get(sql, params = []) {
    return this.#use(() => this.#prepare(sql).get(...params))
  }

  run(sql, params = []) {
    return this.#use(() => {
      const r = this.#prepare(sql).run(...params)
      return { changes: Number(r.changes) }
    })
  }

  exec(sql) {
    return this.#use(() => {
      this.#raw.exec(sql)
    })
  }

  async transaction(fn) {
    const ctx = this.#tx.getStore()
    if (ctx) {
      const name = `sp${++ctx.depth}`
      this.#raw.exec(`SAVEPOINT ${name}`)
      try {
        const result = await fn()
        this.#raw.exec(`RELEASE ${name}`)
        return result
      } catch (err) {
        this.#raw.exec(`ROLLBACK TO ${name}`)
        this.#raw.exec(`RELEASE ${name}`)
        throw sqliteError(err)
      } finally {
        ctx.depth--
      }
    }
    return this.#lock.run(async () => {
      try {
        this.#raw.exec('BEGIN IMMEDIATE')
      } catch (err) {
        throw sqliteError(err)
      }
      try {
        const result = await this.#tx.run({ depth: 0 }, fn)
        this.#raw.exec('COMMIT')
        return result
      } catch (err) {
        if (this.#raw.isTransaction) this.#raw.exec('ROLLBACK')
        throw sqliteError(err)
      }
    })
  }

  async close() {
    await this.#lock.idle()
    this.#statements.clear()
    if (this.#raw.isOpen) this.#raw.close()
  }
}
