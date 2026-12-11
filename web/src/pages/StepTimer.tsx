import { useEffect, useReducer, useRef, useState } from 'react'
import { formatTimer } from '../planner/format'

/** Deadline-based state: a running timer stores a wall-clock `endsAt`, never a decrementing tick count. */
export type TimerState = { endsAt: number } | { remainingMs: number }
type TimerStore = Map<string, TimerState>

// Timer state belongs to one signed-in provider lifetime (the scope object), so it survives page
// navigation but never leaks across accounts. Keys are `${day}:${recipeId}:${stepId}`.
const timers = new WeakMap<object, TimerStore>()

export function formatCookTimer(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  if (hours === 0) return formatTimer(seconds)
  return `${hours}:${formatTimer(seconds % 3600).padStart(5, '0')}`
}

function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    const ctx = new Ctx()
    const osc = ctx.createOscillator()
    osc.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.4)
    osc.onended = () => { void ctx.close() }
  } catch { /* sound is best-effort; the visible completion state is the contract */ }
}

export function StepTimer({ scope, timerKey, seconds }: { scope: object; timerKey: string; seconds: number }) {
  const [now, setNow] = useState(() => Date.now())
  const [, bump] = useReducer((n: number) => n + 1, 0)
  const state = timers.get(scope)?.get(timerKey)
  const running = state !== undefined && 'endsAt' in state
  const durationMs = seconds * 1000
  const remainingMs = state === undefined ? durationMs : 'endsAt' in state ? Math.max(0, state.endsAt - now) : state.remainingMs
  const done = running && remainingMs === 0
  const announced = useRef(done)

  useEffect(() => {
    if (!running) return
    const sync = () => setNow(Date.now())
    sync() // resume after navigation/background: recompute from the deadline immediately
    const id = window.setInterval(sync, 250)
    const onVisible = () => { if (!document.hidden) sync() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [running])

  useEffect(() => {
    if (done && !announced.current) beep()
    announced.current = done
  }, [done])

  function set(next: TimerState | null) {
    const store = timers.get(scope) ?? new Map<string, TimerState>()
    if (next === null) store.delete(timerKey)
    else store.set(timerKey, next)
    timers.set(scope, store)
    setNow(Date.now())
    bump()
  }

  const start = () => { set({ endsAt: Date.now() + (state && 'remainingMs' in state ? state.remainingMs : durationMs) }); primeAudio() }
  const pause = () => set({ remainingMs: Math.max(0, remainingMs) })
  const label = formatCookTimer(Math.ceil(remainingMs / 1000))
  const status = done ? 'Time’s up' : running ? 'Running' : state ? 'Paused' : 'Ready'

  return (
    <div className={`cook-timer${done ? ' cook-timer--done' : ''}`} role="group" aria-label={`Step timer ${formatCookTimer(seconds)}`}>
      <em className="timer" data-testid="timer-display">{label}</em>
      <span role="status" className="cook-timer-status">{status}</span>
      {!done && !running && <button type="button" className="button button--green" onClick={start}>{state ? 'Resume' : 'Start'}</button>}
      {running && !done && <button type="button" className="button button--paper" onClick={pause}>Pause</button>}
      {state !== undefined && <button type="button" className="button button--paper" onClick={() => set(null)}>Reset</button>}
    </div>
  )
}

/** Unlock audio inside the Start gesture so the later completion beep is allowed on iOS/Safari. */
function primeAudio() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (Ctx) { const ctx = new Ctx(); void ctx.resume().finally(() => ctx.close()) }
  } catch { /* best-effort */ }
}
