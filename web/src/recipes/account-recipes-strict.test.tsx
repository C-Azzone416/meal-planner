// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useEffect } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AuthProvider, useAuth } from '../auth/AuthProvider'
import type { AuthService, AuthUser } from '../auth/service'
import type { RecipeEnvelope } from './api'
import { AccountRecipes, RecipeLoadNotice, useRemoteRecipes } from './RemoteRecipes'

// Development StrictMode replays effects: it disconnects the parent's effects first and reconnects the CHILD
// passive effects first. A parent flag that is set in a passive effect is therefore still false when the child
// provider starts its first list request, and the request guard refuses it. Production React has no such replay.
// Synthetic only: a fake auth service and a fake fetch with held (deferred) responses. The real AuthProvider, the
// real AccountRecipes and the real request guards (api.ts is untouched) are used; nothing is mocked out.

const USER_A: AuthUser = { id: 'account-a', email: 'a@example.test', emailVerified: true }
const USER_B: AuthUser = { id: 'account-b', email: 'b@example.test', emailVerified: true }
const record = (id: string): RecipeEnvelope => ({
  id, revision: 1, status: 'approved', origin: 'manual', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  content: { title: `Synthetic ${id}` } as unknown as RecipeEnvelope['content'],
})
const LISTS: Record<string, RecipeEnvelope[]> = {
  'token-account-a': [record('a-1'), record('a-2')],
  'token-account-b': [record('b-1')],
}
const NEW_CONTENT = { title: 'Synthetic new' } as never

interface Held { token: string; method: string; resolve: (response: Response) => void }
interface FetchCall { url: string; token: string; method: string }
const fetchCalls: FetchCall[] = []
const held: Held[] = []
let mode: 'immediate' | 'hold' = 'immediate'
const respond = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body }) as Response
const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const headers = (init?.headers ?? {}) as Record<string, string>
  const token = (headers.Authorization ?? '').replace('Bearer ', '')
  const method = init?.method ?? 'GET'
  fetchCalls.push({ url: String(input), token, method })
  if (method !== 'GET') return respond(record('created'))
  if (mode === 'immediate') return respond({ recipes: LISTS[token] ?? [], nextCursor: null })
  return new Promise<Response>((resolve) => { held.push({ token, method, resolve }) })
})
const releaseHeld = (token: string) => {
  const mine = held.filter((h) => h.token === token)
  for (const h of mine) held.splice(held.indexOf(h), 1)
  for (const h of mine) h.resolve(respond({ recipes: LISTS[token] ?? [], nextCursor: null }))
}

const getAccessToken = vi.fn(async (id: string) => `token-${id}`)
const service: AuthService = {
  getSession: async () => USER_A,
  getAccessToken,
  signInWithPassword: async () => USER_B,
  sendPasswordResetCode: async () => {},
  setPassword: async () => USER_B,
  signOut: async () => {},
}
const factory = async () => service

type Remote = ReturnType<typeof useRemoteRecipes>
type Auth = ReturnType<typeof useAuth>
const handle: { remote: Remote; auth: Auth | null } = { remote: null, auth: null }
const onRemote = (remote: Remote) => { handle.remote = remote }
const onAuth = (auth: Auth) => { handle.auth = auth }

function Probe({ report }: { report: (remote: Remote) => void }) {
  const remote = useRemoteRecipes()
  useEffect(() => { report(remote) }, [remote, report])
  return <>
    <p data-testid="state">{remote ? `${remote.loading ? 'loading' : 'idle'}|${remote.error ? 'error' : 'ok'}|${remote.records.map((r) => r.id).join(',')}` : 'none'}</p>
    <RecipeLoadNotice />
  </>
}

// The same shape as the signed-in app tree: the account provider is keyed by the account id.
function Tree() {
  const auth = useAuth()
  useEffect(() => { onAuth(auth) }, [auth])
  if (auth.status !== 'signed-in' || !auth.user) return <p data-testid="state">{auth.status}</p>
  return <AccountRecipes key={auth.user.id} accountId={auth.user.id}><Probe report={onRemote} /></AccountRecipes>
}

