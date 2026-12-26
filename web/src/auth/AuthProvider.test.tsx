// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import type { ReactNode } from 'react'
import { draftReviewClient } from '../drafts/api'
import { afterEach, expect, test, vi } from 'vitest'
import { AuthProvider, useAuth } from './AuthProvider'
import { AuthSessionEstablishmentError, type AuthService } from './service'
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
function Probe() {
  const auth = useAuth()
  return (
    <>
      <p>{auth.status}</p>
      <button onClick={auth.expireSession}>Expire from recipe request</button>
      <button onClick={() => void auth.signOut()}>Sign out directly</button>
      <button onClick={() => void auth.getToken().catch(() => {})}>
        Check feedback token
      </button>
    </>
  )
}
test.each([
  ['transient', new Error('network'), 'signed-in', 0],
  ['expired', new AuthSessionEstablishmentError(), 'signed-out', 1],
] as const)(
  '%s token failures preserve or clear the session correctly',
  async (_name, error, status, count) => {
    const ended = vi.fn()
    window.addEventListener('feedback-session-ended', ended)
    const service: AuthService = {
      getSession: vi.fn().mockResolvedValue({
        id: 'one',
        email: 'test@example.test',
        emailVerified: true,
      }),
      getToken: vi.fn().mockRejectedValue(error),
      signInWithPassword: vi.fn(),
      sendPasswordResetCode: vi.fn(),
      setPassword: vi.fn(),
      signOut: vi.fn(),
    }
    render(
      <AuthProvider serviceFactory={async () => service}>
        <Probe />
      </AuthProvider>,
    )
    await screen.findByText('signed-in')
    fireEvent.click(screen.getByText('Check feedback token'))
    await waitFor(() => expect(service.getToken).toHaveBeenCalledOnce())
    await screen.findByText(status)
    expect(ended).toHaveBeenCalledTimes(count)
    window.removeEventListener('feedback-session-ended', ended)
  },
)

