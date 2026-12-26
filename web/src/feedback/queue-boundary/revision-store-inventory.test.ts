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
  const indexedDB = new IDBFactory(), tails = new Map<string, Promise<void>>()
  const lock: ScopeLock = async (name, work) => {
    const previous = tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => next)
    tails.set(name, tail)
    await previous
    try { return await work() } finally { release(); if (tails.get(name) === tail) tails.delete(name) }
  }
  const options = { ref, indexedDB, lock, timeoutMs, newIncarnation: () => '00000000-0000-4000-8000-000000000001' }
  return { a: createRevisionStore(options), b: createRevisionStore(options) }
}

test('concurrent inserts serialize at count capacity; retry is idempotent and preserves backoff', async () => {
  const { a, b } = setup(), c = await a.capture()
  for (let i = 0; i < 9; i++) await a.addInventory(c, yes, row(String(i)))
  const results = await Promise.allSettled([a.addInventory(c, yes, row('a')), b.addInventory(c, yes, row('b'))])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  const winner = results[0].status === 'fulfilled' ? 'a' : 'b'
  await a.put(c, yes, winner, { ...row(winner), attempts: 3, nextAttemptAt: 500, code: 'network' }, () => true)
  expect(await b.addInventory(c, yes, row(winner))).toBe('existing')
  expect(await a.read(c, yes, winner)).toMatchObject({ attempts: 3, nextAttemptAt: 500, code: 'network' })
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
  await a.put(c, yes, 'foreign', { id: 'foreign', blob: new Blob(['unknown']) }, () => true)
  await expect(a.addInventory(c, yes, row('d'))).rejects.toMatchObject({ code: 'inventory-unavailable' })
  expect(await a.read(c, yes, 'foreign')).toEqual({ id: 'foreign', blob: new Blob(['unknown']) })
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
  await expect(a.addInventory(c, () => { if (++checks === 2) abort.abort(); return true }, row('cancelled'), abort.signal)).rejects.toThrow()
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
  const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
    original.call(this, value, key)
    throw new Error('injected failure after add')
  })
  try { await expect(a.addInventory(c, yes, row('x'))).rejects.toThrow() } finally { spy.mockRestore() }
  expect(await a.read(c, yes, 'x')).toBeUndefined()
  expect(await a.addInventory(c, yes, row('x'))).toBe('added')
})

test('missing transaction completion is uncertain even if IDB committed', async () => {
  const { a } = setup(10), c = await a.capture()
  const original = IDBDatabase.prototype.transaction
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = Reflect.apply(original, this, args) as IDBTransaction
    Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set: () => {} })
    return tx
  })
  try { await expect(a.addInventory(c, yes, row('x'))).rejects.toMatchObject({ code: 'storage-uncertain' }) } finally { spy.mockRestore() }
  expect(await a.read(c, yes, 'x')).toEqual(row('x'))
  expect(await a.addInventory(c, yes, row('x'))).toBe('existing')
})
