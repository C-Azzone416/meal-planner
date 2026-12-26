import { expect, test, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { createRevisionStore, type Capture, type ScopeLock } from './revision-store'

const ref = 'a'.repeat(64)
const otherRef = 'b'.repeat(64)
const yes = () => true
const no = () => false
const match = (id: string) => (value: unknown) =>
  !!value && typeof value === 'object' && (value as { id?: unknown }).id === id
const inc = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
function lockHarness() {
  const tails = new Map<string, Promise<void>>()
  const entries: string[] = []
  const held = new Set<string>()
  let calls = 0
  const lock: ScopeLock = async (name, work) => {
    calls++
    const previous = tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => current)
    tails.set(name, tail)
    await previous
    if (held.has(name)) throw new Error('overlapping lock')
    held.add(name); entries.push(name)
    try { return await work() } finally {
      held.delete(name); release()
      if (tails.get(name) === tail) tails.delete(name)
    }
  }
  return { lock, held, entries, calls: () => calls }
}
function setup() {
  const indexedDB = new IDBFactory(), harness = lockHarness()
  let sequence = 0
  const options = { ref, indexedDB, lock: harness.lock, newIncarnation: () => inc(++sequence) }
  return { indexedDB, harness, options, a: createRevisionStore(options), b: createRevisionStore(options) }
}
const put = (store: ReturnType<typeof createRevisionStore>, capture: Capture, id: string) =>
  store.put(capture, yes, id, { id }, value => value === undefined)

test('stale delayed erase cannot delete newer work; empty erase advances once', async () => {
  const { a, b } = setup()
  const old = await a.capture()
  await put(a, old, 'old')
  expect(await a.read(old, yes, 'old')).toEqual({ id: 'old' })
  expect(await b.erase(old, yes, yes)).toBe(1)
  const next = await b.capture()
  await put(b, next, 'new')
  const select = vi.fn(yes)
  await expect(a.erase(old, yes, select)).rejects.toThrow('revision')
  expect(select).not.toHaveBeenCalled()
  expect(await b.read(next, yes, 'new')).toEqual({ id: 'new' })
  expect(await b.capture()).toEqual(next)
  expect(await b.erase(next, yes, no)).toBe(0)
  expect((await b.capture()).revision).toBe(next.revision + 1)
})

test('missing, false, async and rejected validation never initiate; matching row does', async () => {
  const { a } = setup(), c = await a.capture()
  await put(a, c, 'row')
  const start = vi.fn(async () => 'started')
  await expect(a.initiate(c, yes, 'missing', yes, start)).rejects.toThrow()
  for (const validate of [() => undefined, no, () => Promise.resolve(true), () => Promise.reject(new Error('invalid'))]) {
    await expect(a.initiate(c, yes, 'row', validate, start)).rejects.toThrow()
  }
  await expect(a.initiate(c, yes, 'row', () => { throw new Error('invalid') }, start)).rejects.toThrow()
  expect(start).not.toHaveBeenCalled()
  await expect(a.initiate(c, yes, 'row', match('row'), start)).resolves.toBe('started')
  expect(start).toHaveBeenCalledOnce()
})

test('incomplete selection and unauthorized mutation cannot commit or bump', async () => {
  const { a } = setup(), c = await a.capture()
  await put(a, c, 'row')
  for (const select of [() => undefined, () => Promise.resolve(true), () => Promise.reject(new Error('invalid'))]) {
    await expect(a.erase(c, yes, select)).rejects.toThrow()
  }
  await expect(a.remove(c, yes, 'row', no)).rejects.toThrow()
  await expect(a.remove(c, yes, 'missing', yes)).rejects.toThrow()
  await expect(a.put(c, no, 'other', { id: 'other' }, yes)).rejects.toThrow()
  expect(await a.read(c, yes, 'row')).toEqual({ id: 'row' })
  expect(await a.capture()).toEqual(c)
})

test('a failure after a scheduled delete rolls back data and revision', async () => {
  const { a } = setup(), c = await a.capture()
  await put(a, c, 'a'); await put(a, c, 'b')
  const original = IDBObjectStore.prototype.delete
  let calls = 0
  const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
    if (++calls === 2) throw new Error('synthetic failure')
    return original.call(this, key)
  })
  try { await expect(a.erase(c, yes, yes)).rejects.toThrow('synthetic failure') } finally { spy.mockRestore() }
  expect(await a.capture()).toEqual(c)
  expect(await a.read(c, yes, 'a')).toEqual({ id: 'a' })
  expect(await a.read(c, yes, 'b')).toEqual({ id: 'b' })
})

