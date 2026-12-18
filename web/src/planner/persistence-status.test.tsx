// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { accountStorageKey, LEGACY_NOTICE, serialize, STORAGE_KEY, type StorageLike } from './persist'
import { createSeedState } from './seed'
import { PlannerProvider, usePlanner } from './store'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })
function storageFake() {
  const data = new Map<string, string>()
  let failRead = false, failWrite = false
  const storage: StorageLike = {
    getItem: key => { if (failRead) throw new Error('disabled'); return data.get(key) ?? null },
    setItem: (key, value) => { if (failWrite) throw new Error('quota'); data.set(key, value) },
    removeItem: key => { data.delete(key) },
  }
  return { data, storage, failRead: (value: boolean) => { failRead = value }, failWrite: (value: boolean) => { failWrite = value } }
}
function mount(storage: StorageLike | null, accountId = 'account-a') {
  return renderHook(usePlanner, { wrapper: ({ children }: { children: ReactNode }) => <PlannerProvider accountId={accountId} storage={storage}>{children}</PlannerProvider> })
}

test('disabled storage and quota failure are visibly unsaved; retry persists latest changes and reload restores', () => {
  const disabled = mount(null)
  expect(disabled.result.current.persistenceStatus).toBe('unsaved')
  expect(disabled.result.current.persistenceNotice).toContain('not saved')
  disabled.unmount()
  const fake = storageFake()
  const first = mount(fake.storage)
  expect(first.result.current.persistenceStatus).toBe('saved')
  fake.failWrite(true)
  act(() => first.result.current.setSkipped(5))
  expect(first.result.current.persistenceStatus).toBe('unsaved')
  expect(first.result.current.plan.nights[5].status).toBe('skipped')
  fake.failWrite(false)
  act(() => first.result.current.retryPersistence())
  expect(first.result.current.persistenceStatus).toBe('saved')
  first.unmount()
  expect(mount(fake.storage).result.current.plan.nights[5].status).toBe('skipped')
})

test('failed initial read never overwrites hidden existing data, even after retry', () => {
  const fake = storageFake()
  const original = createSeedState(); original.plan.nights[5].status = 'skipped'
  const raw = serialize(original)
  fake.data.set(accountStorageKey('account-a'), raw)
  fake.failRead(true)
  const first = mount(fake.storage)
  act(() => first.result.current.setSkipped(6))
  expect(first.result.current.persistenceStatus).toBe('unsaved')
  expect(fake.data.get(accountStorageKey('account-a'))).toBe(raw)
  fake.failRead(false)
  act(() => first.result.current.retryPersistence())
  expect(first.result.current.persistenceStatus).toBe('unsaved')
  expect(fake.data.get(accountStorageKey('account-a'))).toBe(raw)
  first.unmount()
  expect(mount(fake.storage).result.current.plan.nights[5].status).toBe('skipped')
})

test('account switching remounts data, isolates queued writes and preserves legacy data without guessing ownership', () => {
  const fake = storageFake()
  const legacy = createSeedState(); legacy.recipes[0].title = 'Legacy private title'
  const raw = serialize(legacy); fake.data.set(STORAGE_KEY, raw)
  let accountId = 'account-a'
  const view = renderHook(usePlanner, { wrapper: ({ children }: { children: ReactNode }) => <PlannerProvider storage={fake.storage} accountId={accountId}>{children}</PlannerProvider> })
  expect(view.result.current.legacyNotice).toBe(LEGACY_NOTICE)
  expect(view.result.current.recipes[0].title).not.toBe('Legacy private title')
  const oldActions = view.result.current
  act(() => { oldActions.setSkipped(5); accountId = 'account-b'; view.rerender() })
  expect(view.result.current.plan.nights[5].status).toBe('open')
  act(() => oldActions.setSkipped(6))
  expect(view.result.current.plan.nights[6].status).toBe('open')
  expect(JSON.parse(fake.data.get(accountStorageKey('account-b'))!).state.plan.nights[6].status).toBe('open')
  act(() => view.result.current.setSkipped(0))
  accountId = 'account-a'; view.rerender()
  expect(view.result.current.plan.nights[0].status).toBe('open')
  expect(fake.data.get(STORAGE_KEY)).toBe(raw)
})


