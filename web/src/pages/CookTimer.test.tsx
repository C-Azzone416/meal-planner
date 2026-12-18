// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PlannerProvider, usePlanner } from '../planner/store'
import { createSeedState } from '../planner/seed'
import type { Recipe } from '../planner/types'
import { CookTimers, StepTimer } from './StepTimer'
import { timerKey } from './cookTimers'
import { CookPage } from './CookPage'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(new Date('2026-01-05T18:00:00Z')) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

// Seed Monday dinner: "roast" 23:00 timer, "broil" 2:00 timer.
function app(accountId = 'account-a', externalRecipes?: Recipe[]) {
  return (
    <MemoryRouter initialEntries={['/cook?day=1']}>
      <PlannerProvider accountId={accountId} storage={null} externalRecipes={externalRecipes}>
        <CookTimers>
          <Editor />
          <Link to="/away">Away</Link><Link to="/cook?day=1">Back</Link>
          <Routes><Route path="/cook" element={<CookPage />} /><Route path="/away" element={<p>away</p>} /></Routes>
        </CookTimers>
      </PlannerProvider>
    </MemoryRouter>
  )
}
const timer = (name: string) => screen.getByRole('group', { name })
const display = (name: string) => within(timer(name)).getByTestId('timer-display').textContent
const press = (name: string, label: string) => fireEvent.click(within(timer(name)).getByRole('button', { name: label }))
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const navigate = (name: 'Away' | 'Back') => fireEvent.click(screen.getByRole('link', { name }))
const sound = (name: string) => fireEvent.click(within(timer(name)).getByLabelText('Chime every 15 seconds'))
const stopSound = () => screen.queryByRole('button', { name: 'Stop sound' })
const ROAST = 'Step timer 23:00'
const BROIL = 'Step timer 2:00'

test('shows Start; countdown uses wall-clock time, pause holds, resume continues', () => {
  render(app())
  expect(display(ROAST)).toBe('23:00')
  press(ROAST, 'Start')
  advance(5000)
  expect(display(ROAST)).toBe('22:55')
  press(ROAST, 'Pause')
  advance(60000)
  expect(display(ROAST)).toBe('22:55')
  press(ROAST, 'Resume')
  advance(5000)
  expect(display(ROAST)).toBe('22:50')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0) // controls sit outside the step label
  press(ROAST, 'Reset')
  expect(display(ROAST)).toBe('23:00')
  expect(within(timer(ROAST)).getByRole('button', { name: 'Start' })).toBeTruthy()
})

test('throttled background timers catch up from the deadline on resume', () => {
  render(app())
  press(BROIL, 'Start')
  // The browser froze our interval for 90s: only the clock moved.
  act(() => { vi.setSystemTime(Date.now() + 90_000); document.dispatchEvent(new Event('visibilitychange')) })
  expect(display(BROIL)).toBe('0:30')
})

test('completion is visible, announced, does not touch other timers or steps, and tolerates blocked audio', () => {
  const attempt = vi.fn()
  vi.stubGlobal('AudioContext', class { constructor() { attempt(); throw new Error('blocked') } })
  render(app())
  sound(BROIL)
  press(BROIL, 'Start')
  press(ROAST, 'Start')
  advance(120_000)
  expect(attempt).toHaveBeenCalledTimes(1)
  expect(within(timer(BROIL)).getByText('Time’s up').getAttribute('aria-live')).toBe('polite')
  expect(display(BROIL)).toBe('0:00')
  expect(within(timer(BROIL)).queryByRole('button', { name: 'Start' })).toBeNull()
  expect(display(ROAST)).toBe('21:00')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})

test('timer keeps running across navigation and completes while away', () => {
  const view = render(app())
  press(BROIL, 'Start')
  advance(30_000)
  navigate('Away')
  expect(screen.queryByRole('group', { name: BROIL })).toBeNull()
  act(() => { vi.setSystemTime(Date.now() + 200_000) })
  navigate('Back')
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  view.unmount()
})

