// SYNTHETIC POLICY MODEL for Settings -> AI recipe import (#116).
// Mock proof only: pure in-memory logic with fake handles. It is NOT OAuth, crypto, or shared storage and
// proves nothing about production security. See docs/ai-recipe-threat-model.md for what must be re-verified server-side.

export interface Identity { issuer: string; subject: string } // opaque verified IDs; never an email
export interface AppSession { id: string; app: Identity; verifiedAt: number } // verified Meal Planner session
export type ProviderStatus = 'not-connected' | 'not-eligible' | 'reconnect' | 'ready'

export const RECENT_MS = 5 * 60_000
export const TXN_TTL_MS = 10 * 60_000
const key = (i: Identity) => `${i.issuer}\u0000${i.subject}`

export interface Txn { state: string; nonce: string; pkceChallenge: string; sessionId: string; app: Identity; expiresAt: number }
export interface Callback { state: string; nonce: string; pkceVerifier: string; provider: Identity; maskedLabel?: string }
export type LinkResult = { ok: true } | { ok: false; reason: LinkReject }
export type LinkReject = 'stale-session' | 'unknown-or-replayed-state' | 'expired' | 'session-mismatch' | 'account-mismatch'
  | 'nonce-mismatch' | 'pkce-mismatch' | 'already-linked' | 'provider-linked-elsewhere'
export type DenyReason = 'no-session' | 'stale-session' | 'off' | 'not-connected' | 'disconnected' | 'revoked' | 'ineligible'
  | 'wrong-environment' | 'kill-switch' | 'quota-exhausted'
export type Decision = { allow: true; handle: string } | { allow: false; reason: DenyReason }

interface Link { provider: Identity; maskedLabel?: string; handle: string; revoked: boolean }
export interface Controls { environment: string; killSwitch: boolean; eligible: boolean; quota: number }

// Fake S256: not a hash, a stand-in so tests can show verifier/challenge binding.
export const fakeChallenge = (verifier: string) => `s256:${verifier}`

export function createBroker(controls: Controls, now: () => number) {
  const links = new Map<string, Link>() // app identity key -> link (one per app account)
  const providerOwners = new Map<string, string>() // provider identity key -> app identity key
  const txns = new Map<string, Txn>()
  const optIn = new Set<string>()
  const used = new Map<string, number>()
  let providerCalls = 0
  let seq = 0

  const fresh = (s: AppSession) => now() - s.verifiedAt <= RECENT_MS

  return {
    controls,
    get providerCalls() { return providerCalls },
    start(session: AppSession, pkceVerifier: string, nonce: string): Txn | { reason: 'stale-session' } {
      if (!fresh(session)) return { reason: 'stale-session' }
      const t: Txn = { state: `st-${++seq}`, nonce, pkceChallenge: fakeChallenge(pkceVerifier), sessionId: session.id, app: session.app, expiresAt: now() + TXN_TTL_MS }
      txns.set(t.state, t)
      return t
    },
    // `session` is the session presenting the callback; it must be the initiating one, still fresh.
    complete(session: AppSession, cb: Callback): LinkResult {
      const t = txns.get(cb.state)
      if (!t) return { ok: false, reason: 'unknown-or-replayed-state' }
      txns.delete(cb.state) // atomic claim: consumed on first use whatever the outcome
      if (now() > t.expiresAt) return { ok: false, reason: 'expired' }
      if (!fresh(session)) return { ok: false, reason: 'stale-session' }
      if (session.id !== t.sessionId) return { ok: false, reason: 'session-mismatch' }
      if (key(session.app) !== key(t.app)) return { ok: false, reason: 'account-mismatch' }
      if (cb.nonce !== t.nonce) return { ok: false, reason: 'nonce-mismatch' }
      if (fakeChallenge(cb.pkceVerifier) !== t.pkceChallenge) return { ok: false, reason: 'pkce-mismatch' }
      const owner = providerOwners.get(key(cb.provider))
      if (links.has(key(t.app))) return { ok: false, reason: 'already-linked' } // never silently replaced
      if (owner) return { ok: false, reason: 'provider-linked-elsewhere' } // no shared grants
      links.set(key(t.app), { provider: cb.provider, maskedLabel: cb.maskedLabel, handle: `fake-handle-${++seq}`, revoked: false })
      providerOwners.set(key(cb.provider), key(t.app))
      return { ok: true }
    },
    setEnabled(session: AppSession, on: boolean) { if (on) optIn.add(key(session.app)); else optIn.delete(key(session.app)) },
    disconnect(session: AppSession) {
      const l = links.get(key(session.app))
      if (l) providerOwners.delete(key(l.provider))
      links.delete(key(session.app)); optIn.delete(key(session.app))
    },
    // Invalid grant: deny at once and clear opt-in so a later reconnect never silently resumes.
    revoke(app: Identity) { const l = links.get(key(app)); if (l) l.revoked = true; optIn.delete(key(app)) },
    maskedLabel: (app: Identity) => links.get(key(app))?.maskedLabel,
    status(app: Identity): ProviderStatus { return deriveStatus({ eligible: controls.eligible, connected: links.has(key(app)), revoked: links.get(key(app))?.revoked ?? false }) },
    // Credential is chosen ONLY from the verified session's own app identity; the request has no owner/provider field.
    authorize(session: AppSession | null): Decision {
      if (!session) return { allow: false, reason: 'no-session' }
      if (!fresh(session)) return { allow: false, reason: 'stale-session' }
      const k = key(session.app)
      if (controls.environment !== 'synthetic-test') return { allow: false, reason: 'wrong-environment' }
      if (controls.killSwitch) return { allow: false, reason: 'kill-switch' }
      if (!controls.eligible) return { allow: false, reason: 'ineligible' }
      const l = links.get(k)
      if (!l) return { allow: false, reason: 'not-connected' }
      if (l.revoked) return { allow: false, reason: 'revoked' }
      if (!optIn.has(k)) return { allow: false, reason: 'off' }
      if ((used.get(k) ?? 0) >= controls.quota) return { allow: false, reason: 'quota-exhausted' }
      used.set(k, (used.get(k) ?? 0) + 1)
      providerCalls++ // fake provider call happens only after every check passes
      return { allow: true, handle: l.handle }
    },
  }
}

export function deriveStatus(s: { eligible: boolean; connected: boolean; revoked: boolean }): ProviderStatus {
  if (!s.eligible) return 'not-eligible'
  if (!s.connected) return 'not-connected'
  return s.revoked ? 'reconnect' : 'ready'
}

export const maskEmail = (email: string) => email.replace(/^(.).*(@.*)$/, '$1•••$2')
