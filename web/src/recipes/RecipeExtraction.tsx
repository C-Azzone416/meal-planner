import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { useAuth } from '../auth/AuthProvider'
import { RecipeExtractorContext, type RecipeExtractor } from '../pages/recipeImport'

/** Authenticated, mock-only extraction client: one POST of {text} per call, no retry, nothing else in the payload. */
export function recipeExtractor(getToken: (accountId: string) => Promise<string | null>, expire: () => void, isCurrent: (accountId: string) => boolean, fetcher: typeof fetch = fetch): RecipeExtractor {
  return async (text, { signal, accountId }) => {
    const token = await getToken(accountId)
    if (!token || signal.aborted || !isCurrent(accountId)) throw new Error('unavailable')
    const response = await fetcher('/api/recipe-extract', {
      method: 'POST', signal, credentials: 'same-origin', cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text }),
    })
    // A late answer for a previous account or unmounted route must not touch the current session.
    if (signal.aborted || !isCurrent(accountId)) throw new Error('stale')
    if (response.status === 401) { expire(); throw new Error('unauthorized') }
    // 404 = mock flag off / not Preview, 422 = not the fixture, etc.: reported as unavailable, never switched to another provider.
    if (!response.ok) throw new Error(`unavailable ${response.status}`)
    const body: unknown = await response.json()
    if (signal.aborted || !isCurrent(accountId)) throw new Error('stale')
    return body
  }
}

export function RecipeExtractionProvider({ accountId, children }: { accountId: string; children: ReactNode }) {
  const { getAccessToken, expireSession } = useAuth()
  const current = useRef(accountId)
  // Layout effect: the identity ref flips at commit, before any passive cleanup can let a late old-account 401 through.
  useLayoutEffect(() => { current.current = accountId; return () => { current.current = '' } }, [accountId])
  // isCurrent is only called during asynchronous requests, never during render.
  // eslint-disable-next-line react-hooks/refs
  const extract = useMemo(() => recipeExtractor(getAccessToken, expireSession, (id) => current.current === id), [getAccessToken, expireSession])
  const value = useMemo(() => ({ extract, accountId }), [extract, accountId])
  return <RecipeExtractorContext.Provider value={value}>{children}</RecipeExtractorContext.Provider>
}

/** Wraps only the authenticated new-recipe route; without a signed-in user the inert default stays. */
export function AccountRecipeExtraction({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  return user ? <RecipeExtractionProvider key={user.id} accountId={user.id}>{children}</RecipeExtractionProvider> : <>{children}</>
}
