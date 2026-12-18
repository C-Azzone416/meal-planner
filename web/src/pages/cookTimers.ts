import type { CookStep } from '../planner/types'

// Keep identity stable across saves of other steps and fresh list projections.
// The provider prunes absent keys even while Cook is off screen, so restoring
// a removed or edited step cannot resurrect its old countdown.
// A recipe occupies at most one night. Its timer follows a move within the plan.
export function timerKey(recipeId: string, step: CookStep) {
  return JSON.stringify([recipeId, step.id, step.text.trim(), step.timerSeconds])
}

type Timer = { sound: boolean } & (
  | { status: 'ready' | 'done' }
  | { status: 'running'; endsAt: number }
  | { status: 'paused'; remainingMs: number }
)

const ready: Timer = { status: 'ready', sound: false }
const repeatMs = 15_000

/** One transient clock and one shared chime per signed-in planner lifetime. */
export function createCookTimers() {
  const timers = new Map<string, Timer>()
  let snapshot: ReadonlyMap<string, Timer> = new Map()
  const listeners = new Set<() => void>()
  let wake: number | undefined
  let repeat: number | undefined
  let audio: AudioContext | undefined

  function enableAudio() {
    try {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Ctor && !audio) audio = new Ctor()
      void audio?.resume().catch(() => {})
    } catch { /* Completion stays visible if browser policy blocks audio. */ }
  }

  function chime() {
    if (!audio) return
    try {
      // A sleeping device can suspend Web Audio independently of JavaScript.
      // Never queue a burst of missed chimes against a frozen audio clock.
      if (audio.state && audio.state !== 'running') {
        if (!audio.onstatechange) {
          audio.onstatechange = () => {
            if (audio?.state !== 'running') return
            audio.onstatechange = null
            if (repeat !== undefined) beginAlert()
          }
          void audio.resume().catch(() => {})
        }
        return
      }
      const tone = audio.createOscillator()
      tone.connect(audio.destination)
      tone.start()
      tone.stop(audio.currentTime + 0.4)
    } catch { /* The user can still silence or reset the alert. */ }
  }

  function beginAlert() {
    window.clearInterval(repeat)
    repeat = window.setInterval(chime, repeatMs)
    chime()
  }

  function closeAudio() {
    window.clearInterval(repeat)
    repeat = undefined
    if (audio) audio.onstatechange = null
    try { void audio?.close().catch(() => {}) } catch { /* Already closed. */ }
    audio = undefined
  }

  // Recompute deadlines on wake, including after a suspended tab or a late Pause.
  // The only repeating work after expiry is the explicitly requested chime.
  function refresh(changed: boolean) {
    const now = Date.now()
    let earliest = Infinity
    let sounding = false
    let needsAudio = false
    for (const [key, timer] of timers) {
      if (timer.status === 'running') {
        if (timer.endsAt <= now) {
          timers.set(key, { status: 'done', sound: timer.sound })
          changed = true
        } else {
          earliest = Math.min(earliest, timer.endsAt)
        }
      }
      const current = timers.get(key)!
      if (current.sound && current.status !== 'ready') needsAudio = true
      if (current.sound && current.status === 'done') sounding = true
    }

    window.clearTimeout(wake)
    wake = earliest < Infinity ? window.setTimeout(sync, earliest - now) : undefined
    if (!needsAudio) closeAudio()
    else if (!sounding) {
      window.clearInterval(repeat)
      repeat = undefined
      if (audio) audio.onstatechange = null
    } else if (audio && repeat === undefined) {
      beginAlert()
    }
    if (changed) {
      snapshot = new Map(timers)
      listeners.forEach(listener => listener())
    }
  }

  function sync() {
    refresh(false)
  }

  function update(key: string, timer: Timer) {
    if (timer.status === 'ready' && !timer.sound) timers.delete(key)
    else timers.set(key, timer)
    refresh(true)
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start(key: string, seconds: number) {
      const timer = timers.get(key) ?? ready
      if (timer.status !== 'ready' && timer.status !== 'paused') return
      if (timer.sound) enableAudio()
      const duration = timer.status === 'paused' ? timer.remainingMs : seconds * 1000
      update(key, { status: 'running', sound: timer.sound, endsAt: Date.now() + duration })
    },
    pause(key: string) {
      const timer = timers.get(key)
      if (timer?.status !== 'running') return
      const remainingMs = timer.endsAt - Date.now()
      if (remainingMs <= 0) sync()
      else update(key, { status: 'paused', remainingMs, sound: timer.sound })
    },
    reset(key: string) { update(key, ready) },
    setSound(key: string, sound: boolean) {
      const timer = timers.get(key) ?? ready
      if (sound && timer.status !== 'ready') enableAudio()
      update(key, { ...timer, sound })
    },
    stopSound() {
      for (const [key, timer] of timers) {
        if (timer.status === 'done' && timer.sound) timers.set(key, { ...timer, sound: false })
      }
      refresh(true)
    },
    reconcile(keys: Set<string>) {
      let removed = false
      for (const key of timers.keys()) {
        if (!keys.has(key)) {
          timers.delete(key)
          removed = true
        }
      }
      refresh(removed)
    },
    sync,
    clear() {
      if (!timers.size) return
      timers.clear()
      refresh(true)
    },
  }
}
