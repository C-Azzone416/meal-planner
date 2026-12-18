// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { PlannerProvider, usePlanner } from '../planner/store'
import { createSeedState } from '../planner/seed'
import { serialize } from '../planner/persist'
import '../styles/app.css'
import { CookTimers } from './StepTimer'
import { CookPage } from './CookPage'
import { WeekPage } from './WeekPage'

const chicken = 'Sheet-pan gochujang chicken & broccoli'
const chili = 'Slow-cooker bean & sweet potato chili'
const salmon = 'Seared salmon, lemon-herb orzo'

function renderPlanner(path = '/week', extraNavigation?: ReactNode) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PlannerProvider storage={null} random={() => 0.25}>
        {extraNavigation}
        <CookTimers><Routes>
          <Route path="/week" element={<WeekPage />} />
          <Route path="/cook" element={<CookPage />} />
        </Routes></CookTimers>
      </PlannerProvider>
    </MemoryRouter>,
  )
}

function MoveThursdayDinner() {
  const { moveNight } = usePlanner()
  return <button type="button" onClick={() => moveNight(4, 3)}>Swap Thursday and Wednesday</button>
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}

function night(day: string) {
  return screen.getByRole('button', { name: day })
}

function openNight(day: string) {
  click(day)
  click('Make open')
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('shows the empty week and fills the three preferred nights', () => {
  renderPlanner()
  for (const day of ['Monday', 'Wednesday', 'Thursday']) openNight(day)

  expect(screen.getByRole('heading', { name: 'No dinners yet' })).toBeTruthy()
  click('Plan my week')

  expect(screen.getAllByRole('article')).toHaveLength(3)
  for (const day of ['Monday', 'Wednesday', 'Thursday']) {
    expect(night(day).textContent).toContain('planned')
  }
  expect(night('Tuesday').textContent).toContain('open')
})

test('fills only open nights and preserves a pinned dinner and a skipped night', () => {
  renderPlanner()
  const surprise = screen.getByRole<HTMLButtonElement>('button', { name: 'Surprise me' })
  expect(surprise.disabled).toBe(true)
  expect(screen.getByText('Pick a night first')).toBeTruthy()

  click('Monday')
  click('Pin dinner')
  expect(screen.getByText(/Monday is pinned/)).toBeTruthy()
  expect(surprise.disabled).toBe(true)

  click('Wednesday')
  click('Skip night')
  expect(screen.getByText(/Wednesday is skipped/)).toBeTruthy()
  expect(surprise.disabled).toBe(true)
  openNight('Thursday')
  click('Plan my week')

  expect(screen.getAllByRole('article')).toHaveLength(3)
  expect(night('Monday').textContent).toContain(chicken)
  expect(night('Monday').textContent).toContain('Serves 4')
  expect(screen.getByRole('button', { name: 'Pin Monday dinner', pressed: true })).toBeTruthy()
  expect(night('Wednesday').textContent).toContain('skipped')
  expect(night('Tuesday').textContent).toContain('planned')
  expect(night('Thursday').textContent).toContain('planned')
})

test('announces that the week is full', () => {
  renderPlanner()
  click('Plan my week')
  const status = screen.getAllByRole('status').find((element) => element.textContent?.includes('already has 3 dinners'))
  expect(status?.textContent).toBe('Your week already has 3 dinners. Use Surprise me on a night to swap one.')
  expect(screen.getAllByRole('article')).toHaveLength(3)
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test('offers another surprise and changes a dinner only when kept', () => {
  renderPlanner()
  click('Monday')
  click('Surprise me')
  const first = screen.getByText('Try:').textContent
  expect(night('Monday').textContent).toContain(chicken)

  click('Try another')
  const suggestion = screen.getByText('Try:')
  expect(suggestion.textContent).not.toBe(first)
  expect(night('Monday').textContent).toContain(chicken)

  const title = suggestion.textContent?.replace(/^Try: /, '')
  expect(title).toBeTruthy()
  click('Keep it')

  expect(night('Monday').textContent).toContain(title)
  expect(screen.queryByText('Try:')).toBeNull()
})

test('cancelling a suggestion leaves the open night open', () => {
  renderPlanner()
  click('Tuesday')
  click('Surprise me')
  expect(screen.getByText('Try:')).toBeTruthy()
  expect(night('Tuesday').textContent).toContain('open')

  click('Cancel')
  expect(screen.queryByText('Try:')).toBeNull()
  expect(night('Tuesday').textContent).toContain('open')
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test('swaps dinners, carries a pin, and restores the original nights with Undo', () => {
  renderPlanner()
  click('Monday')
  click('Pin dinner')
  fireEvent.change(screen.getByLabelText('Move to another night'), { target: { value: '3' } })
  click('Swap nights')

  expect(night('Monday').textContent).toContain(chili)
  expect(night('Wednesday').textContent).toContain(chicken)
  expect(screen.getByRole('button', { name: 'Pin Wednesday dinner', pressed: true })).toBeTruthy()
  expect(screen.getByText('Swapped Monday and Wednesday')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Undo' }).tabIndex).toBe(0)
  click('Undo')

  expect(night('Monday').textContent).toContain(chicken)
  expect(night('Wednesday').textContent).toContain(chili)
  expect(screen.getByRole('button', { name: 'Pin Monday dinner', pressed: true })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test('explains skipped move targets and shows prep timing after a valid move', () => {
  renderPlanner()
  click('Saturday')
  click('Skip night')
  click('Monday')
  const destination = screen.getByLabelText('Move to another night')
  fireEvent.change(destination, { target: { value: '6' } })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move dinner' }).disabled).toBe(true)
  expect(screen.getByText('Saturday is skipped — make it open first.')).toBeTruthy()

  fireEvent.change(destination, { target: { value: '5' } })
  click('Move dinner')
  expect(night('Friday').textContent).toContain(chicken)
  expect(screen.getByText('Marinade keeps 1 day — prep it Thursday instead')).toBeTruthy()
  expect(screen.getByRole('progressbar', { name: 'Prep tasks done' }).getAttribute('value')).toBe('2')
})

test('restarts the ten-second undo window on each serving change', () => {
  vi.useFakeTimers()
  renderPlanner()
  click('Monday')
  click('Increase servings')
  act(() => vi.advanceTimersByTime(9000))
  click('Increase servings')
  expect(night('Monday').textContent).toContain('Serves 6')

  act(() => vi.advanceTimersByTime(9999))
  expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test('keeps Undo before the night controls and pauses its countdown for hover and focus', () => {
  vi.useFakeTimers()
  renderPlanner()
  click('Monday')
  click('Increase servings')
  const undo = screen.getByRole('button', { name: 'Undo' })

  expect(undo.compareDocumentPosition(night('Monday')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  act(() => vi.advanceTimersByTime(2000))
  fireEvent.mouseEnter(undo)
  act(() => vi.advanceTimersByTime(12000))
  expect(screen.getByRole('button', { name: 'Undo' })).toBe(undo)

  act(() => undo.focus())
  fireEvent.mouseLeave(undo)
  act(() => vi.advanceTimersByTime(12000))
  expect(screen.getByRole('button', { name: 'Undo' })).toBe(undo)

  act(() => night('Monday').focus())
  act(() => vi.advanceTimersByTime(7999))
  expect(screen.getByRole('button', { name: 'Undo' })).toBe(undo)
  act(() => vi.advanceTimersByTime(1))
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

test.each([9999, 10_000])('honors the original Undo deadline when returning to Week at %i ms', (elapsedMs) => {
  vi.useFakeTimers()
  renderPlanner()
  click('Thursday')
  click('Increase servings')
  act(() => vi.advanceTimersByTime(2000))
  fireEvent.click(screen.getByRole('link', { name: 'Cook tonight →', description: 'Thursday' }))

  act(() => vi.advanceTimersByTime(elapsedMs - 2000))
  fireEvent.click(screen.getByRole('link', { name: '‹ This week' }))

  if (elapsedMs === 9999) {
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
    act(() => vi.advanceTimersByTime(1))
  }
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(night('Thursday').textContent).toContain('Serves 5')
})

test('opens Cook for the requested night with scaled ingredients and display timers', () => {
  renderPlanner()
  click('Thursday')
  click('Increase servings')
  fireEvent.click(screen.getByRole('link', { name: 'Cook tonight →', description: 'Thursday' }))

  expect(screen.getByRole('heading', { level: 1, name: salmon })).toBe(document.activeElement)
  expect(screen.getByText('Thursday · Serves 5')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Prep tonight' })).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Cook tonight' })).toBeTruthy()
  expect(screen.getByText('2½ lb')).toBeTruthy()
  expect(screen.getByText('1½ cups')).toBeTruthy()
  expect(screen.getByRole('group', { name: 'Step timer 9:00' })).toBeTruthy()
})

test('rounds scaled cans to the nearest whole amount and displays long timers in hours', () => {
  renderPlanner()
  click('Wednesday')
  click('Increase servings')
  fireEvent.click(screen.getByRole('link', { name: 'Cook tonight →', description: 'Wednesday' }))

  expect(screen.getByText('2 cans')).toBeTruthy()
  expect(screen.getByRole('group', { name: 'Step timer 6:00:00' })).toBeTruthy()
})

test('checks and advances Cook steps and preserves separate checklists when switching nights', () => {
  renderPlanner('/cook?day=4', (
    <>
      <Link to="/cook?day=3">View Wednesday</Link>
      <Link to="/cook?day=4">View Thursday</Link>
      <MoveThursdayDinner />
    </>
  ))
  const prepName = /Halve the tomatoes and zest a lemon/
  const orzoName = /Add the orzo to the boiling water/
  const checkbox = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name })

  expect(checkbox(prepName).checked).toBe(false)
  click('Done — next step')
  expect(checkbox(prepName).checked).toBe(true)

  fireEvent.click(checkbox(orzoName))
  expect(checkbox(orzoName).checked).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('Pat the salmon dry and season it')
  click('Done — next step')
  expect(screen.getByRole('status').textContent).toContain('Sear salmon skin-side down')

  fireEvent.click(screen.getByRole('link', { name: 'View Wednesday' }))
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
  for (const step of screen.getAllByRole('checkbox')) fireEvent.click(step)
  expect(screen.getByRole('status').textContent).toBe('All steps done')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Done — next step' }).disabled).toBe(true)

  fireEvent.click(screen.getByRole('link', { name: 'View Thursday' }))
  expect(checkbox(prepName).checked).toBe(true)
  expect(checkbox(orzoName).checked).toBe(true)
  fireEvent.click(checkbox(orzoName))
  expect(checkbox(orzoName).checked).toBe(false)
  expect(screen.getByRole('status').textContent).toContain('Add the orzo')

  click('Swap Thursday and Wednesday')
  fireEvent.click(screen.getByRole('link', { name: 'View Wednesday' }))
  expect(checkbox(prepName).checked).toBe(false)
})

test('keeps a completed Cook step when leaving Cook and returning to the same dinner', () => {
  renderPlanner('/cook?day=1')
  const stepName = /Spread chicken, onion and broccoli on a sheet pan/
  const step = () => screen.getByRole<HTMLInputElement>('checkbox', { name: stepName })
  expect(step().checked).toBe(false)
  fireEvent.click(step())

  fireEvent.click(screen.getByRole('link', { name: '‹ This week' }))
  click('Monday')
  fireEvent.click(screen.getByRole('link', { name: 'Cook tonight →', description: 'Monday' }))

  expect(step().checked).toBe(true)
  fireEvent.click(step())
})

test('shows the cook empty state for an explicitly requested open night', () => {
  renderPlanner('/cook?day=2')
  expect(screen.getByRole('heading', { name: 'Nothing to cook tonight' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'This week →' }).getAttribute('href')).toBe('/week')
})

test('defaults Cook to today or the first planned dinner', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 10, 4, 12))
  const first = renderPlanner('/cook')
  expect(screen.getByRole('heading', { level: 1, name: chili })).toBeTruthy()
  first.unmount()

  vi.setSystemTime(new Date(2026, 10, 6, 12))
  renderPlanner('/cook')
  expect(screen.getByRole('heading', { level: 1, name: 'Cook Monday’s dinner' })).toBeTruthy()
  expect(screen.getByRole('heading', { level: 2, name: chicken })).toBeTruthy()
})


test.each(['new', 'edit', 'by-id'])('Week opens legacy reserved recipe id %s through its safe route', (id) => {
  const state = createSeedState()
  const recipe = state.recipes.find((item) => item.id === state.plan.nights[1].recipeId)!
  recipe.id = id
  state.plan.nights[1].recipeId = id
  const storage = { getItem: () => serialize(state), setItem: () => {}, removeItem: () => {} }
  render(<MemoryRouter><PlannerProvider storage={storage}><WeekPage /></PlannerProvider></MemoryRouter>)
  click('Monday')
  expect(screen.getByRole('link', { name: `${recipe.title} →` }).getAttribute('href')).toBe(`/recipes/by-id/${id}`)
})


function ResetCookPlanner() {
  const { resetPreviewData } = usePlanner()
  return <button onClick={resetPreviewData}>Reset cook test data</button>
}

test('Cook progress clears immediately when the same browser switches accounts', () => {
  const app = (accountId: string) => (
    <MemoryRouter initialEntries={['/cook?day=1']}>
      <PlannerProvider accountId={accountId} storage={null}><CookTimers><CookPage /></CookTimers></PlannerProvider>
    </MemoryRouter>
  )
  const view = render(app('account-a'))
  click('Done — next step')
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1)
  view.rerender(app('account-b'))
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
  view.rerender(app('account-a'))
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})

test('Cook progress clears on logout/provider unmount and a later login', () => {
  const first = renderPlanner('/cook?day=1')
  click('Done — next step')
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1)
  first.unmount()
  renderPlanner('/cook?day=1')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})

test('reset data clears Cook progress immediately and after route navigation', () => {
  renderPlanner('/cook?day=1', <ResetCookPlanner />)
  click('Done — next step')
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1)
  click('Reset cook test data')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
  fireEvent.click(screen.getByRole('link', { name: '‹ This week' }))
  click('Monday')
  fireEvent.click(screen.getByRole('link', { name: 'Cook tonight →', description: 'Monday' }))
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})


function cardMagnet(day: string) {
  const card = screen.getAllByRole('article').find(element => element.querySelector('.rust-script')?.textContent === day)
  if (!card) throw new Error(`Missing dinner card for ${day}`)
  return card.querySelector('.card-magnet .magnet')!
}

function dayMagnet(day: string) {
  return night(day).querySelector('.magnet')!
}

test('pairs each planned dinner magnet with its weekday color without replacing recipe artwork', () => {
  renderPlanner()
  for (const day of ['Monday', 'Wednesday', 'Thursday']) {
    expect(cardMagnet(day).className).toBe(dayMagnet(day).className)
    expect(cardMagnet(day).textContent).not.toBe(dayMagnet(day).textContent)
  }
  expect(cardMagnet('Monday').className).toContain('magnet--rust')
  expect(cardMagnet('Wednesday').className).toContain('magnet--gold')
  expect(cardMagnet('Thursday').className).toContain('magnet--purple')
})

test('weekday colors stay stable after selection and removing an earlier dinner card', () => {
  renderPlanner()
  const original = cardMagnet('Thursday').className
  click('Thursday')
  expect(cardMagnet('Thursday').className).toBe(original)
  openNight('Monday')
  expect(cardMagnet('Thursday').className).toBe(original)
  expect(cardMagnet('Wednesday').className).toBe(dayMagnet('Wednesday').className)
  expect(dayMagnet('Monday').className).toContain('magnet--rust')
  expect(night('Monday').textContent).toContain('open')
})

test('moved dinners adopt the destination weekday color and keep their artwork', () => {
  renderPlanner('/week', <MoveThursdayDinner />)
  const sourceIcon = cardMagnet('Thursday').textContent
  const targetIcon = cardMagnet('Wednesday').textContent
  click('Swap Thursday and Wednesday')
  expect(cardMagnet('Wednesday').textContent).toBe(sourceIcon)
  expect(cardMagnet('Thursday').textContent).toBe(targetIcon)
  expect(cardMagnet('Wednesday').className).toBe(dayMagnet('Wednesday').className)
  expect(cardMagnet('Thursday').className).toBe(dayMagnet('Thursday').className)
})


test('skip and reopening preserve the weekday cue while status stays explicit', () => {
  renderPlanner()
  const original = dayMagnet('Wednesday').className
  click('Wednesday')
  click('Skip night')
  expect(dayMagnet('Wednesday').className).toBe(original)
  expect(night('Wednesday').textContent).toContain('skipped')
  click('Make open')
  expect(dayMagnet('Wednesday').className).toBe(original)
  expect(night('Wednesday').textContent).toContain('open')
  click('Plan my week')
  expect(cardMagnet('Wednesday').className).toBe(original)
})

test('Week uses two connected doors with decorative handles and the notice outside', () => {
  const { container } = renderPlanner()
  const fridge = container.querySelector('.week-fridge')!
  expect(fridge.children).toHaveLength(2)
  expect(fridge.querySelectorAll('.fridge-handle[aria-hidden="true"]')).toHaveLength(2)
  expect(fridge.querySelector('.preview-notice')).toBeNull()
  expect(container.querySelector('.preview-notice')).not.toBeNull()
})


test('explains pin controls without changing their toggle behavior', () => {
  renderPlanner()
  const help = screen.getByText(/Pin prevents Surprise me from replacing this dinner/)
  expect(help.id).toBe('pin-help')
  const pin = screen.getByRole('button', { name: 'Pin Monday dinner', pressed: false })
  expect(pin.getAttribute('aria-describedby')).toBe(help.id)
  fireEvent.click(pin)
  expect(screen.getByRole('button', { name: 'Pin Monday dinner', pressed: true })).toBeTruthy()
  fireEvent.click(pin)
  expect(screen.getByRole('button', { name: 'Pin Monday dinner', pressed: false })).toBeTruthy()
})


test('clicking a selected weekday again collapses its detail and cancels a proposal', () => {
  renderPlanner()
  click('Monday')
  expect(night('Monday').getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'Pin dinner' })).toBeTruthy()
  click('Surprise me')
  expect(screen.getByRole('button', { name: 'Keep it' })).toBeTruthy()
  click('Monday')
  expect(night('Monday').getAttribute('aria-pressed')).toBe('false')
  expect(screen.queryByRole('button', { name: 'Pin dinner' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Keep it' })).toBeNull()
  expect(screen.getByText('Pick a night first')).toBeTruthy()
  click('Wednesday')
  expect(night('Wednesday').getAttribute('aria-pressed')).toBe('true')
})
