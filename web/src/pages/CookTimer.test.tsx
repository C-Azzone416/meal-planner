// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PlannerProvider } from '../planner/store'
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
