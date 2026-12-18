import { describe, expect, it } from 'vitest'
import { createBroker, deriveStatus, maskEmail, RECENT_MS, TXN_TTL_MS, type AppSession, type Callback, type Controls } from './policy'

let t = 1_000_000
const now = () => t
const ctl = (o: Partial<Controls> = {}): Controls => ({ environment: 'synthetic-test', killSwitch: false, eligible: true, quota: 2, ...o })
const HOUR = 60 * 60_000
// SIMULATION: sessions are trusted synthetic inputs; nothing here validates a real JWT or signature.
const sess = (id: string, sub: string, at = t, exp = at + HOUR, issuer = 'mp'): AppSession => ({ id, app: { issuer, subject: sub }, verifiedAt: at, expiresAt: exp })
const prov = (sub: string) => ({ issuer: 'oa', subject: sub })
type Broker = ReturnType<typeof createBroker>
function link(b: Broker, s: AppSession, p: string, over: Partial<Callback> = {}) {
  const txn = b.start(s, 'ver-' + s.id, 'n-' + s.id)
  if (!('state' in txn)) throw new Error('start failed')
  return b.complete(s, { state: txn.state, nonce: 'n-' + s.id, pkceVerifier: 'ver-' + s.id, provider: prov(p), maskedLabel: maskEmail('same@example.test'), ...over })
}
const ready = (b: Broker, s: AppSession, p: string) => { expect(link(b, s, p)).toEqual({ ok: true }); b.setEnabled(s, true) }

describe('linking', () => {
  it('SIMULATION: linking is selected by the app session identifiers, not by any email (no OAuth proof is exercised)', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A')
    ready(b, a, 'oa-1')
    expect(b.status(a.app)).toBe('ready')
    expect(b.maskedLabel(a.app)).toBe('s•••@example.test')
  })
  it('SIMULATION: an identical masked label on another account grants nothing; only the other account\'s own ids would', () => {
    const b = createBroker(ctl(), now); ready(b, sess('s1', 'A'), 'oa-1')
    const other = sess('s2', 'B'); b.setEnabled(other, true)
    expect(b.status(other.app)).toBe('not-connected')
    expect(b.authorize(other)).toEqual({ allow: false, reason: 'not-connected' })
  })
  it('requires a recent verified session', () => {
    const b = createBroker(ctl(), now)
    expect(b.start(sess('s1', 'A', t - RECENT_MS - 1, t + HOUR), 'v', 'n')).toEqual({ reason: 'stale-session' })
    for (const bad of [sess('s1', 'A', t + 1), sess('s1', 'A', NaN), sess('s1', 'A', t, NaN), sess('s1', 'A', t - 1, t)])
      expect(b.start(bad, 'v', 'n')).toEqual({ reason: 'stale-session' }) // future, non-finite, expired
  })
  it('identity keys are unambiguous: NUL-containing ids do not alias', () => {
    const b = createBroker(ctl(), now)
    const x: AppSession = { ...sess('s1', 'A'), app: { issuer: 'a', subject: 'b\u0000c' } }
    const y: AppSession = { ...sess('s2', 'A'), app: { issuer: 'a\u0000b', subject: 'c' } }
    expect(link(b, x, 'p1')).toEqual({ ok: true })
    expect(b.status(y.app)).toBe('not-connected')
    expect(link(b, y, 'p2')).toEqual({ ok: true })
    expect(b.status(x.app)).toBe('ready')
  })
  it('rejects account switch, session mismatch, bad nonce/pkce, replay and expiry', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A')
    expect(link(b, a, 'p')).toEqual({ ok: true }); b.disconnect(a)
    const start = (s: AppSession) => b.start(s, 'v', 'n') as { state: string }
    const cb = (state: string): Callback => ({ state, nonce: 'n', pkceVerifier: 'v', provider: prov('p2') })
    expect(b.complete(sess('s9', 'B'), cb(start(a).state))).toEqual({ ok: false, reason: 'session-mismatch' })
    expect(b.complete({ ...a, app: { issuer: 'mp', subject: 'B' } }, cb(start(a).state))).toEqual({ ok: false, reason: 'account-mismatch' })
    expect(b.complete(a, { ...cb(start(a).state), nonce: 'x' })).toEqual({ ok: false, reason: 'nonce-mismatch' })
    expect(b.complete(a, { ...cb(start(a).state), pkceVerifier: 'x' })).toEqual({ ok: false, reason: 'pkce-mismatch' })
    const good = start(a).state
    expect(b.complete(a, cb(good))).toEqual({ ok: true })
    expect(b.complete(a, cb(good))).toEqual({ ok: false, reason: 'unknown-or-replayed-state' })
    const late = start(a).state; t += TXN_TTL_MS + 1
    expect(b.complete(sess('s1', 'A'), cb(late))).toEqual({ ok: false, reason: 'expired' })
  })
  it('a failed attempt still consumes the state (no retry with the same state)', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A')
    const s = (b.start(a, 'v', 'n') as { state: string }).state
    const cb: Callback = { state: s, nonce: 'bad', pkceVerifier: 'v', provider: prov('p') }
    expect(b.complete(a, cb).ok).toBe(false)
    expect(b.complete(a, { ...cb, nonce: 'n' })).toEqual({ ok: false, reason: 'unknown-or-replayed-state' })
  })
  it('existing links are never silently reassigned; one provider identity cannot serve two users', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A'); const c = sess('s2', 'B')
    ready(b, a, 'p1')
    expect(link(b, a, 'p2')).toEqual({ ok: false, reason: 'already-linked' })
    expect(link(b, c, 'p1')).toEqual({ ok: false, reason: 'provider-linked-elsewhere' })
    b.disconnect(a)
    expect(link(b, c, 'p1')).toEqual({ ok: true }) // explicit disconnect + new consent frees it
  })
})

