import { expect, test, vi } from 'vitest'
import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { createRevisionStore, type InventoryRow, type ScopeLock } from './revision-store'

const ref = 'c'.repeat(64), yes = () => true
const digest = 'a'.repeat(64)
const row = (id: string, media: Blob | null = null): InventoryRow => ({
  id, identity: `report:${id}`, media, mediaDigest: media ? digest : null,
  queuedAt: 10, attempts: 0, nextAttemptAt: 0, code: null,
})
function setup(timeoutMs = 3000) {
  const indexedDB = new IDBFactory(), tails = new Map<string, Promise<void>>(), held = new Set<string>()
  const lock: ScopeLock = async (name, work) => {
    const previous = tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => next)
    tails.set(name, tail)
    await previous
    if (held.has(name)) throw new Error('overlapping lock')
    held.add(name)
    try { return await work() } finally { held.delete(name); release(); if (tails.get(name) === tail) tails.delete(name) }
  }
  const options = { ref, indexedDB, lock, timeoutMs, newIncarnation: () => '00000000-0000-4000-8000-000000000001' }
  return { a: createRevisionStore(options), b: createRevisionStore(options), options, held }
}

test('concurrent inserts serialize at count capacity; retry is idempotent and preserves backoff', async () => {
  const { a, b, held, options } = setup(), c = await a.capture()
  for (let i = 0; i < 9; i++) await a.addInventory(c, yes, row(String(i)))
  const name = `meal-feedback-queue-v1-${ref}`
  const locked = vi.fn(() => { expect(held.has(name)).toBe(true); return true })
  const nativeAdd = IDBObjectStore.prototype.add
  const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
    expect(held.has(name)).toBe(true)
    return nativeAdd.call(this, value, key)
  })
  let results: PromiseSettledResult<'added' | 'existing'>[]
  try {
    results = await Promise.allSettled([a.addInventory(c, locked, row('a')), b.addInventory(c, locked, row('b'))])
    expect(add).toHaveBeenCalledTimes(1)
  } finally { add.mockRestore() }
  expect(locked).toHaveBeenCalledTimes(3) // both initial checks and the winner's final check
  const winnerIndex = results[0].status === 'fulfilled' ? 0 : 1
  const loserIndex = 1 - winnerIndex, winner = winnerIndex === 0 ? 'a' : 'b', loser = winnerIndex === 0 ? 'b' : 'a'
  expect(results[winnerIndex]).toEqual({ status: 'fulfilled', value: 'added' })
  expect(results[loserIndex]).toMatchObject({ status: 'rejected', reason: { code: 'storage-full' } })
  expect(await a.read(c, yes, winner)).toEqual(row(winner))
  expect(await a.read(c, yes, loser)).toBeUndefined()
  for (let i = 0; i < 9; i++) expect(await a.read(c, yes, String(i))).toEqual(row(String(i)))
  const rejected: ScopeLock = async () => { throw new Error('lock unavailable') }
  const noLock = createRevisionStore({ ...options, lock: rejected })
  await expect(noLock.addInventory(c, yes, row('rejected'))).rejects.toThrow('lock unavailable')
  expect(await a.read(c, yes, 'rejected')).toBeUndefined()
  const deferred: InventoryRow = { ...row(winner), attempts: 3, nextAttemptAt: 500, code: 'network' }
  await a.put(c, yes, winner, deferred, () => true)
  expect(await b.addInventory(c, yes, { ...row(winner), queuedAt: 999 })).toBe('existing')
  expect(await a.read(c, yes, winner)).toMatchObject({ queuedAt: 10, attempts: 3, nextAttemptAt: 500, code: 'network' })
  await expect(a.addInventory(c, yes, { ...row(winner), identity: 'different' })).rejects.toMatchObject({ code: 'conflict' })
  expect(await a.read(c, yes, winner)).toMatchObject({ identity: `report:${winner}`, attempts: 3 })
})