test('a paused timer survives navigation; state is isolated per account and cleared on provider unmount', () => {
  const view = render(app())
  press(ROAST, 'Start'); advance(10_000); press(ROAST, 'Pause')
  navigate('Away')
  navigate('Back')
  expect(display(ROAST)).toBe('22:50')
  view.rerender(app('account-b'))
  expect(display(ROAST)).toBe('23:00')
  view.rerender(app('account-a'))
  expect(display(ROAST)).toBe('23:00')
  view.unmount()
  render(app())
  expect(display(ROAST)).toBe('23:00')
})

test('pausing right after a frozen tick uses the real clock, not the last render', () => {
  render(app())
  press(BROIL, 'Start')
  advance(1000)
  vi.setSystemTime(Date.now() + 60_000) // interval frozen for 60s; no tick has rendered it
  press(BROIL, 'Pause')
  expect(display(BROIL)).toBe('0:59')
  expect(within(timer(BROIL)).getByText('Paused')).toBeTruthy()
})

test('pausing after the deadline passed shows completion, never a resumable 0:00', () => {
  render(app())
  press(BROIL, 'Start')
  vi.setSystemTime(Date.now() + 300_000)
  press(BROIL, 'Pause')
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  expect(within(timer(BROIL)).queryByRole('button', { name: 'Resume' })).toBeNull()
})

test('hosted projections after an unrelated save preserve running, paused and finished timers', () => {
  const [a, b] = createSeedState().recipes
  const { rerender } = render(app('account-a', [a]))
  press(ROAST, 'Start')
  press(BROIL, 'Start')
  advance(5_000)
  press(ROAST, 'Pause')
  navigate('Away')
  // HostedPlanner re-projects all records, even those unchanged by the save.
  rerender(app('account-a', structuredClone([a, b])))
  advance(10_000)
  navigate('Back')
  expect(display(ROAST)).toBe('22:55')
  expect(display(BROIL)).toBe('1:45')
  navigate('Away')
  rerender(app('account-a', structuredClone([{ ...a, title: 'Same steps' }, { ...b, title: 'Updated' }])))
  advance(110_000)
  rerender(app('account-a', structuredClone([a, b])))
  navigate('Back')
  expect(within(timer(ROAST)).getByText('Paused')).toBeTruthy()
  expect(display(ROAST)).toBe('22:55')
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
})

test('rewriting one instruction while away invalidates only that step even after restoring its text', () => {
  const [a] = createSeedState().recipes
  const { rerender } = render(app('account-a', [a]))
  press(ROAST, 'Start')
  press(BROIL, 'Start')
  advance(10_000)
  navigate('Away')
  const changed = structuredClone(a)
  changed.cookTonight[0].text = 'A different cooking instruction'
  rerender(app('account-a', [changed]))
  rerender(app('account-a', [a]))
  navigate('Back')
  expect(display(ROAST)).toBe('23:00')
  expect(display(BROIL)).toBe('1:50')
})

test('tuple keys do not alias ids that contain separators', () => {
  const step = { text: 'Wait', timerSeconds: 60 }
  expect(timerKey('r:a', { ...step, id: 'b' })).not.toBe(timerKey('r', { ...step, id: 'a:b' }))
})

function Editor() {
  const { getRecipe, updateRecipe, resetPreviewData, setServings, proposeSurprise, cancelProposal, moveNight } = usePlanner()
  const set = (timerSeconds: number | null) => {
    const recipe = getRecipe('gochujang-chicken')!
    updateRecipe({ ...recipe, cookTonight: recipe.cookTonight.map((step) => step.id === 'roast' ? { ...step, timerSeconds } : step) })
  }
  return <>
    <button onClick={resetPreviewData}>Reset session</button>
    <button onClick={() => set(null)}>Remove timer</button>
    <button onClick={() => set(1380)}>Save 23:00</button>
    <button onClick={() => set(540)}>Save 9:00</button>
    <button onClick={() => setServings(1, 6)}>Change servings</button>
    <button onClick={() => proposeSurprise(1, () => 0.5)}>Propose alternative</button>
    <button onClick={cancelProposal}>Cancel proposal</button>
    <button onClick={() => moveNight(1, 2)}>Move dinner</button>
    <Link to="/cook?day=2">Cook on Tuesday</Link>
  </>
}

