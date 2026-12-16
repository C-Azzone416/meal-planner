// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AppRoutes } from './App'
import { AuthProvider } from './auth/AuthProvider'
import type { AuthService } from './auth/service'
import { createSeedState } from './planner/seed'
import type { RecipeEnvelope } from './recipes/api'

// Synthetic ids only.
const id = '11111111-1111-4111-8111-111111111111'
function record(over: Partial<RecipeEnvelope> = {}): RecipeEnvelope {
  const { id: unused, ...content } = createSeedState().recipes[0]
  void unused
  return { id, revision: 1, status: 'approved', origin: 'manual', createdAt: '2026-11-08T00:00:00Z', updatedAt: '2026-11-08T00:00:00Z', content: { ...content, title: 'Database dinner' }, ...over }
}
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }) }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

let database: RecipeEnvelope[] = []
let probe: () => Response = () => json({ error: { code: 'not_found' } }, 404) // default-off gate
let putSharing: (body: { shared: boolean; expectedRevision: number }) => Response | Promise<Response>
const fetcher = vi.fn<typeof fetch>()
beforeEach(() => {
  database = [record()]
  probe = () => json({ error: { code: 'not_found' } }, 404)
  putSharing = (body) => {
    database = database.map((r) => ({ ...r, revision: r.revision + 1, familyShared: body.shared || undefined }))
    return json(database[0])
  }
  fetcher.mockReset().mockImplementation(async (url, init) => {
    const u = String(url)
    if (u.startsWith('/api/recipe-sharing')) return init?.method === 'PUT' ? putSharing(JSON.parse(init.body as string)) : probe()
    if (!init?.method) return json({ recipes: database, nextCursor: null })
    const body = JSON.parse(init.body as string) as { content: RecipeEnvelope['content']; expectedRevision: number }
    database = database.map((r) => ({ ...r, content: body.content, revision: r.revision + 1 }))
    return json(database[0])
  })
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

function mount(path: string) {
  const user = { id: 'account-a', email: 'test@example.test', emailVerified: true }
  const service: AuthService = {
    getSession: vi.fn().mockResolvedValue(user), getAccessToken: vi.fn().mockResolvedValue('opaque-test-token'),
    signInWithPassword: vi.fn().mockResolvedValue(user), sendPasswordResetCode: vi.fn(), setPassword: vi.fn(), signOut: vi.fn(),
  }
  const router = createMemoryRouter([{ path: '*', element: <AuthProvider serviceFactory={async () => service}><AppRoutes /></AuthProvider> }], { initialEntries: [path] })
  return render(<RouterProvider router={router} />)
}
const sharingPuts = () => fetcher.mock.calls.filter(([url, init]) => String(url).startsWith('/api/recipe-sharing') && init?.method === 'PUT')
const eligible = () => json({ eligible: true })

test('default-off gate hides the sharing UI and never calls the write API', async () => {
  mount(`/recipes/${id}`)
  expect(await screen.findByText('Saved to account database')).toBeTruthy()
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/recipe-sharing'))).toBe(true))
  expect(screen.queryByText('Family sharing')).toBeNull()
  expect(screen.queryByRole('button', { name: /share/i })).toBeNull()
  expect(sharingPuts()).toHaveLength(0)
})

test('an account that is not an allowed publisher sees nothing', async () => {
  probe = () => json({ eligible: false })
  mount(`/recipes/${id}`)
  expect(await screen.findByText('Saved to account database')).toBeTruthy()
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/recipe-sharing'))).toBe(true))
  expect(screen.queryByText('Family sharing')).toBeNull()
})

test('a misconfigured server (503) or network failure hides the UI', async () => {
  probe = () => json({ error: { code: 'unavailable' } }, 503)
  mount(`/recipes/${id}`)
  expect(await screen.findByText('Saved to account database')).toBeTruthy()
  expect(screen.queryByText('Family sharing')).toBeNull()
})

test('owner shares a saved recipe: private by default, saving state, saved state, persists after reload, then stops', async () => {
  probe = eligible
  const pending = deferred<Response>()
  const first = putSharing
  putSharing = (body) => { void first; return pending.promise.then(() => { database = [record({ revision: body.expectedRevision + 1, familyShared: true })]; return json(database[0]) }) }
  const view = mount(`/recipes/${id}`)
  expect(await screen.findByText(/Private to you/)).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: 'Share with Family' }))
  expect((await screen.findByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByText(/Saved\. Shared/)).toBeNull()
  await act(async () => pending.resolve(json({})))
  expect(await screen.findByText('Saved. Shared with your Family.')).toBeTruthy()
  expect(sharingPuts()).toHaveLength(1)
  // The request carries only the flag and the revision; the group is server-side.
  expect(JSON.parse(sharingPuts()[0][1]?.body as string)).toEqual({ shared: true, expectedRevision: 1 })
  // Reload: a fresh mount reads the persisted flag from the server.
  view.unmount(); cleanup()
  mount(`/recipes/${id}`)
  expect(await screen.findByText(/Shared with your Family\. Only you/)).toBeTruthy()
  putSharing = (body) => { database = [record({ revision: body.expectedRevision + 1 })]; return json(database[0]) }
  fireEvent.click(await screen.findByRole('button', { name: 'Stop sharing' }))
  expect(await screen.findByText('Saved. No longer shared; private to you.')).toBeTruthy()
  expect(JSON.parse(sharingPuts()[1][1]?.body as string)).toEqual({ shared: false, expectedRevision: 2 })
})