describe('authorize denies with zero provider calls', () => {
  const cases: [string, Partial<Controls>, (b: Broker, s: AppSession) => void, string][] = [
    ['kill switch', { killSwitch: true }, () => {}, 'kill-switch'],
    ['wrong environment', { environment: 'production' }, () => {}, 'wrong-environment'],
    ['ineligible', { eligible: false }, () => {}, 'ineligible'],
    ['quota exhausted', { quota: 0 }, () => {}, 'quota-exhausted'],
    ['off', {}, (b, s) => b.setEnabled(s, false), 'off'],
    ['disconnected (clears opt-in too)', {}, (b, s) => b.disconnect(s), 'not-connected'],
    ['revoked', {}, (b, s) => b.revoke(s.app), 'revoked'],
  ]
  for (const [name, over, mutate, reason] of cases) {
    it(name, () => {
      const b = createBroker(ctl(over), now); const a = sess('s1', 'A'); ready(b, a, 'p1'); mutate(b, a)
      expect(b.authorize(a)).toEqual({ allow: false, reason })
      expect(b.providerCalls).toBe(0)
    })
  }
  it('revoke and disconnect clear opt-in: re-linking stays Off until the user turns it On again', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A'); ready(b, a, 'p1')
    b.revoke(a.app); b.disconnect(a)
    expect(link(b, a, 'p1')).toEqual({ ok: true })
    expect(b.authorize(a)).toEqual({ allow: false, reason: 'off' })
    b.setEnabled(a, true)
    expect(b.authorize(a).allow).toBe(true)
  })
  it('missing or stale session', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A'); ready(b, a, 'p1')
    expect(b.authorize(null)).toEqual({ allow: false, reason: 'no-session' })
    expect(b.authorize(sess('s1', 'A', t, t))).toEqual({ allow: false, reason: 'session-expired' })
    expect(b.authorize(sess('s1', 'A', t + 1))).toEqual({ allow: false, reason: 'session-expired' }) // future verifiedAt
    expect(b.authorize(sess('s1', 'A', NaN))).toEqual({ allow: false, reason: 'session-expired' })
    expect(b.providerCalls).toBe(0)
    // requests need only a valid unexpired session, not a recent one: no forced re-login every 5 minutes
    expect(b.authorize(sess('s1', 'A', t - 30 * 60_000)).allow).toBe(true)
  })
  it('revoked grant reads as Reconnect; derived statuses', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A'); ready(b, a, 'p1'); b.revoke(a.app)
    expect(b.status(a.app)).toBe('reconnect')
    expect(deriveStatus({ eligible: false, connected: true, revoked: false })).toBe('not-eligible')
  })
})