test('a running timer and its chime follow a dinner moved to another day', () => {
  const audio = mockAudio()
  render(app())
  sound(BROIL)
  press(BROIL, 'Start')
  navigate('Away')
  advance(10_000)
  fireEvent.click(screen.getByRole('button', { name: 'Move dinner' }))
  fireEvent.click(screen.getByRole('link', { name: 'Cook on Tuesday' }))
  expect(display(BROIL)).toBe('1:50')
  advance(110_000)
  expect(audio.tone).toHaveBeenCalledTimes(1)
})

test('changing servings and cancelling a proposed meal keep the original deadline', () => {
  render(app())
  press(ROAST, 'Start')
  navigate('Away')
  advance(10_000)
  for (const name of ['Change servings', 'Propose alternative', 'Cancel proposal']) {
    fireEvent.click(screen.getByRole('button', { name }))
  }
  navigate('Back')
  expect(display(ROAST)).toBe('22:50')
})

test('real provider flow: start 23:00, edit away and back to 23:00 (and via removed timer) → fresh Ready', () => {
  render(app())
  press(ROAST, 'Start'); advance(10_000)
  navigate('Away')
  navigate('Back')
  expect(display(ROAST)).toBe('22:50') // same recipe object: survives navigation
  fireEvent.click(screen.getByRole('button', { name: 'Save 9:00' }))
  expect(display('Step timer 9:00')).toBe('9:00')
  fireEvent.click(screen.getByRole('button', { name: 'Remove timer' }))
  expect(screen.queryByRole('group', { name: ROAST })).toBeNull()
  navigate('Away')
  fireEvent.click(screen.getByRole('button', { name: 'Save 23:00' })) // edited while the Cook page is off screen
  navigate('Back')
  expect(display(ROAST)).toBe('23:00')
  expect(within(timer(ROAST)).getByText('Ready')).toBeTruthy()
})

test('invalid durations render no timer', () => {
  for (const seconds of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { container, unmount } = render(<StepTimer id="k" seconds={seconds} />)
    expect(container.textContent).toBe('')
    unmount()
  }
})

function mockAudio() {
  const created = vi.fn()
  const context = { state: 'running', onstatechange: null as (() => void) | null }
  const close = vi.fn(() => Promise.resolve())
  const tone = vi.fn()
  vi.stubGlobal('AudioContext', class {
    constructor() { created() }
    get state() { return context.state }
    get onstatechange() { return context.onstatechange }
    set onstatechange(handler: (() => void) | null) { context.onstatechange = handler }
    currentTime = 0
    destination = {}
    resume = () => Promise.resolve()
    close = close
    createOscillator() { return { connect() {}, start: tone, stop() {} } }
  })
  return { created, close, tone, context }
}

test('a suspended audio clock resumes with one tone, then a full 15 seconds until the next', () => {
  const { context, tone } = mockAudio()
  render(app())
  sound(BROIL)
  press(BROIL, 'Start')
  context.state = 'suspended'
  advance(149_000)
  expect(tone).not.toHaveBeenCalled()
  context.state = 'running'
  context.onstatechange?.()
  expect(tone).toHaveBeenCalledTimes(1)
  advance(14_999)
  expect(tone).toHaveBeenCalledTimes(1)
  advance(1)
  expect(tone).toHaveBeenCalledTimes(2)
})

