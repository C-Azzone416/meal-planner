// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { StrictMode } from 'react'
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
  const account = (id: string) => ({ id, email: `${id}@example.test`, emailVerified: true })
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('current')
  const service: AuthService = {
    getSession: vi.fn().mockResolvedValue(account('a')),
    ...(fallback ? { getAccessToken: read } : { getToken: read, getAccessToken: vi.fn().mockResolvedValue('access') }),
    signInWithPassword: vi.fn().mockImplementation(async (email: string) => account(email)),
    sendPasswordResetCode: vi.fn(), setPassword: vi.fn(), signOut: vi.fn().mockResolvedValue(undefined),
  }
  let auth!: ReturnType<typeof useAuth>
  function Capture() { auth = useAuth(); return <p>{auth.status}:{auth.user?.id}</p> }
  const factory = async () => service
  render(<AuthProvider serviceFactory={factory}><Capture /></AuthProvider>)
  await screen.findByText('signed-in:a')
  const old = auth.getToken
  const result = old().then((value) => value, () => 'rejected')
  const { act } = await import('@testing-library/react')
  await act(async () => { await auth.signInWithPassword(same ? 'a' : 'b', 'pw') })
  if (kind === 'A/B/A') await act(async () => { await auth.signInWithPassword('a', 'pw') })
  const displayed = same || kind === 'A/B/A' ? 'a' : 'b'
  expect(screen.getByText(`signed-in:${displayed}`)).toBeTruthy()
  if (kind === 'rejection') pending.reject(new AuthSessionEstablishmentError())
  else pending.resolve('stale')
  await expect(result).resolves.toBe('rejected')
  await expect(old()).rejects.toThrow('Sign-in required')
  expect(read).toHaveBeenCalledTimes(1)
  expect(ended).toHaveBeenCalledTimes(0)
  expect(screen.getByText(`signed-in:${displayed}`)).toBeTruthy()
  await expect(auth.getToken()).resolves.toBe('current')
  expect(read).toHaveBeenCalledTimes(2)
  window.removeEventListener('feedback-session-ended', ended)
})

test('late access token after unmount returns null without ending a session', async () => {
  const pending = deferred<string | null>()
  const ended = vi.fn()
  window.addEventListener('feedback-session-ended', ended)
  const service: AuthService = {
    getSession: vi.fn().mockResolvedValue({ id: 'a', email: 'a@example.test', emailVerified: true }),
    getAccessToken: vi.fn().mockReturnValue(pending.promise),
    signInWithPassword: vi.fn(), sendPasswordResetCode: vi.fn(), setPassword: vi.fn(), signOut: vi.fn(),
  }
  let auth!: ReturnType<typeof useAuth>
  function Capture() { auth = useAuth(); return <p>{auth.status}:{auth.user?.id}</p> }
  const factory = async () => service
  const view = render(<AuthProvider serviceFactory={factory}><Capture /></AuthProvider>)
  await screen.findByText('signed-in:a')
  const result = auth.getAccessToken('a')
  view.unmount()
  pending.resolve('stale')
  await expect(result).resolves.toBeNull()
  expect(ended).not.toHaveBeenCalled()
  window.removeEventListener('feedback-session-ended', ended)
})


test('StrictMode initial session can read a current token', async () => {
  const service: AuthService = {
    getSession: vi.fn().mockResolvedValue({ id: 'a', email: 'a@example.test', emailVerified: true }),
    getToken: vi.fn().mockResolvedValue('current'), signInWithPassword: vi.fn(),
    sendPasswordResetCode: vi.fn(), setPassword: vi.fn(), signOut: vi.fn(),
  }
  let auth!: ReturnType<typeof useAuth>
  function Capture() { auth = useAuth(); return <p>{auth.status}:{auth.user?.id}</p> }
  const factory = async () => service
  render(<StrictMode><AuthProvider serviceFactory={factory}><Capture /></AuthProvider></StrictMode>)
  await screen.findByText('signed-in:a')
  await expect(auth.getToken()).resolves.toBe('current')
  expect(service.getToken).toHaveBeenCalledTimes(1)
})
