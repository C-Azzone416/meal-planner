import { openDatabase, transact } from '../../../vendor/framebriar/adapters/browser/storage.mjs'

// Internal prerequisite only. Predicates must validate ownership and the exact
// immutable attempt. All cooperating writers must use the same exclusive lock.
export type ScopeLock = <T>(name: string, work: () => Promise<T>) => Promise<T>
export type Capture = Readonly<{ ref: string; incarnation: string; revision: number }>
type State = { incarnation: string; revision: number }
type Predicate = (value: unknown) => unknown
// The caller must validate the report and hash the actual media before capture
// expires. This primitive accounts for opaque, prevalidated identities only.
export type InventoryRow = {
  id: string
  identity: string
  media: Blob | null
  mediaDigest: string | null
  queuedAt: number
  attempts: number
  nextAttemptAt: number
  code: string | null
}
const inventoryFields = ['id', 'identity', 'media', 'mediaDigest', 'queuedAt', 'attempts', 'nextAttemptAt', 'code']
const isInventoryRow = (value: unknown): value is InventoryRow => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as InventoryRow
  if (Object.keys(row).length !== inventoryFields.length || !inventoryFields.every(key => Object.hasOwn(row, key))) return false
  return typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 128 &&
    typeof row.identity === 'string' && row.identity.length > 0 && row.identity.length <= 16384 &&
    (row.media === null ? row.mediaDigest === null : row.media instanceof Blob &&
      Number.isSafeInteger(row.media.size) && typeof row.mediaDigest === 'string' && /^[a-f0-9]{64}$/.test(row.mediaDigest)) &&
    Number.isSafeInteger(row.queuedAt) && row.queuedAt >= 0 &&
    Number.isSafeInteger(row.attempts) && row.attempts >= 0 && row.attempts <= 32 &&
    Number.isSafeInteger(row.nextAttemptAt) && row.nextAttemptAt >= 0 &&
    (row.code === null || (typeof row.code === 'string' && row.code.length <= 64))
}
const sameIdentity = (a: InventoryRow, b: InventoryRow) =>
  a.id === b.id && a.identity === b.identity && a.mediaDigest === b.mediaDigest &&
  (a.media === null ? b.media === null : b.media !== null && a.media.size === b.media.size && a.media.type === b.media.type)
const inventoryError = (code: string) => Object.assign(new Error('feedback inventory unavailable'), { code })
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
    return !signal?.aborted && authorized() === true && !signal?.aborted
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
    addInventory(capture: Capture, authorized: () => boolean, value: InventoryRow, signal?: AbortSignal) {
      // No mutable transaction callback escapes. Copy before waiting for the lock.
      const row = structuredClone(value)
      if (!isInventoryRow(row) || row.attempts !== 0 || row.nextAttemptAt !== 0 || row.code !== null) throw inventoryError('invalid-input')
      return lock(name, () => transaction<'added' | 'existing'>('readwrite', (tx, done, fail) => readState(tx, state => {
        if (!check(capture, authorized, state, signal)) return fail(stale())
        const rows = tx.objectStore('rows'), request = rows.getAll()
        request.onsuccess = () => {
          try {
            const inventory: unknown = request.result
            if (!Array.isArray(inventory) || !inventory.every(isInventoryRow)) throw inventoryError('inventory-unavailable')
            let bytes = 0
            for (const item of inventory as InventoryRow[]) {
              bytes += item.media?.size ?? 0
              if (!Number.isSafeInteger(bytes)) throw inventoryError('inventory-unavailable')
            }
            const existing = (inventory as InventoryRow[]).find(item => item.id === row.id)
            if (existing && !sameIdentity(existing, row)) throw inventoryError('conflict')
            if (!existing && (inventory.length >= 10 || bytes + (row.media?.size ?? 0) > 32 * 1024 * 1024)) throw inventoryError('storage-full')
            if (!allowed(authorized, signal)) throw stale()
            if (!existing) rows.add(row)
            done(existing ? 'existing' : 'added')
          } catch (error) { fail(error instanceof Error ? error : stale()) }
        }
      }, fail), signal))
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