test('retry after a failed empty-store read enables later saves too', () => {
  const fake = storageFake(); fake.failRead(true)
  const view = mount(fake.storage)
  expect(view.result.current.persistenceStatus).toBe('unsaved')
  fake.failRead(false)
  act(() => view.result.current.retryPersistence())
  expect(view.result.current.persistenceStatus).toBe('saved')
  act(() => view.result.current.setSkipped(5))
  expect(view.result.current.persistenceStatus).toBe('saved')
  expect(JSON.parse(fake.data.get(accountStorageKey('account-a'))!).state.plan.nights[5].status).toBe('skipped')
})

test('opening a second tab leaves valid stored bytes alone until a real edit', () => {
  const fake = storageFake()
  const first = mount(fake.storage)
  act(() => first.result.current.setSkipped(5))
  const key = accountStorageKey('account-a')
  const raw = fake.data.get(key)
  const second = mount(fake.storage)
  expect(second.result.current.persistenceStatus).toBe('saved')
  expect(fake.data.get(key)).toBe(raw)
  act(() => first.result.current.toggleShoppingChecked('broccoli|head'))
  expect(first.result.current.persistenceStatus).toBe('saved')
  act(() => second.result.current.togglePantryLow('soy sauce'))
  expect(second.result.current.persistenceStatus).toBe('conflict')
  const fresh = mount(fake.storage)
  expect(fresh.result.current.progress.shoppingChecked['broccoli|head']).toBeDefined()
  expect(fresh.result.current.plan.nights[5].status).toBe('skipped')
})

test.each(['shopping', 'pantry'])('%s writes first: a stale tab conflicts before overwrite, even on retry', (first) => {
  const fake = storageFake()
  const queue: (() => void)[] = []
  const request = vi.fn(async (_name: string, save: () => void) => { queue.push(save) })
  vi.stubGlobal('navigator', { locks: { request } })
  const flush = () => act(() => { for (const save of queue.splice(0)) save() })
  const a = mount(fake.storage)
  const b = mount(fake.storage)
  flush()
  const key = accountStorageKey('account-a')
  const original = fake.data.get(key)
  const broccoli = 'broccoli|head'
  const shopping = () => a.result.current.toggleShoppingChecked(broccoli)
  const pantry = () => b.result.current.togglePantryLow('soy sauce')
  const stale = first === 'shopping' ? b : a
  const winner = first === 'shopping' ? a : b
  // Both edits queue before either can run. The comparison must run *inside* the lock.
  act(first === 'shopping' ? shopping : pantry)
  act(first === 'shopping' ? pantry : shopping)
  expect(request.mock.calls.every(([name]) => name === key)).toBe(true)
  expect(queue).toHaveLength(2)
  expect(fake.data.get(key)).toBe(original)
  expect(winner.result.current.persistenceStatus).toBe('saving')
  flush()
  expect(winner.result.current.persistenceStatus).toBe('saved')
  expect(stale.result.current.persistenceStatus).toBe('conflict')
  expect(stale.result.current.persistenceNotice).toMatch(/Another tab.*not saved/)
  const saved = fake.data.get(key)
  expect(saved).not.toBe(original)
  act(() => stale.result.current.retryPersistence())
  flush()
  expect(stale.result.current.persistenceStatus).toBe('conflict')
  expect(fake.data.get(key)).toBe(saved)
  stale.unmount()
  winner.unmount()
  const latest = mount(fake.storage)
  flush()
  expect(!!latest.result.current.progress.shoppingChecked[broccoli]).toBe(first === 'shopping')
  expect(latest.result.current.state.pantryLow.includes('soy sauce')).toBe(first === 'pantry')
  act(() => {
    if (first === 'shopping') latest.result.current.togglePantryLow('soy sauce')
    else latest.result.current.toggleShoppingChecked(broccoli)
  })
  flush()
  latest.unmount()
  const reloaded = mount(fake.storage)
  flush()
  expect(reloaded.result.current.progress.shoppingChecked[broccoli]).toBeDefined()
  expect(reloaded.result.current.state.pantryLow).toContain('soy sauce')
})