test('all retained media counts toward bytes; unknown inventory rejects unchanged', async () => {
  const { a } = setup(), c = await a.capture()
  const big = new Blob([new Uint8Array(16 * 1024 * 1024)], { type: 'image/png' })
  await a.addInventory(c, yes, row('a', big))
  await a.addInventory(c, yes, row('b', big))
  await expect(a.addInventory(c, yes, row('c', new Blob(['x'], { type: 'image/png' })))).rejects.toMatchObject({ code: 'storage-full' })
  expect(await a.read(c, yes, 'c')).toBeUndefined()
  expect(await a.addInventory(c, yes, row('c'))).toBe('added')
  const foreign = { id: 'foreign', blob: new Blob(['unknown']) }
  await a.put(c, yes, 'foreign', foreign, () => true)
  await expect(a.addInventory(c, yes, row('d'))).rejects.toMatchObject({ code: 'inventory-unavailable' })
  await expect(a.addInventory(c, yes, row('c'))).rejects.toMatchObject({ code: 'inventory-unavailable' })
  const retained = await a.read(c, yes, 'foreign') as typeof foreign
  expect(retained.id).toBe('foreign')
  expect(new Uint8Array(await retained.blob.arrayBuffer())).toEqual(new Uint8Array(await foreign.blob.arrayBuffer()))
  expect(await a.read(c, yes, 'c')).toEqual(row('c'))
  expect(await a.read(c, yes, 'd')).toBeUndefined()
})

test('same ID with changed media digest, type, size or identity conflicts', async () => {
  const { a } = setup(), c = await a.capture()
  const original = row('x', new Blob(['123'], { type: 'image/png' }))
  await a.addInventory(c, yes, original)
  for (const changed of [
    { ...original, identity: 'other' }, { ...original, mediaDigest: 'b'.repeat(64) },
    { ...original, media: new Blob(['12'], { type: 'image/png' }) },
    { ...original, media: new Blob(['123'], { type: 'image/jpeg' }) },
  ]) await expect(a.addInventory(c, yes, changed)).rejects.toMatchObject({ code: 'conflict' })
  expect(await a.addInventory(c, yes, original)).toBe('existing')
})

test('stale erase capture, invalid proposed rows and authorization or abort during inventory fail closed', async () => {
  const { a } = setup(), c = await a.capture()
  expect(() => a.addInventory(c, yes, { ...row('bad'), attempts: 1 })).toThrow()
  let checks = 0
  await expect(a.addInventory(c, () => ++checks === 1, row('retired'))).rejects.toThrow()
  const abort = new AbortController(); checks = 0
  const add = vi.spyOn(IDBObjectStore.prototype, 'add')
  try {
    await expect(a.addInventory(c, () => { if (++checks === 2) abort.abort(); return true }, row('cancelled'), abort.signal)).rejects.toThrow()
    expect(checks).toBe(2)
    expect(add).not.toHaveBeenCalled()
  } finally { add.mockRestore() }
  expect(await a.read(c, yes, 'retired')).toBeUndefined()
  expect(await a.read(c, yes, 'cancelled')).toBeUndefined()
  await a.erase(c, yes, () => false)
  await expect(a.addInventory(c, yes, row('stale'))).rejects.toThrow()
  const fresh = await a.capture()
  expect(await a.addInventory(fresh, yes, row('fresh'))).toBe('added')
  expect(await a.read(fresh, yes, 'stale')).toBeUndefined()
})

test('failed IDB add rolls back; a matching retry commits', async () => {
  const { a } = setup(), c = await a.capture()
  const original = IDBObjectStore.prototype.add
  let scheduled = false
  const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
    original.call(this, value, key)
    scheduled = true
    throw new Error('injected failure after add')
  })
  try { await expect(a.addInventory(c, yes, row('x'))).rejects.toThrow('injected failure after add') } finally { spy.mockRestore() }
  expect(scheduled).toBe(true)
  expect(await a.read(c, yes, 'x')).toBeUndefined()
  expect(await a.addInventory(c, yes, row('x'))).toBe('added')
})

test('missing transaction completion is uncertain even if IDB committed', async () => {
  const { a, options } = setup(), c = await a.capture()
  const fault = createRevisionStore({ ...options, timeoutMs: 1000 })
  const original = IDBDatabase.prototype.transaction
  let committed = false
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = Reflect.apply(original, this, args) as IDBTransaction
    tx.addEventListener('complete', () => { committed = true })
    Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set: () => {} })
    return tx
  })
  try { await expect(fault.addInventory(c, yes, row('x'))).rejects.toMatchObject({ code: 'storage-uncertain' }) } finally { spy.mockRestore() }
  expect(committed).toBe(true)
  expect(await a.read(c, yes, 'x')).toEqual(row('x'))
  expect(await a.addInventory(c, yes, row('x'))).toBe('existing')
})
