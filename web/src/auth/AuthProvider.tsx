import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  AuthSessionEstablishmentError,
  type AuthService,
  type AuthUser,
  loadAuthService,
} from './service'

type AuthStatus =
  'loading' | 'unavailable' | 'signed-out' | 'signed-in' | 'error'

interface AuthContextValue {
  status: AuthStatus
  user: AuthUser | null
  message: string | null
  /** One-off, non-error message for the sign-in screen ("You're signed out.", "Your session ended. Sign in again."). */
  notice: string | null
  clearNotice(): void
  /** Call when any request reports the session is gone (e.g. a future API 401). */
  expireSession(): void
  getAccessToken(expectedAccountId: string): Promise<string | null>
  signInWithPassword(email: string, password: string): Promise<void>
  sendPasswordResetCode(email: string): Promise<void>
  setPassword(email: string, code: string, password: string): Promise<void>
  signOut(): Promise<void>
  retry(): void
  getToken(): Promise<string>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export const SIGNED_OUT_NOTICE = "You're signed out."
export const SESSION_ENDED_NOTICE = 'Your session ended. Sign in again.'
/** How often a signed-in session is re-checked (also on focus / tab becoming visible). */
export const SESSION_RECHECK_MS = 5 * 60 * 1000

export interface AuthProviderProps {
  children: ReactNode
  serviceFactory?: () => Promise<AuthService | null>
}

export function AuthProvider({
  children,
  serviceFactory = loadAuthService,
}: AuthProviderProps) {
  const [service, setService] = useState<AuthService | null>(null)
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const currentLifetime = useRef<object | null>(null)
  const [lifetime, setLifetime] = useState<object | null>(null)
  // Created at committed auth transitions; never updated during render.
  const retire = useCallback(() => {
    currentLifetime.current = null
  }, [])
  const begin = useCallback(() => {
    const next = {}
    currentLifetime.current = next
    setLifetime(next)
  }, [])

  useEffect(() => {
    let active = true
    serviceFactory()
      .then(async (nextService) => {
        if (!active) return
        if (!nextService) {
          setService(null)
          setStatus('unavailable')
          return
        }

        const nextUser = await nextService.getSession()
        if (!active) return
        if (nextUser && !nextUser.emailVerified) {
          await nextService.signOut()
          if (!active) return
          setService(nextService)
          setUser(null)
          setStatus('signed-out')
          return
        }
        setService(nextService)
        if (nextUser) begin()
        setUser(nextUser)
        setStatus(nextUser ? 'signed-in' : 'signed-out')
      })
      .catch(() => {
        if (!active) return
        setService(null)
        setUser(null)
        setStatus('error')
        setMessage('Sign-in is temporarily unavailable. Please try again.')
      })

    return () => {
      active = false
      retire()
    }
  }, [attempt, serviceFactory, begin, retire])

  const signInWithPassword = useCallback(
    async (email: string, password: string) => {
      if (!service) throw new Error('Sign-in is not configured yet.')
      setMessage(null)
      const nextUser = await service.signInWithPassword(email, password)
      retire()
      begin()
      setUser(nextUser)
      setNotice(null)
      setStatus('signed-in')
    },
    [service, begin, retire],
  )

  const sendPasswordResetCode = useCallback(
    async (email: string) => {
      if (!service) throw new Error('Sign-in is not configured yet.')
      setMessage(null)
      await service.sendPasswordResetCode(email)
    },
    [service],
  )

  const setPassword = useCallback(
    async (email: string, code: string, password: string) => {
      if (!service) throw new Error('Sign-in is not configured yet.')
      setMessage(null)
      const nextUser = await service.setPassword(email, code, password)
      retire()
      begin()
      setUser(nextUser)
      setNotice(null)
      setStatus('signed-in')
    },
    [service, begin, retire],
  )

  const signOut = useCallback(async () => {
    retire()
    window.dispatchEvent(new Event('feedback-session-ended'))
    // Hide account data immediately, including when the remote sign-out fails.
    setUser(null)
    setNotice(null)
    setMessage(null)
    setStatus(service ? 'signed-out' : 'unavailable')
    if (service) {
      try {
        await service.signOut()
        setNotice(SIGNED_OUT_NOTICE)
      } catch {
        setMessage(
          'Account data is hidden for now. Remote sign-out could not be confirmed, so reloading may reopen your session. Reconnect, sign in again, then sign out to retry.',
        )
      }
    }
  }, [service, retire])

  const expireSession = useCallback(() => {
    if (!lifetime || currentLifetime.current !== lifetime) return
    retire()
    window.dispatchEvent(new Event('feedback-session-ended'))
    setUser(null)
    setNotice(SESSION_ENDED_NOTICE)
    setStatus((current) => (current === 'signed-in' ? 'signed-out' : current))
  }, [lifetime, retire])

  const getAccessToken = useCallback(
    async (expectedAccountId: string) => {
      if (
        !lifetime || currentLifetime.current !== lifetime ||
        status !== 'signed-in' || user?.id !== expectedAccountId
      ) return null
      if (!service?.getAccessToken)
        throw new Error('Recipe access is unavailable.')
      try {
        const token = await service.getAccessToken(expectedAccountId)
        return currentLifetime.current === lifetime ? token : null
      } catch (error) {
        if (currentLifetime.current !== lifetime) return null
        throw error
      }
    },
    [service, status, user?.id, lifetime],
  )

  const clearNotice = useCallback(() => setNotice(null), [])

  // While signed in, notice a session that ended elsewhere (other tab, expiry, revoked) and send the
  // person to sign-in; the route guard remembers the page so they return to it afterwards.
  useEffect(() => {
    if (status !== 'signed-in' || !service) return undefined
    let active = true
    const check = () => {
      service
        .getSession()
        .then((session) => {
          if (
            active && lifetime !== null && currentLifetime.current === lifetime &&
            (!session || !session.emailVerified || session.id !== user?.id)
          )
            expireSession()
        })
        .catch(() => {
          // A failed check (offline, server hiccup) is not proof the session ended: stay signed in.
        })
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') check()
    }
    const interval = window.setInterval(check, SESSION_RECHECK_MS)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      window.clearInterval(interval)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [expireSession, service, status, user?.id, lifetime])

  const getToken = useCallback(async () => {
    if (
      !lifetime || currentLifetime.current !== lifetime || !service ||
      !user || status !== 'signed-in'
    )
      throw new Error('Sign-in required')
    try {
      if (!service.getToken && !service.getAccessToken)
        throw new Error('Feedback access is unavailable.')
      const token = service.getToken
        ? await service.getToken(user.id)
        : await service.getAccessToken!(user.id)
      if (currentLifetime.current !== lifetime) throw new Error('Sign-in required')
      if (!service.getToken && !token) throw new AuthSessionEstablishmentError()
      return token as string
    } catch (error) {
      if (currentLifetime.current === lifetime && error instanceof AuthSessionEstablishmentError)
        expireSession()
      throw error
    }
  }, [expireSession, service, status, user, lifetime])

  const retry = useCallback(() => {
    retire()
    setStatus('loading')
    setMessage(null)
    setAttempt((value) => value + 1)
  }, [retire])

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      getToken,
      user,
      message,
      notice,
      clearNotice,
      expireSession,
      getAccessToken,
      signInWithPassword,
      sendPasswordResetCode,
      setPassword,
      signOut,
      retry,
    }),
    [
      message,
      getToken,
      notice,
      clearNotice,
      expireSession,
      getAccessToken,
      retry,
      sendPasswordResetCode,
      setPassword,
      signInWithPassword,
      signOut,
      status,
      user,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth must be used inside AuthProvider')
  return value
}

/** Notice for the sign-in screen; safe outside an AuthProvider (returns no notice). */
export function useAuthNotice(): {
  notice: string | null
  clearNotice: () => void
} {
  const value = useContext(AuthContext)
  return {
    notice: value?.notice ?? null,
    clearNotice: value?.clearNotice ?? (() => undefined),
  }
}
