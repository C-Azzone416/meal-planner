import { expect, test, vi } from 'vitest'

// Simulate the pinned helper completing without its done callback. An undefined
// result must not be mistaken for successful validation or a committed mutation.
vi.mock('../../../vendor/framebriar/adapters/browser/storage.mjs', () => ({
  openDatabase: async () => ({ close() {} }),
  transact: async () => undefined,
}))
import { createRevisionStore } from './revision-store'

test('missing private transaction completion cannot start or report success', async () => {
  const store = createRevisionStore({ ref: 'a'.repeat(64), indexedDB: {} as IDBFactory, lock: async (_name, work) => work() })
  const capture = { ref: 'a'.repeat(64), incarnation: '00000000-0000-4000-8000-000000000001', revision: 0 }
  const start = vi.fn(async () => undefined)
  await expect(store.capture()).rejects.toMatchObject({ code: 'storage-uncertain' })
  await expect(store.put(capture, () => true, 'x', { id: 'x' }, () => true)).rejects.toMatchObject({ code: 'storage-uncertain' })
  await expect(store.initiate(capture, () => true, 'x', () => true, start)).rejects.toMatchObject({ code: 'storage-uncertain' })
  expect(start).not.toHaveBeenCalled()
})
