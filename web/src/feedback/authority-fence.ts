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
        if (
          !identity || typeof identity.scope !== 'string' || !identity.scope ||
          typeof identity.enrollmentRef !== 'string' || !identity.enrollmentRef ||
          typeof identity.connected !== 'boolean'
        ) return false
        current = { ...identity }
        return true
      }
    },
    capture() {
      if (!current) return null
      const identity = current
      const capturedEpoch = epoch
      return {
        scope: identity.scope,
        enrollmentRef: identity.enrollmentRef,
        // Verified inactive ownership can support a later explicit erase; it
        // does not establish a connected grant or perform an erase itself.
        owns: () => epoch === capturedEpoch && current === identity,
        canWriteOrSend: () =>
          epoch === capturedEpoch && current === identity && identity.connected,
      }
    },
  }
}