test('muted completion stays visible and stops all countdown work after staggered deadlines', () => {
  const audio = mockAudio()
  render(app())
  const idle = vi.getTimerCount()
  press(BROIL, 'Start')
  press(ROAST, 'Start')
  advance(120_000)
  expect(vi.getTimerCount()).toBeGreaterThan(idle)
  expect(display(ROAST)).toBe('21:00')
  advance(1_260_000)
  expect(screen.getAllByText('Time’s up')).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(idle)
  expect(stopSound()).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull() // a muted completion has no off-route alert
  expect(audio.created).not.toHaveBeenCalled()
})

test('an off-route chime completion is announced as an alert with its Stop control, and the alert leaves when stopped', () => {
  mockAudio()
  render(app())
  sound(BROIL)
  press(BROIL, 'Start')
  navigate('Away')
  expect(screen.getByText('away')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull() // still running: nothing to announce yet
  advance(120_000)
  const alert = screen.getByRole('alert')
  expect(within(alert).getByText('Cook timer finished')).toBeTruthy()
  expect(screen.getByText('away')).toBeTruthy() // announced while the cook is still off route
  fireEvent.click(within(alert).getByRole('button', { name: 'Stop sound' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

test.each([true, false])('a chime survives navigation and saves (return before expiry = %s)', (early) => {
  const audio = mockAudio()
  const [a, b] = createSeedState().recipes
  const { rerender } = render(app('account-a', [a]))
  sound(BROIL)
  expect(audio.created).not.toHaveBeenCalled()
  press(BROIL, 'Start')
  expect(audio.created).toHaveBeenCalledTimes(1)
  navigate('Away')
  rerender(app('account-a', structuredClone([a, b])))
  advance(10_000)
  if (early) navigate('Back')
  expect(audio.close).not.toHaveBeenCalled()
  advance(110_000)
  expect(audio.tone).toHaveBeenCalledTimes(1)
  expect(stopSound()).toBeTruthy()
  if (!early) navigate('Back')
  expect(audio.created).toHaveBeenCalledTimes(1)
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  advance(14_999)
  expect(audio.tone).toHaveBeenCalledTimes(1)
  advance(1)
  expect(audio.tone).toHaveBeenCalledTimes(2)
  navigate('Away')
  fireEvent.click(stopSound()!)
  expect(audio.close).toHaveBeenCalledTimes(1)
  navigate('Back')
  advance(30_000)
  expect(stopSound()).toBeNull()
  expect(audio.tone).toHaveBeenCalledTimes(2)
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})

test('a suspended clock catches up off route once, without duplicate tones on pageshow or focus', () => {
  const audio = mockAudio()
  render(app())
  press(BROIL, 'Start')
  sound(BROIL)
  navigate('Away')
  act(() => {
    vi.setSystemTime(Date.now() + 180_000)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('pageshow'))
  })
  expect(audio.tone).toHaveBeenCalledTimes(1)
  navigate('Back')
  expect(display(BROIL)).toBe('0:00')
  press(BROIL, 'Reset')
  advance(30_000)
  expect(audio.tone).toHaveBeenCalledTimes(1)
  expect(stopSound()).toBeNull()
})

test.each(['edit', 'reset', 'switch', 'sign out'])('active alerts are cancelled on %s', (action) => {
  const audio = mockAudio()
  const view = render(app())
  sound(ROAST)
  press(ROAST, 'Start')
  navigate('Away')
  advance(1_380_000)
  expect(audio.tone).toHaveBeenCalledTimes(1)
  if (action === 'edit') fireEvent.click(screen.getByRole('button', { name: 'Remove timer' }))
  if (action === 'reset') fireEvent.click(screen.getByRole('button', { name: 'Reset session' }))
  if (action === 'switch') view.rerender(app('account-b'))
  if (action === 'sign out') view.unmount()
  advance(30_000)
  expect(stopSound()).toBeNull()
  expect(audio.tone).toHaveBeenCalledTimes(1)
  expect(audio.close).toHaveBeenCalledTimes(1)
})