test('a stale edit or server error shows an error and keeps the recipe private', async () => {
  probe = eligible
  putSharing = () => json({ error: { code: 'conflict' } }, 409)
  mount(`/recipes/${id}`)
  fireEvent.click(await screen.findByRole('button', { name: 'Share with Family' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toMatch(/changed elsewhere/)
  expect(alert.textContent).toMatch(/still private to you/)
  expect(screen.getByRole('button', { name: 'Share with Family' })).toBeTruthy()
  expect(screen.queryByText(/Saved\. Shared/)).toBeNull()
  putSharing = () => json({}, 500)
  fireEvent.click(screen.getByRole('button', { name: 'Share with Family' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/could not be confirmed/))
  expect(screen.getByRole('alert').textContent).not.toMatch(/Not changed/)
  expect(screen.getByRole('button', { name: 'Share with Family' })).toBeTruthy()
})

test('a removed publisher can still see and use Stop sharing on a shared recipe', async () => {
  probe = () => json({ eligible: false })
  database = [record({ familyShared: true })]
  mount(`/recipes/${id}`)
  fireEvent.click(await screen.findByRole('button', { name: 'Stop sharing' }))
  expect(await screen.findByText('Saved. No longer shared; private to you.')).toBeTruthy()
  expect(JSON.parse(sharingPuts()[0][1]?.body as string)).toEqual({ shared: false, expectedRevision: 1 })
  // No dead-end Share button for an account that may no longer publish.
  expect(screen.queryByRole('button', { name: 'Share with Family' })).toBeNull()
})

test('a browser-only recipe cannot be shared and says to save it first', async () => {
  probe = eligible
  const local = createSeedState().recipes[0]
  database = []
  mount(`/recipes/${local.id}`)
  expect(await screen.findByText(/Not saved to your account yet/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /share/i })).toBeNull()
  expect(sharingPuts()).toHaveLength(0)
})

test('viewing or saving an ordinary edit never calls the sharing API write', async () => {
  probe = eligible
  mount(`/recipes/${id}/edit`)
  const save = await screen.findByRole('button', { name: 'Save changes' })
  fireEvent.click(save)
  await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) => String(url).startsWith('/api/recipes') && init?.method === 'PUT')).toBe(true))
  expect(sharingPuts()).toHaveLength(0)
  expect(database[0].familyShared).toBeUndefined()
})

test('the editor shows that a shared recipe is shared, and saving an edit keeps it shared', async () => {
  probe = eligible
  database = [record({ familyShared: true })]
  mount(`/recipes/${id}/edit`)
  expect(await screen.findByText(/Shared with your Family\. Saving your edits keeps it shared/)).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) => String(url).startsWith('/api/recipes') && init?.method === 'PUT')).toBe(true))
  expect(sharingPuts()).toHaveLength(0)
})

test('the editor shows no sharing note for a private recipe', async () => {
  probe = eligible
  mount(`/recipes/${id}/edit`)
  await screen.findByRole('button', { name: 'Save changes' })
  expect(screen.queryByText(/Shared with your Family/)).toBeNull()
})
