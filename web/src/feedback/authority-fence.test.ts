import { expect, test } from 'vitest'
import { createAuthorityFence } from './authority-fence'

const a = { scope: 'synthetic-a', enrollmentRef: 'ref-a', connected: true }
const b = { scope: 'synthetic-b', enrollmentRef: 'ref-b', connected: true }

test('unknown and inactive do not authorize writes or delivery', () => {
  const fence = createAuthorityFence()
  expect(fence.capture()).toBeNull()
  expect(fence.beginRefresh()({ ...a, connected: false })).toBe(true)
  const inactive = fence.capture()!
  expect(inactive.owns()).toBe(true)
  expect(inactive.canWriteOrSend()).toBe(false)
  fence.retire()
  expect(inactive.owns()).toBe(false)
})

test('A to B to A and same-scope refresh invalidate captured work', () => {
  const fence = createAuthorityFence()
  fence.beginRefresh()(a)
  const first = fence.capture()!
  fence.beginRefresh()(b)
  expect(first.canWriteOrSend()).toBe(false)
  const second = fence.capture()!
  fence.beginRefresh()(a)
  expect(second.owns()).toBe(false)
  expect(first.owns()).toBe(false)
  const third = fence.capture()!
  fence.beginRefresh()(a)
  expect(third.canWriteOrSend()).toBe(false)
  expect(fence.capture()!.canWriteOrSend()).toBe(true)
})

test('late refresh, repeated completion and retired session cannot grant authority', () => {
  const fence = createAuthorityFence()
  const stale = fence.beginRefresh()
  const fresh = fence.beginRefresh()
  expect(fresh(b)).toBe(true)
  expect(stale(a)).toBe(false)
  expect(fresh(a)).toBe(false)
  expect(fence.capture()!.scope).toBe(b.scope)
  const pending = fence.beginRefresh()
  expect(fence.capture()).toBeNull()
  fence.retire()
  expect(pending(a)).toBe(false)
  expect(fence.capture()).toBeNull()
})

test('copies identity and refuses unknown or empty binding', () => {
  const fence = createAuthorityFence()
  const mutable = { ...a }
  fence.beginRefresh()(mutable)
  mutable.connected = false
  expect(fence.capture()!.canWriteOrSend()).toBe(true)
  const old = fence.capture()!
  expect(fence.beginRefresh()({ ...a, enrollmentRef: '' })).toBe(false)
  expect(old.owns()).toBe(false)
  expect(fence.capture()).toBeNull()
  expect(fence.beginRefresh()(null)).toBe(false)
  expect(fence.capture()).toBeNull()
})

test('independent instances cannot retire or grant one another', () => {
  const first = createAuthorityFence()
  const second = createAuthorityFence()
  first.beginRefresh()(a)
  const captured = first.capture()!
  second.beginRefresh()(a)
  second.retire()
  expect(captured.canWriteOrSend()).toBe(true)
  first.retire()
  expect(captured.canWriteOrSend()).toBe(false)
  expect(second.capture()).toBeNull()
})

test('a getter that retires its ticket cannot restore old authority', () => {
  const fence = createAuthorityFence()
  const finish = fence.beginRefresh()
  const identity = { ...a, get scope() { fence.retire(); return a.scope } }
  expect(finish(identity)).toBe(false)
  expect(fence.capture()).toBeNull()
})

test('failed tickets and late null cannot displace a fresh grant', () => {
  const fence = createAuthorityFence()
  const failed = fence.beginRefresh()
  expect(failed(null)).toBe(false)
  expect(failed(a)).toBe(false)
  const late = fence.beginRefresh()
  fence.beginRefresh()(b)
  const current = fence.capture()!
  expect(late(null)).toBe(false)
  expect(current.canWriteOrSend()).toBe(true)
  expect(Object.isFrozen(current)).toBe(true)
})
