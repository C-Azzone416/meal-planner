import type { RecipeEnvelope } from './api'

export class FamilySharingError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

/**
 * Client for the default-off Family sharing API. The server decides the gate, the
 * publisher allowlist and the Family group; this client never sends a group.
 */
export function familySharingClient(getToken: () => Promise<string | null>, expire: () => void, fetcher: typeof fetch = fetch, isActive: () => boolean = () => true) {
  async function request(path: string, init?: RequestInit): Promise<Response> {
    if (!isActive()) throw new Error('The account changed.')
    const token = await getToken()
    if (!isActive()) throw new Error('The account changed.')
    if (!token) { expire(); throw new FamilySharingError(401, 'Your session ended. Sign in again.') }
    const response = await fetcher(`/api/recipe-sharing${path}`, {
      ...init, credentials: 'same-origin', cache: 'no-store',
      headers: { Accept: 'application/json', ...init?.headers, Authorization: `Bearer ${token}` },
    })
    if (!isActive()) throw new Error('The account changed.')
    if (response.status === 401) expire()
    return response
  }
  return {
    /** True only when the gate is on, the server is configured and this account may publish. Any failure hides the UI. */
    async eligibility(): Promise<boolean> {
      try {
        const response = await request('')
        if (!response.ok) return false
        const body = await response.json() as { eligible?: unknown }
        return body.eligible === true
      } catch { return false }
    },
    async setShared(id: string, shared: boolean, expectedRevision: number): Promise<RecipeEnvelope> {
      const response = await request(`?id=${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shared, expectedRevision }) })
      if (!response.ok) throw new FamilySharingError(response.status,
        response.status === 409 ? 'This recipe changed elsewhere, so sharing was not changed. Reload the recipe and try again.'
        : response.status === 403 || response.status === 404 ? 'Sharing is not available for this recipe or account. Nothing was changed.'
        : response.status === 401 ? 'Your session ended. Sign in again.'
        : 'Sharing could not be confirmed. The recipe may not have changed. Reload before trying again.')
      return await response.json() as RecipeEnvelope
    },
  }
}
export type FamilySharingClient = ReturnType<typeof familySharingClient>
