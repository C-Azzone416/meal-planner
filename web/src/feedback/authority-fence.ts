// Inert per-instance lifetime fence. This is not authentication, a cross-tab
// lock, or an IndexedDB erase revision. The caller validates fresh authenticated
// status, app, environment, build and key before accepting an identity.
export type VerifiedIdentity = Readonly<{
  scope: string
  enrollmentRef: string
  connected: boolean
}>

export function createAuthorityFence() {
  let current: VerifiedIdentity | null = null
  let epoch = 0

  function retire() {
    epoch++
    current = null
  }

  return {
    retire,
    // Begin before awaiting status. Unknown, failed and stale results must not
    // retain old authority. Each ticket is single-use and retired by any later
    // refresh, session change, or instance retirement.
    beginRefresh() {
      retire()
      const ticket = epoch
      let consumed = false
      return (identity: VerifiedIdentity | null) => {
        if (consumed || ticket !== epoch) return false
        consumed = true
        if (!identity) return false
        const { scope, enrollmentRef, connected } = identity
        if (
          typeof scope !== 'string' || !scope ||
          typeof enrollmentRef !== 'string' || !enrollmentRef ||
          typeof connected !== 'boolean' || ticket !== epoch
        ) return false
        current = { scope, enrollmentRef, connected }
        return true
      }
    },
    capture() {
      if (!current) return null
      const identity = current
      const capturedEpoch = epoch
      return Object.freeze({
        scope: identity.scope,
        enrollmentRef: identity.enrollmentRef,
        // Verified inactive ownership can support a later explicit erase; it
        // does not establish a connected grant or perform an erase itself.
        owns: () => epoch === capturedEpoch && current === identity,
        canWriteOrSend: () =>
          epoch === capturedEpoch && current === identity && identity.connected,
      })
    },
  }
}
