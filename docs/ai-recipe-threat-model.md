# AI recipe import: account-isolation threat model (#116)

Status: design + synthetic proof only. Hosted eligibility is **unconfirmed** (see `docs/ai-recipe-eligibility.md`, maintained separately). Nothing here enables live import, OAuth, enrollment, provider calls, credentials, backend routes or Production.

## What the mock proves, and what it does not

| Proven by `web/src/ai-settings/*` (synthetic, in-memory) | NOT proven; needs server/OAuth/crypto/shared-storage verification |
| --- | --- |
| Policy ordering and deny reasons; credential chosen only from the verified session's own identity | Real OpenAI OAuth/PKCE behavior, issuer signature and ID-token verification |
| One-time state/nonce/PKCE/expiry/replay logic, assuming an atomic claim | That the real store makes claim-and-consume atomic across instances (needs a conditional write/transaction) |
| Two-user isolation across interleaved calls on a single synchronous in-memory Map (does NOT prove shared-store concurrency); no cross-user quota/disconnect effects | Encryption, managed-key separation, rotation, deletion, provider revocation |
| Status/UI states and honest labelling | Leakage checks of bundles, logs, URLs, CI and telemetry against the real stack |

**SIMULATION labels.** Sessions (`verifiedAt`, synthetic `expiresAt`), provider identities, and state/nonce/PKCE (`fakeChallenge` is not a hash) are trusted fake inputs. Nothing validates a real JWT, signature, or OAuth proof, and different-email/same-email fixtures only show that app-session identifiers select links.

The fixture uses fake handles in memory only. No token or credential-shaped value is persisted, and a mock cannot be cited as production security evidence.

## Assets and actors

Assets: each user's delegated provider grant, their plan quota, submitted recipe text. Actors: user A, user B (second account, possibly same email at the provider), a caller forging owner or provider fields, a CSRF attacker, a replaying attacker, and the operator (who must not fall back to a shared or owner credential).

## Required controls

1. **Linking** starts only from an authenticated Settings session verified recently (fixture: 5 min; future or non-finite `verifiedAt` and expired sessions are rejected), with a verified Meal Planner issuer+subject.
2. The callback needs a verified OpenAI issuer+subject and must come from the **initiating session** (session id and app account both bound). Account switch or mismatch is rejected.
3. Links are keyed by opaque issuer+subject pairs with unambiguous tuple encoding (JSON array; no delimiter aliasing), never email. Email is optional masked display visible only to its owner. Same email grants nothing; a different email succeeds with valid proof. Meal Planner login (Neon) is unchanged.
4. A transaction has one-time state, nonce, PKCE verifier, and a short expiry (fixture: 10 min). State is consumed atomically on first presentation, even if validation then fails, so replay and retry are rejected.
5. An existing link is never replaced, merged or claimed. Switching requires explicit Disconnect, then new consent. A provider identity cannot be linked to two app accounts (no shared grants).
6. **Authorization** takes the verified server session only. The request has no owner or provider-subject input, so a caller-supplied other-owner token cannot be selected.
7. Every call must pass, in order, before any provider call: session present, verified and unexpired (recency applies to linking only, so requests do not force re-login), environment correct, kill switch off, deployment eligibility true, link present, not revoked, per-user opt-in On, per-user quota remaining. (Link is checked before opt-in because Disconnect and invalid grant also clear opt-in; the user-visible reason is then not-connected/revoked, not off.) Any failure means zero provider calls.
8. Off, Disconnect, invalid grant (Reconnect), ineligibility and quota exhaustion each take effect immediately. Disconnect, invalid grant and ineligibility clear opt-in; the mock operator `setEligible(false)` clears every opt-in at the moment of change (no reliance on a later authorize call), so false→true cannot revive one. Opt-in is ignored until a valid link exists and while ineligible or revoked, so it cannot pre-enable a later grant. Reconnecting or regaining eligibility never silently resumes; the user must turn it On again. Quota is per app account and survives disconnect/reconnect. The operator control is a mock setter plus a read-only snapshot, not a production endpoint. Disconnect also deletes the credential locally and revokes at the provider where supported (future work).
9. No owner API key, no anonymous access, no failover, no silent billing change. Claude is disabled and not a fallback. Only submitted recipe text is sent, and the user's own approved plan is charged.

## Residual assumptions for the real implementation

- The server store provides atomic conditional claim on state and on link creation (unique constraints on both the app identity and the provider identity).
- Request-time recheck of eligibility with the provider; a stale "Ready" is never trusted.
- Eligibility-conditional transport notes (stream:true, store:false, per-account model catalog, terminal completion; `max_output_tokens` unsupported on the local plan route; strict JSON schema unestablished for hosted use) are deferred; no transport is modelled.
- Fresh non-author security and design reviews, exact-SHA CI and protected Preview remain mandatory before any merge.
