// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PlannerProvider, usePlanner } from '../planner/store'
import { StepTimer } from './StepTimer'
import { CookPage } from './CookPage'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(new Date('2026-01-05T18:00:00Z')) })
afterEach(() => { cleanup(); vi.useRealTimers() })

// Seed Monday dinner: "roast" 23:00 timer, "broil" 2:00 timer.
function app(accountId = 'account-a') {
  return (
    <MemoryRouter initialEntries={['/cook?day=1']}>
      <PlannerProvider accountId={accountId} storage={null}>
        <Link to="/away">Away</Link><Link to="/cook?day=1">Back</Link>
        <Routes><Route path="/cook" element={<CookPage />} /><Route path="/away" element={<p>away</p>} /></Routes>
      </PlannerProvider>
    </MemoryRouter>
  )
}
const timer = (name: string) => screen.getByRole('group', { name })
const display = (name: string) => within(timer(name)).getByTestId('timer-display').textContent
const press = (name: string, label: string) => fireEvent.click(within(timer(name)).getByRole('button', { name: label }))
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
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
  const audio = vi.fn(() => { throw new Error('blocked') })
  vi.stubGlobal('AudioContext', audio)
  render(app())
  press(BROIL, 'Start')
  press(ROAST, 'Start')
  advance(120_000)
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  expect(display(BROIL)).toBe('0:00')
  expect(within(timer(BROIL)).queryByRole('button', { name: 'Start' })).toBeNull()
  expect(display(ROAST)).toBe('21:00')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
  vi.unstubAllGlobals()
})

test('timer keeps running across navigation and completes while away', () => {
  const view = render(app())
  press(BROIL, 'Start')
  advance(30_000)
  fireEvent.click(screen.getByRole('link', { name: 'Away' }))
  expect(screen.queryByRole('group', { name: BROIL })).toBeNull()
  act(() => { vi.setSystemTime(Date.now() + 200_000) })
  fireEvent.click(screen.getByRole('link', { name: 'Back' }))
  expect(within(timer(BROIL)).getByText('Time’s up')).toBeTruthy()
  view.unmount()
})

test('a paused timer survives navigation; state is isolated per account and cleared on provider unmount', () => {
  const view = render(app())
  press(ROAST, 'Start'); advance(10_000); press(ROAST, 'Pause')
  fireEvent.click(screen.getByRole('link', { name: 'Away' }))
  fireEvent.click(screen.getByRole('link', { name: 'Back' }))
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

test('a new recipe object (edit, refresh, revert) starts every timer fresh; the same object keeps its state', () => {
  const owner = {}
  const a = { id: 'r' }
  const view = (recipe: object) => <StepTimer owner={owner} recipe={recipe} timerKey={JSON.stringify([1, 's'])} seconds={60} />
  const { rerender } = render(view(a))
  press('Step timer 1:00', 'Start'); advance(10_000)
  rerender(view(a))
  expect(display('Step timer 1:00')).toBe('0:50')
  rerender(view({ id: 'r' })) // refreshed object with identical content still resets
  expect(display('Step timer 1:00')).toBe('1:00')
  press('Step timer 1:00', 'Start'); advance(60_000)
  expect(screen.getByText('Time’s up')).toBeTruthy()
  rerender(view({ id: 'r' }))
  expect(screen.queryByText('Time’s up')).toBeNull()
  expect(display('Step timer 1:00')).toBe('1:00')
})

test('tuple keys do not alias ids that contain separators', () => {
  const owner = {}; const recipe = {}
  render(<><StepTimer owner={owner} recipe={recipe} timerKey={JSON.stringify([1, 'a:b'])} seconds={60} /><StepTimer owner={owner} recipe={recipe} timerKey={JSON.stringify([1, 'a', 'b'])} seconds={60} /></>)
  fireEvent.click(screen.getAllByRole('button', { name: 'Start' })[0])
  expect(screen.getAllByRole('button', { name: 'Start' })).toHaveLength(1)
})

function Editor() {
  const { getRecipe, updateRecipe } = usePlanner()
  const set = (timerSeconds: number | null) => {
    const recipe = getRecipe('gochujang-chicken')!
    updateRecipe({ ...recipe, cookTonight: recipe.cookTonight.map((step) => step.id === 'roast' ? { ...step, timerSeconds } : step) })
  }
  return <><button onClick={() => set(null)}>Remove timer</button><button onClick={() => set(1380)}>Save 23:00</button><button onClick={() => set(540)}>Save 9:00</button></>
}

test('real provider flow: start 23:00, edit away and back to 23:00 (and via removed timer) → fresh Ready', () => {
  render(<MemoryRouter initialEntries={['/cook?day=1']}><PlannerProvider accountId="account-a" storage={null}>
    <Editor /><Link to="/away">Away</Link><Link to="/cook?day=1">Back</Link>
    <Routes><Route path="/cook" element={<CookPage />} /><Route path="/away" element={<p>away</p>} /></Routes>
  </PlannerProvider></MemoryRouter>)
  press(ROAST, 'Start'); advance(10_000)
  fireEvent.click(screen.getByRole('link', { name: 'Away' }))
  fireEvent.click(screen.getByRole('link', { name: 'Back' }))
  expect(display(ROAST)).toBe('22:50') // same recipe object: survives navigation
  fireEvent.click(screen.getByRole('button', { name: 'Save 9:00' }))
  expect(display('Step timer 9:00')).toBe('9:00')
  fireEvent.click(screen.getByRole('button', { name: 'Remove timer' }))
  expect(screen.queryByRole('group', { name: ROAST })).toBeNull()
  fireEvent.click(screen.getByRole('link', { name: 'Away' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save 23:00' })) // edited while the Cook page is off screen
  fireEvent.click(screen.getByRole('link', { name: 'Back' }))
  expect(display(ROAST)).toBe('23:00')
  expect(within(timer(ROAST)).getByText('Ready')).toBeTruthy()
})

test('invalid durations render no timer', () => {
  for (const seconds of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { container, unmount } = render(<StepTimer owner={{}} recipe={{}} timerKey="k" seconds={seconds} />)
    expect(container.textContent).toBe('')
    unmount()
  }
})

test('completion tone uses the gesture-created context and a blocked context never hides completion', () => {
  const created: { resume: () => Promise<void>; close: () => Promise<void> }[] = []
  class FakeAudio {
    currentTime = 0; destination = {}
    resume = vi.fn(() => Promise.resolve()); close = vi.fn(() => Promise.resolve())
    createOscillator() { return { connect() {}, start() {}, stop() {} } }
    constructor() { created.push(this) }
  }
  vi.stubGlobal('AudioContext', FakeAudio)
  const view = render(app())
  expect(created).toHaveLength(0)
  press(BROIL, 'Start')
  expect(created).toHaveLength(1)
  advance(120_000)
  expect(created).toHaveLength(1)
  expect(created[0].resume).toHaveBeenCalled()
  view.unmount()
  expect(created[0].close).toHaveBeenCalled()
  vi.unstubAllGlobals()
})