describe('opt-in lifecycle and operator control', () => {
  it('opt-in before a link is ignored and cannot auto-enable a later grant', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A')
    expect(b.setEnabled(a, true)).toBe(false)
    expect(link(b, a, 'p1')).toEqual({ ok: true })
    expect(b.authorize(a)).toEqual({ allow: false, reason: 'off' })
    b.revoke(a.app)
    expect(b.setEnabled(a, true)).toBe(false) // revoked grant cannot be opted into
  })
  it('eligibility false -> true never revives opt-in; renewed explicit opt-in is required', () => {
    const b = createBroker(ctl(), now); const a = sess('s1', 'A'); ready(b, a, 'p1')
    b.setEligible(false)
    expect(b.authorize(a)).toEqual({ allow: false, reason: 'ineligible' })
    expect(b.setEnabled(a, true)).toBe(false) // cannot opt in while ineligible
    b.setEligible(true)
    expect(b.authorize(a)).toEqual({ allow: false, reason: 'off' })
    expect(b.providerCalls).toBe(0)
    expect(b.setEnabled(a, true)).toBe(true)
    expect(b.authorize(a).allow).toBe(true)
  })
  it('controls are a read-only snapshot; quota survives disconnect and reconnect', () => {
    const b = createBroker(ctl({ quota: 1 }), now); const a = sess('s1', 'A'); ready(b, a, 'p1')
    ;(b.controls as { eligible: boolean }).eligible = false // mutating the snapshot changes nothing
    expect(b.controls.eligible).toBe(true)
    expect(b.authorize(a).allow).toBe(true)
    b.disconnect(a); ready(b, a, 'p1')
    expect(b.authorize(a)).toEqual({ allow: false, reason: 'quota-exhausted' })
  })
})

// NOTE: these use a single synchronous in-memory Map; Promise.all here shows per-call handle selection, NOT shared-store concurrency.
describe('two-user isolation', () => {
  it('each user gets only their own handle across interleaved calls, even if the request carries another owner', async () => {
    const b = createBroker(ctl({ quota: 50 }), now); const a = sess('s1', 'A'); const c = sess('s2', 'B')
    ready(b, a, 'p1'); ready(b, c, 'p2')
    const ha = (b.authorize(a) as { handle: string }).handle, hc = (b.authorize(c) as { handle: string }).handle
    expect(ha).not.toBe(hc)
    const forged = { ...a, ownerSubject: 'B', providerSubject: 'p2' } as AppSession
    const runs = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => b.authorize(i % 2 ? forged : c))))
    runs.forEach((d, i) => expect(d).toEqual({ allow: true, handle: i % 2 ? ha : hc }))
  })
  it('quota and disconnect for one user never affect the other', () => {
    const b = createBroker(ctl({ quota: 1 }), now); const a = sess('s1', 'A'); const c = sess('s2', 'B')
    ready(b, a, 'p1'); ready(b, c, 'p2')
    expect(b.authorize(a).allow).toBe(true); expect(b.authorize(a)).toEqual({ allow: false, reason: 'quota-exhausted' })
    b.disconnect(c)
    expect(b.authorize(c)).toEqual({ allow: false, reason: 'not-connected' })
    expect(b.providerCalls).toBe(1)
  })
})
