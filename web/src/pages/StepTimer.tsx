import { useEffect, useReducer, useRef, useState } from 'react'
import { formatTimer } from '../planner/format'

/** Deadline-based state: a running timer stores a wall-clock `endsAt`, never a decrementing tick count. */
export type TimerState = { endsAt: number } | { remainingMs: number }
type TimerStore = Map<string, { seconds: number; state: TimerState }>

// Timer state belongs to one signed-in provider lifetime (the scope object), so it survives page
// navigation but never leaks across accounts. Callers pass an unambiguous JSON tuple key; an entry only applies to the duration it was started with.
const timers = new WeakMap<object, TimerStore>()

export function formatCookTimer(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  if (hours === 0) return formatTimer(seconds)
  return `${hours}:${formatTimer(seconds % 3600).padStart(5, '0')}`
}

type AudioCtor = typeof AudioContext
function audioCtor(): AudioCtor | undefined {
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext
}

/** Best-effort completion tone on a context created inside the Start gesture. Never required for completion. */
function beep(ctx: AudioContext) {
  try {
    void ctx.resume()
    const osc = ctx.createOscillator()
    osc.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.4)
  } catch { /* the visible completion state is the contract */ }
}

export function StepTimer({ scope, timerKey: baseKey, seconds }: { scope: object; timerKey: string; seconds: number }) {
  const timerKey = baseKey
  const valid = Number.isFinite(seconds) && seconds > 0
  const [now, setNow] = useState(() => Date.now())
  const [, bump] = useReducer((n: number) => n + 1, 0)
  // The duration is part of the identity: after an edit the step starts fresh, and the stale entry is evicted
  // so a later edit back to the old length (6→9→6) cannot revive it.
  const entry = timers.get(scope)?.get(timerKey)
  const state = entry?.seconds === seconds ? entry.state : undefined
  const stale = entry !== undefined && entry.seconds !== seconds
  const running = state !== undefined && 'endsAt' in state
  const durationMs = seconds * 1000
  const remainingMs = state === undefined ? durationMs : 'endsAt' in state ? Math.max(0, state.endsAt - now) : state.remainingMs
  const done = running && remainingMs === 0
  const announced = useRef(done)
  const audio = useRef<AudioContext | null>(null)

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
    if (done && !announced.current && audio.current) beep(audio.current)
    announced.current = done
  }, [done])

  useEffect(() => { if (stale) timers.get(scope)?.delete(timerKey) }, [stale, scope, timerKey])

  useEffect(() => () => { void audio.current?.close().catch(() => {}); audio.current = null }, [])

  function set(next: TimerState | null) {
    const store = timers.get(scope) ?? new Map() as TimerStore
    if (next === null) store.delete(timerKey)
    else store.set(timerKey, { seconds, state: next })
    timers.set(scope, store)
    setNow(Date.now())
    bump()
  }

  const start = () => {
    // Created inside the user gesture so a later completion tone is permitted where the browser supports it.
    if (!audio.current) { try { const Ctx = audioCtor(); if (Ctx) audio.current = new Ctx() } catch { /* best-effort */ } }
    set({ endsAt: Date.now() + (state && 'remainingMs' in state ? state.remainingMs : durationMs) })
  }
  const pause = () => {
    // Use the clock at the moment of the click, not the last rendered tick (which may have been throttled).
    const left = state && 'endsAt' in state ? state.endsAt - Date.now() : 0
    if (left <= 0) set(state ?? null) // already finished: show completion rather than a paused 0:00
    else set({ remainingMs: left })
  }
  const label = formatCookTimer(Math.ceil(remainingMs / 1000))
  const status = done ? 'Time’s up' : running ? 'Running' : state ? 'Paused' : 'Ready'

  if (!valid) return null
  return (
    <div className={`cook-timer${done ? ' cook-timer--done' : ''}`} role="group" aria-label={`Step timer ${formatCookTimer(seconds)}`}>
      <em className="timer" data-testid="timer-display">{label}</em>
      <span aria-live="polite" className="cook-timer-status">{status}</span>
      {!done && !running && <button type="button" className="button button--green" onClick={start}>{state ? 'Resume' : 'Start'}</button>}
      {running && !done && <button type="button" className="button button--paper" onClick={pause}>Pause</button>}
      {state !== undefined && <button type="button" className="button button--paper" onClick={() => set(null)}>Reset</button>}
    </div>
  )
}
