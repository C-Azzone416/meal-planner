import { openDatabase, transact } from '../../../vendor/framebriar/adapters/browser/storage.mjs'

// Internal prerequisite, not the SDK queue. Callers must validate ownership,
// authorization, row contents and exact attempt identity in their transactions.
// The injected lock must be exclusive across all cooperating tabs for this name,
// and must reject when unavailable. Notifications alone are not a lock.
export type ScopeLock = <T>(name: string, work: () => Promise<T>) => Promise<T>
type Body<T> = (rows: IDBObjectStore, done: (value: T) => void, fail: (error: Error) => void) => void
const stale = () => new Error('feedback revision or authority unavailable')

export function createRevisionStore(options: {
  // Derived account-generation reference, not a raw scope or a grant identity.
  ref: string
  indexedDB: IDBFactory
  lock: ScopeLock
  timeoutMs?: number
}) {
  if (!/^[a-f0-9]{64}$/.test(options.ref) || typeof options.lock !== 'function') throw stale()
  const name = `meal-feedback-queue-v1-${options.ref}`
  const timeoutMs = options.timeoutMs ?? 3000
  const open = (signal?: AbortSignal) => openDatabase({
    indexedDB: options.indexedDB, name, version: 1, timeoutMs, signal,
    upgrade(db, tx) {
      db.createObjectStore('rows', { keyPath: 'id' })
      const meta = db.createObjectStore('meta')
      meta.put(0, 'revision')
      // Prevent an unused upgrade transaction from being overlooked by types.
      void tx
    },
  })
  async function transaction<T>(mode: IDBTransactionMode, body: (tx: IDBTransaction, done: (value: T) => void, fail: (error: Error) => void) => void, signal?: AbortSignal) {
    const db = await open(signal)
    try {
      return await transact<T>(db, ['meta', 'rows'], mode, body, { signal, timeoutMs })
    } finally {
      db.close()
    }
  }
  const valid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
  function readRevision(tx: IDBTransaction, use: (revision: number) => void, fail: (error: Error) => void) {
    const request = tx.objectStore('meta').get('revision')
    request.onsuccess = () => valid(request.result) ? use(request.result) : fail(stale())
  }
  return {
    // Capture before preparation, token lookup, or any other asynchronous work.
    capture(signal?: AbortSignal) {
      return transaction<number>('readonly', (tx, done, fail) => readRevision(tx, done, fail), signal)
    },
    // Internal only: queue code must additionally authenticate the operation and
    // strictly validate all rows in this same transaction. Never expose to SDK.
    guarded<T>(revision: number, authorized: () => boolean, mode: IDBTransactionMode, body: Body<T>, signal?: AbortSignal) {
      const run = () => transaction<T>(mode, (tx, done, fail) => readRevision(tx, current => {
        if (current !== revision || !authorized()) return fail(stale())
        body(tx.objectStore('rows'), done, fail)
      }, fail), signal)
      // Cooperating writes cannot replace or remove a validated row between
      // final validation and synchronous request initiation.
      return mode === 'readonly' ? run() : options.lock(name, run)
    },
    // The caller selects only verifiably owned rows in the transaction. Revision
    // advancement commits atomically with those deletions, including an empty set.
    erase<T>(authorized: () => boolean, body: Body<T>, signal?: AbortSignal) {
      return options.lock(name, () => transaction<T>('readwrite', (tx, done, fail) => readRevision(tx, revision => {
        if (!authorized() || revision === Number.MAX_SAFE_INTEGER) return fail(stale())
        body(tx.objectStore('rows'), result => {
          if (!authorized()) return fail(stale())
          tx.objectStore('meta').put(revision + 1, 'revision')
          done(result)
        }, fail)
      }, fail), signal))
    },
    // Final validation and synchronous request initiation share the erase lock.
    // The returned request may complete after the lock is released. Authorization
    // and the exact row/attempt must be rechecked in validate under this lock.
    async initiate<T>(revision: number, authorized: () => boolean, validate: Body<void>, start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const launched = await options.lock(name, async () => {
        await transaction<void>('readonly', (tx, done, fail) => readRevision(tx, current => {
          if (current !== revision || !authorized()) return fail(stale())
          validate(tx.objectStore('rows'), done, fail)
        }, fail), signal)
        if (signal?.aborted || !authorized()) throw stale()
        return { pending: start() }
      })
      return launched.pending
    },
  }
}