test('reset changes incarnation and stale captures never revive', async () => {
  const { a, b, indexedDB } = setup(), old = await a.capture()
  await a.erase(old, yes, no)
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(`meal-feedback-queue-v1-${ref}`)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
  const fresh = await b.capture()
  expect(fresh.revision).toBe(0)
  expect(fresh.incarnation).not.toBe(old.incarnation)
  await expect(put(a, old, 'stale')).rejects.toThrow('revision')
  expect(await b.read(fresh, yes, 'stale')).toBeUndefined()
  await put(b, fresh, 'fresh')
  expect(await b.read(fresh, yes, 'fresh')).toEqual({ id: 'fresh' })
})

test('different scope, cancellation and retired authority fail closed', async () => {
  const { a, options } = setup(), c = await a.capture()
  const other = createRevisionStore({ ...options, ref: otherRef }), o = await other.capture()
  await expect(other.put(c, yes, 'wrong', { id: 'wrong' }, yes)).rejects.toThrow()
  expect(await other.read(o, yes, 'wrong')).toBeUndefined()
  const abort = new AbortController(); abort.abort()
  await expect(a.put(c, yes, 'cancelled', { id: 'cancelled' }, yes, abort.signal)).rejects.toThrow()
  let active = true
  await expect(a.put(c, () => active, 'retired', { id: 'retired' }, () => { active = false; return true })).rejects.toThrow()
  expect(await a.read(c, yes, 'retired')).toBeUndefined()
})

test('shared lock covers validation and synchronous start across instances', async () => {
  const { a, b, harness } = setup(), c = await a.capture()
  await put(a, c, 'row')
  const name = `meal-feedback-queue-v1-${ref}`
  let releaseResponse!: () => void
  const response = new Promise<void>(resolve => { releaseResponse = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let write!: Promise<void>, erase!: Promise<number>
  const request = a.initiate(c, yes, 'row', value => {
    expect(harness.held.has(name)).toBe(true)
    return match('row')(value)
  }, () => {
    expect(harness.held.has(name)).toBe(true)
    write = put(b, c, 'next')
    erase = b.erase(c, yes, value => match('row')(value))
    expect(harness.calls()).toBe(4) // initial put, initiate, write, erase
    entered()
    return response
  })
  await started
  await write
  expect(await erase).toBe(1)
  const after = await b.capture()
  expect(await b.read(after, yes, 'row')).toBeUndefined()
  expect(await b.read(after, yes, 'next')).toEqual({ id: 'next' })
  expect(harness.entries).toEqual([name, name, name, name])
  releaseResponse()
  await request
})

test('rejecting lock never invokes validation, mutation, erase or initiation', async () => {
  const indexedDB = new IDBFactory(), regular = lockHarness()
  const base = { ref, indexedDB, newIncarnation: () => inc(1) }
  const a = createRevisionStore({ ...base, lock: regular.lock }), c = await a.capture()
  await put(a, c, 'row')
  const rejected: ScopeLock = async () => { throw new Error('lock unavailable') }
  const b = createRevisionStore({ ...base, lock: rejected })
  const approve = vi.fn(yes), start = vi.fn(async () => undefined)
  await expect(b.put(c, yes, 'other', { id: 'other' }, approve)).rejects.toThrow('lock unavailable')
  await expect(b.remove(c, yes, 'row', approve)).rejects.toThrow('lock unavailable')
  await expect(b.erase(c, yes, approve)).rejects.toThrow('lock unavailable')
  await expect(b.initiate(c, yes, 'row', approve, start)).rejects.toThrow('lock unavailable')
  expect(approve).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled()
  expect(await a.read(c, yes, 'row')).toEqual({ id: 'row' })
  expect(await a.capture()).toEqual(c)
})

test('a lock that bypasses the shared provider fails the held-lock control', async () => {
  const { a, options, harness } = setup(), c = await a.capture()
  await put(a, c, 'row')
  const bypass: ScopeLock = async (_name, work) => work()
  const b = createRevisionStore({ ...options, lock: bypass })
  const start = vi.fn(async () => undefined)
  await expect(b.initiate(c, yes, 'row', value => {
    if (!harness.held.has(`meal-feedback-queue-v1-${ref}`)) throw new Error('lock bypassed')
    return match('row')(value)
  }, start)).rejects.toThrow('lock bypassed')
  expect(start).not.toHaveBeenCalled()
})

test('missing metadata in an existing database fails closed', async () => {
  const { a, indexedDB } = setup(), c = await a.capture()
  await put(a, c, 'row')
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(`meal-feedback-queue-v1-${ref}`, 1)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('meta', 'readwrite')
      tx.objectStore('meta').delete('state')
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
  await expect(a.capture()).rejects.toThrow('revision')
  await expect(a.erase(c, yes, yes)).rejects.toThrow('revision')
})