const mount = (strict: boolean) => {
  const tree = <AuthProvider serviceFactory={factory}><Tree /></AuthProvider>
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}
const state = () => screen.getByTestId('state').textContent
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)) })
const tokenCalls = (id: string) => getAccessToken.mock.calls.filter(([arg]) => arg === id).length

beforeEach(() => {
  fetchCalls.length = 0
  held.length = 0
  mode = 'immediate'
  fakeFetch.mockClear()
  getAccessToken.mockClear()
  handle.remote = null
  handle.auth = null
  vi.stubGlobal('fetch', fakeFetch)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const MODES = [['StrictMode', true], ['plain (control)', false]] as const

test.each(MODES)('%s: the first account list loads both records without an error', async (_name, strict) => {
  mount(strict)
  await waitFor(() => expect(state()).toBe('idle|ok|a-1,a-2'))
  await flush()
  expect(state()).toBe('idle|ok|a-1,a-2')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(fetchCalls.length).toBeGreaterThan(0)
  for (const call of fetchCalls) expect([call.url.startsWith('/api/recipes?limit=100'), call.token, call.method]).toEqual([true, 'token-account-a', 'GET'])
})

test.each(MODES)('%s: a held first list stays loading without an error, then loads', async (_name, strict) => {
  mode = 'hold'
  mount(strict)
  await waitFor(() => expect(held.length).toBeGreaterThan(0))
  await flush()
  expect(state()).toBe('loading|ok|')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('Loading database recipes')
  await act(async () => { releaseHeld('token-account-a') })
  await waitFor(() => expect(state()).toBe('idle|ok|a-1,a-2'))
  expect(screen.queryByRole('alert')).toBeNull()
})

test.each(MODES)('%s: after unmount a captured create and update reject before any token or network access', async (_name, strict) => {
  const view = mount(strict)
  await waitFor(() => expect(state()).toBe('idle|ok|a-1,a-2'))
  await flush()
  const captured = handle.remote
  expect(captured).not.toBeNull()
  view.unmount()
  const tokens = getAccessToken.mock.calls.length
  const fetches = fakeFetch.mock.calls.length
  await expect(captured!.create(NEW_CONTENT, 'key-1')).rejects.toThrow('The account changed.')
  await expect(captured!.update('a-1', NEW_CONTENT, 1)).rejects.toThrow('The account changed.')
  expect(getAccessToken.mock.calls.length).toBe(tokens)
  expect(fakeFetch.mock.calls.length).toBe(fetches)
})

test.each(MODES)('%s: switching account A to B while A reads are held cannot update B, use A\'s token, or let old A write', async (_name, strict) => {
  mode = 'hold'
  mount(strict)
  await waitFor(() => expect(held.some((h) => h.token === 'token-account-a')).toBe(true))
  await flush()
  const oldA = handle.remote
  expect(oldA).not.toBeNull()
  const aTokens = tokenCalls('account-a')
  const auth = handle.auth
  expect(auth).not.toBeNull()
  await act(async () => { await auth!.signInWithPassword('b@example.test', 'synthetic') })
  await waitFor(() => expect(held.some((h) => h.token === 'token-account-b')).toBe(true))
  await flush()
  expect(state()).toBe('loading|ok|')

  // A's held answers arrive late: B must not change and must not receive A's records.
  await act(async () => { releaseHeld('token-account-a') })
  await flush()
  expect(state()).toBe('loading|ok|')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(tokenCalls('account-a')).toBe(aTokens)

  // The old A handle cannot write: it rejects before any token request or network call.
  const tokens = getAccessToken.mock.calls.length
  const fetches = fakeFetch.mock.calls.length
  await expect(oldA!.create(NEW_CONTENT, 'key-a')).rejects.toThrow('The account changed.')
  await expect(oldA!.update('a-1', NEW_CONTENT, 1)).rejects.toThrow('The account changed.')
  expect(getAccessToken.mock.calls.length).toBe(tokens)
  expect(fakeFetch.mock.calls.length).toBe(fetches)

  // B's own list then loads normally.
  await act(async () => { releaseHeld('token-account-b') })
  await waitFor(() => expect(state()).toBe('idle|ok|b-1'))
  expect(tokenCalls('account-a')).toBe(aTokens)
})
