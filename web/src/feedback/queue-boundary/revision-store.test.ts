import { expect, test } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { createRevisionStore, type ScopeLock } from './revision-store'

function locks(): ScopeLock {
  const tails = new Map<string, Promise<void>>()
  return async (name, work) => {
    const previous = tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => held)
    tails.set(name, tail)
    await previous
    try { return await work() } finally {
      release()
      if (tails.get(name) === tail) tails.delete(name)
    }
  }
}
const ref = 'a'.repeat(64)
const yes = () => true
const write = (id: string) => (rows: IDBObjectStore, done: (v: void) => void) => {
  rows.put({ id })
  done()
}
const eraseAll = (rows: IDBObjectStore, done: (v: void) => void) => {
  rows.clear()
  done()
}
const read = (id: string) => (rows: IDBObjectStore, done: (v: unknown) => void) => {
  const request = rows.get(id)
  request.onsuccess = () => done(request.result)
}

test('erase advances shared revision and stale add cannot resurrect', async () => {
  const indexedDB = new IDBFactory(), lock = locks()
  const first = createRevisionStore({ ref, indexedDB, lock })
  const second = createRevisionStore({ ref, indexedDB, lock })
  const before = await first.capture()
  await first.guarded(before, yes, 'readwrite', write('a'))
  await second.erase(yes, eraseAll)
  await expect(first.guarded(before, yes, 'readwrite', write('a'))).rejects.toThrow()
  const after = await first.capture()
  expect(after).toBe(before + 1)
  expect(await first.guarded(after, yes, 'readonly', read('a'))).toBeUndefined()
})

test('failed and unauthorized erase leave the revision unchanged', async () => {
  const store = createRevisionStore({ ref, indexedDB: new IDBFactory(), lock: locks() })
  const revision = await store.capture()
  await expect(store.erase(() => false, eraseAll)).rejects.toThrow()
  await expect(store.erase(yes, (_rows, _done, fail) => fail(new Error('synthetic failure')))).rejects.toThrow()
  expect(await store.capture()).toBe(revision)
})

test('erase precedes a delayed attempt and blocks initiation', async () => {
  const indexedDB = new IDBFactory(), lock = locks()
  const store = createRevisionStore({ ref, indexedDB, lock })
  const revision = await store.capture()
  await store.guarded(revision, yes, 'readwrite', write('a'))
  await store.erase(yes, eraseAll)
  let started = false
  await expect(store.initiate(revision, yes, (_rows, done) => done(), async () => { started = true })).rejects.toThrow()
  expect(started).toBe(false)
})

test('already initiated request is not held until its response', async () => {
  const store = createRevisionStore({ ref, indexedDB: new IDBFactory(), lock: locks() })
  const revision = await store.capture()
  let finish!: () => void
  const response = new Promise<void>(resolve => { finish = resolve })
  let launched!: () => void
  const initiated = new Promise<void>(resolve => { launched = resolve })
  const request = store.initiate(revision, yes, (_rows, done) => done(), () => { launched(); return response })
  await initiated
  await store.erase(yes, eraseAll)
  finish()
  await request
  expect(await store.capture()).toBe(revision + 1)
})

test('other scope and a missing lock cannot grant access', async () => {
  const indexedDB = new IDBFactory(), lock = locks()
  const a = createRevisionStore({ ref, indexedDB, lock })
  const b = createRevisionStore({ ref: 'b'.repeat(64), indexedDB, lock })
  const ar = await a.capture(), br = await b.capture()
  await a.guarded(ar, yes, 'readwrite', write('a'))
  await b.erase(yes, eraseAll)
  expect(await a.guarded(ar, yes, 'readonly', read('a'))).toEqual({ id: 'a' })
  expect(await b.capture()).toBe(br + 1)
  const unavailable = createRevisionStore({ ref, indexedDB, lock: async () => { throw new Error('no lock') } })
  await expect(unavailable.erase(yes, eraseAll)).rejects.toThrow()
})

test('pre-aborted transaction and failed mutation leave data intact', async () => {
  const store = createRevisionStore({ ref, indexedDB: new IDBFactory(), lock: locks() })
  const revision = await store.capture()
  await store.guarded(revision, yes, 'readwrite', write('original'))
  const abort = new AbortController()
  abort.abort()
  await expect(store.guarded(revision, yes, 'readwrite', write('cancelled'), abort.signal)).rejects.toThrow()
  await expect(store.guarded(revision, yes, 'readwrite', (rows, _done, fail) => {
    rows.put({ id: 'rolled-back' })
    fail(new Error('synthetic transaction failure'))
  })).rejects.toThrow()
  expect(await store.guarded(revision, yes, 'readonly', read('original'))).toEqual({ id: 'original' })
  expect(await store.guarded(revision, yes, 'readonly', read('cancelled'))).toBeUndefined()
  expect(await store.guarded(revision, yes, 'readonly', read('rolled-back'))).toBeUndefined()
})

test('final validation failure prevents starting a request', async () => {
  const store = createRevisionStore({ ref, indexedDB: new IDBFactory(), lock: locks() })
  const revision = await store.capture()
  let started = false
  await expect(store.initiate(revision, yes, (_rows, _done, fail) => fail(new Error('replaced')), async () => { started = true })).rejects.toThrow()
  expect(started).toBe(false)
})

test('cooperating mutation cannot pass final validation before initiation', async () => {
  const store = createRevisionStore({ ref, indexedDB: new IDBFactory(), lock: locks() })
  const revision = await store.capture()
  await store.guarded(revision, yes, 'readwrite', write('original'))
  const order: string[] = []
  const attempt = store.initiate(revision, yes, (rows, done) => {
    const request = rows.get('original')
    request.onsuccess = () => { order.push('validated'); done() }
  }, async () => { order.push('started') })
  const mutation = store.guarded(revision, yes, 'readwrite', (rows, done) => {
    order.push('mutated')
    rows.delete('original')
    done()
  })
  await Promise.all([attempt, mutation])
  expect(order).toEqual(['validated', 'started', 'mutated'])
})
