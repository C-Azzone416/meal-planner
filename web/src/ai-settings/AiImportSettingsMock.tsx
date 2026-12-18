import { useState } from 'react'
import './ai-settings.css'
import { deriveStatus, maskEmail, type ProviderStatus } from './policy'

// Inert mock of Settings -> AI recipe import. Not routed, no network, no persistence, no real connection.
// Shipped/default mode: OpenAI is Not eligible and Connect is disabled. `syntheticDemo` is for tests/review only.
const STATUS_TEXT: Record<ProviderStatus, string> = { 'not-connected': 'Not connected', 'not-eligible': 'Not eligible', reconnect: 'Reconnect', ready: 'Ready' }

export function AiImportSettingsMock({ syntheticDemo = false }: { syntheticDemo?: boolean }) {
  const [on, setOn] = useState(false) // default Off, in memory only
  const [eligible, setEligible] = useState(false) // demo-only switch; shipped code is never eligible
  const [label, setLabel] = useState<string | null>(null)
  const [revoked, setRevoked] = useState(false)
  const status = deriveStatus({ eligible, connected: label !== null, revoked })
  const canConnect = syntheticDemo && eligible && label === null
  const disconnect = () => { setLabel(null); setRevoked(false); setOn(false) }
  return <section className="paper-card" aria-labelledby="ai-import-title">
    <h2 id="ai-import-title">AI recipe import</h2>
    {syntheticDemo && <p className="inline-note" role="note">Synthetic demo states. “Ready” here is not an approved live capability.</p>}
    <p>{eligible
      ? 'Only the recipe text you submit is sent to the provider you choose. It uses your own approved ChatGPT plan, never a shared or owner account and never a fallback.'
      : 'AI recipe import is not available. If it is approved later, only the recipe text you submit would be sent, using your own ChatGPT plan, never a shared or owner account and never a fallback.'} Claude may come later under the same rules; it is off and cannot be selected now.</p>
    <p>Your Meal Planner sign-in stays as it is. The ChatGPT account you connect can use a different email.</p>
    <h3>OpenAI</h3>
    <p role="status">Status: <strong data-testid="ai-status">{STATUS_TEXT[status]}</strong>{label && <> · connected as {label}</>}{on ? ' · import On' : ' · import Off'}</p>
    <label className="ai-switch"><input type="checkbox" role="switch" checked={on} disabled={status !== 'ready'} aria-describedby="ai-switch-reason"
      onChange={(e) => setOn(e.target.checked)} /> <span>AI recipe import</span> <span aria-hidden="true">{on ? 'On' : 'Off'}</span></label>
    <p className="form-hint" id="ai-switch-reason">{status === 'ready' ? 'Off by default; turn it on to use it.' : 'Unavailable until OpenAI is eligible and connected. It stays Off.'}</p>
    <div className="chip-row ai-actions">
      <button type="button" className="button button--green" disabled={!canConnect} aria-describedby="ai-connect-reason"
        onClick={() => setLabel(maskEmail('chatgpt.person@example.test'))}>Connect OpenAI</button>
      <button type="button" className="button button--paper" disabled={label === null} onClick={disconnect}>Disconnect</button>
    </div>
    <p className="form-hint" id="ai-connect-reason">{canConnect ? 'Synthetic demo link only; nothing is contacted.' : status === 'reconnect' ? 'Your grant was revoked. Disconnect, then connect again and give consent to re-enable.' : eligible ? 'Already connected.' : 'Not eligible yet: hosted ChatGPT plan eligibility for this app is unconfirmed and not activated. Manual recipe entry is unaffected.'}</p>
    {syntheticDemo && <div className="chip-row ai-actions" role="group" aria-label="Synthetic demo controls">
      <button type="button" className="chip" onClick={() => { if (eligible) setOn(false); setEligible((v) => !v) }}>Demo: {eligible ? 'make ineligible' : 'make eligible'}</button>
      <button type="button" className="chip" disabled={label === null} onClick={() => { setRevoked(true); setOn(false) }}>Demo: revoke grant</button>
      <button type="button" className="chip" disabled={!revoked} onClick={() => setRevoked(false)}>Demo: reconnect</button>
    </div>}
  </section>
}
