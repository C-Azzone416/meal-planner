import { openDatabase, transact } from '../../../vendor/framebriar/adapters/browser/storage.mjs'

// Internal prerequisite only. Predicates must validate ownership and the exact
// immutable attempt. All cooperating writers must use the same exclusive lock.
export type ScopeLock = <T>(name: string, work: () => Promise<T>) => Promise<T>
export type Capture = Readonly<{ ref: string; incarnation: string; revision: number }>
type State = { incarnation: string; revision: number }
type Predicate = (value: unknown) => unknown
function decision(value: unknown): unknown {
  // Asynchronous decisions are never authorization. Consume rejected promises
  // without treating them as a transaction result.
  if (value instanceof Promise) void value.catch(() => {})
  return value
}
const stale = () => new Error('feedback revision or authority unavailable')
const uncertain = () => Object.assign(new Error('feedback transaction completion unavailable'), { code: 'storage-uncertain' })
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const validState = (value: unknown): value is State => {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return Object.keys(state).length === 2 && typeof state.incarnation === 'string' && uuid.test(state.incarnation) &&
    Number.isSafeInteger(state.revision) && (state.revision as number) >= 0
}

export function createRevisionStore(options: {
  ref: string
  indexedDB: IDBFactory
  lock: ScopeLock
  timeoutMs?: number
  newIncarnation?: () => string
}) {
  if (!/^[a-f0-9]{64}$/.test(options.ref) || typeof options.lock !== 'function') throw stale()
  const { ref, indexedDB, lock } = options
  const newIncarnation = options.newIncarnation ?? (() => globalThis.crypto.randomUUID())
  const name = `meal-feedback-queue-v1-${ref}`
  const timeoutMs = options.timeoutMs ?? 3000
  const open = (signal?: AbortSignal) => openDatabase({
    indexedDB, name, version: 1, timeoutMs, signal,
    upgrade(db) {
      const incarnation = newIncarnation()
      if (!uuid.test(incarnation)) throw stale()
      db.createObjectStore('rows', { keyPath: 'id' })
      db.createObjectStore('meta').put({ incarnation, revision: 0 }, 'state')
    },
  })
  // The vendor resolves undefined if done was omitted. Only our private envelope
  // proves that the transaction reached a complete, primitive-owned decision.
  async function transaction<T>(mode: 'readonly' | 'readwrite', body: (tx: IDBTransaction, done: (value: T) => void, fail: (error: Error) => void) => void, signal?: AbortSignal): Promise<T> {
    const db = await open(signal)
    const marker = Symbol('completed')
    try {
      const result = await transact<{ marker: symbol; value: T }>(db, ['meta', 'rows'], mode,
        (tx, done, fail) => body(tx, value => done({ marker, value }), fail), { signal, timeoutMs })
      if (!result || result.marker !== marker) throw uncertain()
      return result.value
    } finally { db.close() }
  }
  function allowed(authorized: () => boolean, signal?: AbortSignal) {
    return !signal?.aborted && authorized() === true
  }
  function readState(tx: IDBTransaction, accept: (state: State) => void, fail: (error: Error) => void) {
    const request = tx.objectStore('meta').get('state')
    request.onsuccess = () => {
      try { if (!validState(request.result)) return fail(stale()); accept(request.result) }
      catch (error) { fail(error instanceof Error ? error : stale()) }
    }
  }
  function matches(capture: Capture, state: State) {
    return capture.ref === ref && capture.incarnation === state.incarnation && capture.revision === state.revision
  }
  function check(capture: Capture, authorized: () => boolean, state: State, signal?: AbortSignal) {
    return matches(capture, state) && allowed(authorized, signal)
  }
  function getRow<T>(tx: IDBTransaction, id: string, accept: (value: unknown) => T, done: (value: T) => void, fail: (error: Error) => void) {
    const request = tx.objectStore('rows').get(id)
    request.onsuccess = () => {
      try { done(accept(request.result)) }
      catch (error) { fail(error instanceof Error ? error : stale()) }
    }
  }
  return {
    capture(signal?: AbortSignal) {
      return transaction<Capture>('readonly', (tx, done, fail) => readState(tx, state => done(Object.freeze({ ref, ...state })), fail), signal)
    },
    read(capture: Capture, authorized: () => boolean, id: string, signal?: AbortSignal) {
      return transaction<unknown>('readonly', (tx, done, fail) => readState(tx, state => {
        if (!check(capture, authorized, state, signal)) return fail(stale())
        getRow(tx, id, value => { if (!allowed(authorized, signal)) throw stale(); return value }, done, fail)
      }, fail), signal)
    },
    put(capture: Capture, authorized: () => boolean, id: string, value: { id: string }, approve: Predicate, signal?: AbortSignal) {
      // Copy before waiting for the lock; the caller cannot change the proposed row.
      const row = structuredClone(value)
      if (!id || row.id !== id) throw stale()
      return lock(name, () => transaction<void>('readwrite', (tx, done, fail) => readState(tx, state => {
        if (!check(capture, authorized, state, signal)) return fail(stale())
        getRow(tx, id, current => {
          if (decision(approve(current)) !== true || !allowed(authorized, signal)) throw stale()
          tx.objectStore('rows').put(row)
        }, done, fail)
      }, fail), signal))
    },
    remove(capture: Capture, authorized: () => boolean, id: string, approve: Predicate, signal?: AbortSignal) {
      return lock(name, () => transaction<void>('readwrite', (tx, done, fail) => readState(tx, state => {
        if (!check(capture, authorized, state, signal)) return fail(stale())
        getRow(tx, id, current => {
          if (current === undefined || decision(approve(current)) !== true || !allowed(authorized, signal)) throw stale()
          tx.objectStore('rows').delete(id)
        }, done, fail)
      }, fail), signal))
    },
    erase(capture: Capture, authorized: () => boolean, select: Predicate, signal?: AbortSignal) {
      return lock(name, () => transaction<number>('readwrite', (tx, done, fail) => readState(tx, state => {
        if (!check(capture, authorized, state, signal) || state.revision === Number.MAX_SAFE_INTEGER) return fail(stale())
        const rows = tx.objectStore('rows'), request = rows.openCursor()
        const keys: IDBValidKey[] = []
        request.onsuccess = () => {
          try {
            const cursor = request.result
            if (cursor) {
              const selected = decision(select(cursor.value))
              if (selected !== true && selected !== false) throw stale()
              if (selected) keys.push(cursor.primaryKey)
              cursor.continue()
              return
            }
            if (!allowed(authorized, signal)) throw stale()
            for (const key of keys) rows.delete(key)
            tx.objectStore('meta').put({ ...state, revision: state.revision + 1 }, 'state')
            done(keys.length)
          } catch (error) { fail(error instanceof Error ? error : stale()) }
        }
      }, fail), signal))
    },
    async initiate<T>(capture: Capture, authorized: () => boolean, id: string, approve: Predicate, start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const launched = await lock(name, async () => {
        const valid = await transaction<boolean>('readonly', (tx, done, fail) => readState(tx, state => {
          if (!check(capture, authorized, state, signal)) return fail(stale())
          getRow(tx, id, current => current !== undefined && decision(approve(current)) === true && allowed(authorized, signal), done, fail)
        }, fail), signal)
        if (valid !== true || !allowed(authorized, signal)) throw stale()
        // start must actually initiate synchronously; response may settle later.
        return { pending: start() }
      })
      return launched.pending
    },
  }
}
