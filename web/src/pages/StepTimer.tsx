import { createContext, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { formatTimer } from '../planner/format'
import { usePlanner } from '../planner/store'
import { createCookTimers, timerKey } from './cookTimers'

type Clock = ReturnType<typeof createCookTimers>
const Context = createContext<Clock | null>(null)

export function CookTimers({ children }: { children: ReactNode }) {
  const { cookProgressScope, getRecipe, plan } = usePlanner()
  const location = useLocation()
  const [clock] = useState(createCookTimers)
  const timers = useSyncExternalStore(clock.subscribe, clock.snapshot)
  const running = [...timers.values()].some(timer => timer.status === 'running')
  const sounding = [...timers.values()].some(timer => timer.status === 'done' && timer.sound)

  // Resetting preview data replaces the scope without unmounting the planner.
  useLayoutEffect(() => clock.clear, [clock, cookProgressScope])
  useLayoutEffect(() => {
    if (!clock.snapshot().size) return
    const keys = new Set<string>()
    for (const { recipeId } of plan.nights) {
      if (!recipeId) continue
      const recipe = getRecipe(recipeId)
      for (const step of recipe?.cookTonight ?? []) {
        if (step.timerSeconds) keys.add(timerKey(recipeId, step))
      }
    }
    clock.reconcile(keys)
  }, [clock, getRecipe, plan, location])

  useEffect(() => {
    if (!running) return
    document.addEventListener('visibilitychange', clock.sync)
    window.addEventListener('focus', clock.sync)
    window.addEventListener('pageshow', clock.sync)
    return () => {
      document.removeEventListener('visibilitychange', clock.sync)
      window.removeEventListener('focus', clock.sync)
      window.removeEventListener('pageshow', clock.sync)
    }
  }, [clock, running])

  return <Context.Provider value={clock}>
    {children}
    {sounding && <div className="cook-alert" role="alert">
      <strong>Cook timer finished</strong>
      <button className="button button--dark" type="button" onClick={clock.stopSound}>Stop sound</button>
    </div>}
  </Context.Provider>
}

function formatCookTimer(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  if (hours === 0) return formatTimer(seconds)
  return `${hours}:${formatTimer(seconds % 3600).padStart(5, '0')}`
}

export function StepTimer({ id, seconds }: { id: string; seconds: number }) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return <TimerControls key={id} id={id} seconds={seconds} />
}

function TimerControls({ id, seconds }: { id: string; seconds: number }) {
  const clock = useContext(Context)
  if (!clock) throw new Error('StepTimer requires CookTimers')
  const timer = useSyncExternalStore(clock.subscribe, clock.snapshot).get(id)
  const endsAt = timer?.status === 'running' ? timer.endsAt : null
  const [now, setNow] = useState(() => Date.now())
  useLayoutEffect(() => {
    if (endsAt === null) return
    const sync = () => setNow(Date.now())
    sync()
    const id = window.setInterval(sync, 250)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [endsAt])

  const done = timer?.status === 'done'
  const remainingMs = done ? 0 : endsAt !== null ? Math.max(0, endsAt - now)
    : timer?.status === 'paused' ? timer.remainingMs : seconds * 1000
  const status = done ? 'Time’s up' : endsAt !== null ? 'Running' : timer?.status === 'paused' ? 'Paused' : 'Ready'

  return (
    <div className={`cook-timer${done ? ' cook-timer--done' : ''}`} role="group" aria-label={`Step timer ${formatCookTimer(seconds)}`}>
      <em className="timer" data-testid="timer-display">{formatCookTimer(Math.ceil(remainingMs / 1000))}</em>
      <span aria-live="polite" className="cook-timer-status">{status}</span>
      {!done && <button type="button" className={`button ${endsAt === null ? 'button--green' : 'button--paper'}`}
        onClick={() => endsAt === null ? clock.start(id, seconds) : clock.pause(id)}>
        {endsAt !== null ? 'Pause' : timer?.status === 'paused' ? 'Resume' : 'Start'}
      </button>}
      {timer && timer.status !== 'ready' && <button type="button" className="button button--paper" onClick={() => clock.reset(id)}>Reset</button>}
      {!done && <label className="cook-sound">
        <input type="checkbox" checked={timer?.sound ?? false} onChange={event => clock.setSound(id, event.target.checked)} />
        Chime every 15 seconds
      </label>}
    </div>
  )
}