test.each(['Expire from recipe request', 'Sign out directly'])(
  '%s clears feedback alongside recipe account data',
  async (action) => {
    const ended = vi.fn()
    window.addEventListener('feedback-session-ended', ended)
    const service: AuthService = {
      getSession: vi
        .fn()
        .mockResolvedValue({
          id: 'one',
          email: 'test@example.test',
          emailVerified: true,
        }),
      getAccessToken: vi.fn().mockResolvedValue('token'),
      signInWithPassword: vi.fn(),
      sendPasswordResetCode: vi.fn(),
      setPassword: vi.fn(),
      signOut: vi.fn().mockResolvedValue(undefined),
    }
    render(
      <AuthProvider serviceFactory={async () => service}>
        <Probe />
      </AuthProvider>,
    )
    await screen.findByText('signed-in')
    fireEvent.click(screen.getByText(action))
    await screen.findByText('signed-out')
    expect(ended).toHaveBeenCalledOnce()
    window.removeEventListener('feedback-session-ended', ended)
  },
)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test.each([
  ['rejection', false, false],
  ['success', false, false],
  ['fallback', true, false],
  ['same account', false, true],
  ['A/B/A', false, false],
] as const)('retired %s token cannot affect the replacement lifetime', async (kind, fallback, same) => {
  const pending = deferred<string>()
  const ended = vi.fn()
  window.addEventListener('feedback-session-ended', ended)
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('current')
  const service = fallback ? tokenService(read) : { ...tokenService(vi.fn().mockResolvedValue('access')), getToken: read }
  try {
    const { result } = await renderSignedIn(service)
    const old = result.current.getToken
    const outcome = old().then((value) => value, () => 'rejected')
    expect(read).toHaveBeenCalledWith('a')
    await act(async () => { await result.current.signInWithPassword(same ? 'a' : 'b', 'pw') })
    if (kind === 'A/B/A') await act(async () => { await result.current.signInWithPassword('a', 'pw') })
    const displayed = same || kind === 'A/B/A' ? 'a' : 'b'
    expect(result.current.status).toBe('signed-in')
    expect(result.current.user?.id).toBe(displayed)
    if (kind === 'rejection') pending.reject(new AuthSessionEstablishmentError())
    else pending.resolve('stale')
    await expect(outcome).resolves.toBe('rejected')
    await expect(old()).rejects.toThrow('Sign-in required')
    expect(read).toHaveBeenCalledTimes(1)
    expect(ended).not.toHaveBeenCalled()
    expect(result.current.status).toBe('signed-in')
    expect(result.current.user?.id).toBe(displayed)
    await expect(result.current.getToken()).resolves.toBe('current')
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith(displayed)
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})

test('late access token after unmount returns null without ending a session', async () => {
  const pending = deferred<string | null>()
  const ended = vi.fn()
  window.addEventListener('feedback-session-ended', ended)
  const read = vi.fn().mockReturnValue(pending.promise)
  try {
    const { result, unmount } = await renderSignedIn(tokenService(read))
    const request = result.current.getAccessToken('a')
    expect(read).toHaveBeenCalledWith('a')
    unmount()
    pending.resolve('stale')
    await expect(request).resolves.toBeNull()
    expect(ended).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})

test('StrictMode initial session can read a current token', async () => {
  const service = { ...tokenService(undefined), getToken: vi.fn().mockResolvedValue('current') }
  const { result } = await renderSignedIn(service, { reactStrictMode: true })
  await expect(result.current.getToken()).resolves.toBe('current')
  expect(service.getToken).toHaveBeenCalledTimes(1)
})

const testAccount = (id: string) => ({ id, email: `${id}@example.test`, emailVerified: true })
function tokenService(read: AuthService['getAccessToken']): AuthService {
  return {
    getSession: vi.fn().mockResolvedValue(testAccount('a')),
    getAccessToken: read,
    signInWithPassword: vi.fn().mockImplementation(async (id: string) => testAccount(id)),
    sendPasswordResetCode: vi.fn(), setPassword: vi.fn(), signOut: vi.fn(),
  }
}
async function renderSignedIn(service: AuthService, options: { reactStrictMode?: boolean } = {}) {
  const factory = async () => service
  const view = renderHook(() => useAuth(), {
    ...options,
    wrapper: ({ children }: { children: ReactNode }) => <AuthProvider serviceFactory={factory}>{children}</AuthProvider>,
  })
  // Wait on the same committed hook value that supplies the callbacks under test.
  await waitFor(() => expect(view.result.current.status).toBe('signed-in'))
  expect(view.result.current.user?.id).toBe('a')
  return view
}

test.each(['resolve', 'reject'] as const)(
  'old pairing client %s cannot expire the new account', async (outcome) => {
    const pending = deferred<string | null>()
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('b-token')
    const ended = vi.fn()
    const fetcher = vi.fn() as unknown as typeof fetch
    window.addEventListener('feedback-session-ended', ended)
    try {
      const { result } = await renderSignedIn(tokenService(read))
      const { getAccessToken, expireSession } = result.current
      const client = draftReviewClient(() => getAccessToken('a'), expireSession, fetcher)
      const request = client.approvePairing('23456789', '0123abcd')
      const rejected = expect(request).rejects.toThrow()
      expect(read).toHaveBeenCalledWith('a')
      await act(async () => { await result.current.signInWithPassword('b', 'pw') })
      expect(result.current.user?.id).toBe('b')
      if (outcome === 'resolve') pending.resolve('a-token')
      else pending.reject(new Error('offline'))
      await act(async () => { await rejected })
      expect(fetcher).not.toHaveBeenCalled()
      expect(ended).not.toHaveBeenCalled()
      expect(result.current.status).toBe('signed-in')
      expect(result.current.user?.id).toBe('b')
      await expect(result.current.getAccessToken('b')).resolves.toBe('b-token')
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('feedback-session-ended', ended)
    }
  },
)

test('current pairing token null expires once without a fetch', async () => {
  const ended = vi.fn()
  const fetcher = vi.fn() as unknown as typeof fetch
  const read = vi.fn().mockResolvedValue(null)
  window.addEventListener('feedback-session-ended', ended)
  try {
    const { result } = await renderSignedIn(tokenService(read))
    const { getAccessToken, expireSession } = result.current
    const client = draftReviewClient(() => getAccessToken('a'), expireSession, fetcher)
    await act(async () => { await expect(client.approvePairing('23456789', '0123abcd')).rejects.toThrow() })
    expect(read).toHaveBeenCalledTimes(1)
    expect(fetcher).not.toHaveBeenCalled()
    expect(ended).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('signed-out')
    expect(result.current.user).toBeNull()
    act(() => expireSession())
    expect(ended).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})

test.each(['same account', 'A/B/A'] as const)('saved expiry is inert after %s', async (scenario) => {
  const ended = vi.fn()
  window.addEventListener('feedback-session-ended', ended)
  try {
    const { result } = await renderSignedIn(tokenService(vi.fn().mockResolvedValue('token')))
    const oldExpire = result.current.expireSession
    if (scenario === 'A/B/A') await act(async () => { await result.current.signInWithPassword('b', 'pw') })
    await act(async () => { await result.current.signInWithPassword('a', 'pw') })
    act(() => oldExpire())
    expect(result.current.status).toBe('signed-in')
    expect(result.current.user?.id).toBe('a')
    expect(ended).not.toHaveBeenCalled()
    const currentExpire = result.current.expireSession
    act(() => { currentExpire(); currentExpire() })
    expect(result.current.status).toBe('signed-out')
    expect(result.current.user).toBeNull()
    expect(ended).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})

test('current fallback null expires the session', async () => {
  const ended = vi.fn()
  const read = vi.fn().mockResolvedValue(null)
  window.addEventListener('feedback-session-ended', ended)
  try {
    const { result } = await renderSignedIn(tokenService(read))
    await act(async () => { await expect(result.current.getToken()).rejects.toBeInstanceOf(AuthSessionEstablishmentError) })
    expect(read).toHaveBeenCalledWith('a')
    expect(result.current.status).toBe('signed-out')
    expect(result.current.user).toBeNull()
    expect(ended).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})

test('late establishment error after unmount emits no session event', async () => {
  const pending = deferred<string>()
  const ended = vi.fn()
  const service = { ...tokenService(undefined), getToken: vi.fn().mockReturnValue(pending.promise) }
  window.addEventListener('feedback-session-ended', ended)
  try {
    const { result, unmount } = await renderSignedIn(service)
    const rejected = expect(result.current.getToken()).rejects.toBeInstanceOf(AuthSessionEstablishmentError)
    expect(service.getToken).toHaveBeenCalledWith('a')
    unmount()
    pending.reject(new AuthSessionEstablishmentError())
    await rejected
    expect(ended).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('feedback-session-ended', ended)
  }
})