test('an ordinary tab keeps a check when adding a pantry item and reloading', () => {
  const fake = storageFake()
  const first = mount(fake.storage)
  act(() => first.result.current.toggleShoppingChecked('broccoli|head'))
  act(() => first.result.current.togglePantryLow('soy sauce'))
  first.unmount()
  const fresh = mount(fake.storage)
  expect(fresh.result.current.progress.shoppingChecked['broccoli|head']).toBeDefined()
  expect(fresh.result.current.state.pantryLow).toContain('soy sauce')
})

test('quota recovery cannot overwrite a newer save from another tab', () => {
  const fake = storageFake()
  const a = mount(fake.storage)
  const b = mount(fake.storage)
  fake.failWrite(true)
  act(() => a.result.current.toggleShoppingChecked('broccoli|head'))
  fake.failWrite(false)
  act(() => b.result.current.togglePrepDone('gochujang-chicken:marinade'))
  act(() => a.result.current.retryPersistence())
  expect(a.result.current.persistenceStatus).toBe('conflict')
  expect(mount(fake.storage).result.current.progress.prepDone['gochujang-chicken:marinade']).toBeDefined()
})

test('a plan change outside Week expires even if the Undo toast never mounted', () => {
  vi.useFakeTimers()
  const { result } = mount(storageFake().storage)
  const recipe = result.current.recipes.find((candidate) => !result.current.plan.nights.some((night) => night.recipeId === candidate.id))!
  act(() => result.current.assignRecipe(2, recipe.id))
  act(() => vi.advanceTimersByTime(9000))
  act(() => result.current.toggleShoppingChecked('broccoli|head'))
  expect(result.current.undoInfo).toBeTruthy()
  act(() => vi.advanceTimersByTime(1001))
  expect(result.current.undoInfo).toBeNull()
  act(() => result.current.undo())
  expect(result.current.progress.shoppingChecked['broccoli|head']).toBeDefined()
  expect(result.current.plan.nights[2].recipeId).toBe(recipe.id)
})

test('an unavailable browser lock leaves the existing snapshot untouched', () => {
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('navigator', {})
  const key = accountStorageKey('account-a')
  const original = serialize(createSeedState())
  localStorage.setItem(key, original)
  try {
    const tab = mount(localStorage)
    act(() => tab.result.current.setSkipped(5))
    expect(tab.result.current.persistenceStatus).toBe('unsaved')
    expect(tab.result.current.persistenceNotice).toContain('Web Locks')
    expect(localStorage.getItem(key)).toBe(original)
  } finally {
    localStorage.removeItem(key)
  }
})

test('a queued save after unmount cannot overwrite the next session', () => {
  const fake = storageFake()
  const queue: (() => void)[] = []
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, save: () => void) => { queue.push(save) } } })
  const tab = mount(fake.storage)
  act(() => tab.result.current.setSkipped(5))
  tab.unmount()
  act(() => { for (const save of queue) save() })
  expect(fake.data.size).toBe(0)
})

test('warns before leaving with a queued checklist edit until the write actually succeeds', () => {
  const fake = storageFake()
  const queue: (() => void)[] = []
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, save: () => void) => { queue.push(save) } } })
  const tab = mount(fake.storage)
  const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  expect(warns()).toBe(false)
  act(() => tab.result.current.togglePrepDone('gochujang-chicken:marinade'))
  expect(warns()).toBe(true)
  fake.failWrite(true)
  act(() => { for (const save of queue.splice(0)) save() })
  expect(warns()).toBe(true)
  fake.failWrite(false)
  act(() => tab.result.current.retryPersistence())
  act(() => { for (const save of queue.splice(0)) save() })
  expect(warns()).toBe(false)
  expect(tab.result.current.persistenceStatus).toBe('saved')
  tab.unmount()
})
