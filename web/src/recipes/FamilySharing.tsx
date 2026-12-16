import { useEffect, useState } from 'react'
import { useRemoteRecipes } from './RemoteRecipes'
import { FamilySharingError } from './sharingClient'

type Phase = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; text: string } | { kind: 'error'; text: string }

/**
 * Owner-only "Share with Family" / "Stop sharing" for a SAVED recipe. Renders nothing
 * unless the server says the pilot gate is on and this account may publish, so the
 * default (gate off) shows no trace of the feature.
 */
export function FamilySharing({ recipeId }: { recipeId: string }) {
  const remote = useRemoteRecipes()
  const sharing = remote?.sharing ?? null
  const [eligible, setEligible] = useState(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  useEffect(() => {
    let live = true
    if (sharing) void sharing.eligibility().then((ok) => { if (live) setEligible(ok) })
    return () => { live = false }
  }, [sharing])
  if (!remote || !sharing) return null
  const record = remote.records.find((item) => item.id === recipeId)
  // A shared recipe always shows Stop sharing, even if the owner is no longer a publisher.
  if (!eligible && record?.familyShared !== true && phase.kind === 'idle') return null
  if (!record) {
    return <section className="rx-sharing" aria-labelledby="rx-sharing-heading">
      <h2 id="rx-sharing-heading">Family sharing</h2>
      <p>Not saved to your account yet, so it cannot be shared. Save it to your account first. This recipe is private.</p>
    </section>
  }
  const shared = record.familyShared === true
  const saving = phase.kind === 'saving'
  async function toggle() {
    if (!record || !sharing) return
    const target = !shared
    setPhase({ kind: 'saving' })
    try {
      await sharing.setShared(record.id, target, record.revision)
      setPhase({ kind: 'saved', text: target ? 'Saved. Shared with your Family.' : 'Saved. No longer shared; private to you.' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sharing failed.'
      // Only claim "not changed" when the server definitely refused; otherwise the outcome is unknown.
      const refused = error instanceof FamilySharingError && [401, 403, 404, 409].includes(error.status)
      setPhase({ kind: 'error', text: refused ? `${message} Not changed: this recipe is still ${shared ? 'shared with your Family' : 'private to you'}.` : `${message} The outcome is unknown; reload before trying again.` })
    }
  }
  return <section className="rx-sharing" aria-labelledby="rx-sharing-heading">
    <h2 id="rx-sharing-heading">Family sharing</h2>
    <p>{shared ? 'Shared with your Family. Only you can change this.' : 'Private to you. Editing or importing a recipe never shares it.'}</p>
    {(shared || eligible) && <button type="button" className="button button--paper rx-button" disabled={saving} onClick={() => void toggle()}>
      {saving ? 'Saving…' : shared ? 'Stop sharing' : 'Share with Family'}
    </button>}
    <div role="status">{phase.kind === 'saved' && phase.text}{saving && 'Saving your change…'}</div>
    {phase.kind === 'error' && <p role="alert">{phase.text}</p>}
  </section>
}
