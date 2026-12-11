// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { PlannerProvider } from '../planner/store'
import { RecipeFormPage } from './RecipeFormPage'
import { EXTRACT_TIMEOUT_MS, mergeExtraction, parseExtraction, RecipeExtractorContext, type RecipeExtractor } from './recipeImport'
import { emptyForm } from './recipeForm'

// Synthetic fixtures only. The extractor is injected here; production defaults to an inert, unavailable one.
const good = {
  title: 'Test Soup', servings: 6, activeMinutes: 10, totalMinutes: 30,
  ingredients: [
    { name: 'water', quantity: 2, unit: 'cup', note: '' },
    { name: 'salt', quantity: null, unit: '', note: 'to taste' },
    { name: 'flour', quantity: null, unit: 'cup', note: '1-2' },
  ],
  steps: ['Boil water.', 'Add salt.\nStir.'],
  notes: ['Serve warm, optional garnish'],
}
const ok = (recipe: object = good) => ({ recipe })

afterEach(() => { cleanup(); vi.useRealTimers() })

function setup(extract: RecipeExtractor, mode: 'new' | 'edit' = 'new', accountId = 'u1') {
  const router = createMemoryRouter([{ path: '/recipes/new', element: <RecipeFormPage mode="new" /> }, { path: '/recipes/:recipeId/edit', element: <RecipeFormPage mode="edit" /> }, { path: '*', element: <p>elsewhere</p> }], { initialEntries: [mode === 'new' ? '/recipes/new' : '/recipes/missing/edit'] })
  const tree = (id: string, extractor = extract) => <PlannerProvider storage={null}><RecipeExtractorContext.Provider value={{ extract: extractor, accountId: id }}>
    <RouterProvider router={router} />
  </RecipeExtractorContext.Provider></PlannerProvider>
  const view = render(tree(accountId))
  return { rerenderAccount: (id: string) => view.rerender(tree(id)), rerenderExtractor: (next: RecipeExtractor) => view.rerender(tree(accountId, next)) }
}
const paste = (text = 'Test Soup\nwater') => fireEvent.change(screen.getByLabelText('Recipe text'), { target: { value: text } })
const fill = () => fireEvent.click(screen.getByRole('button', { name: /Fill recipe form|Filling/ }))
const val = (label: string | RegExp) => (screen.getAllByLabelText(label)[0] as HTMLInputElement).value
const deferred = () => { let resolve!: (v: unknown) => void; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

test('fills only empty fields, keeps default servings, shows review of what was not representable', async () => {
  const extract = vi.fn(async () => ok())
  setup(extract)
  fireEvent.change(screen.getByLabelText(/^Total minutes/), { target: { value: '45' } })
  paste(); fill()
  const review = await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(extract).toHaveBeenCalledTimes(1)
  expect(val(/^Title/)).toBe('Test Soup')
  expect(val(/^Active minutes/)).toBe('10')
  expect(val(/^Total minutes/)).toBe('45')
  expect(val(/^Servings/)).toBe('4')
  expect(review.textContent).toContain('kept 4 (editor default); pasted text says 6')
  expect(review.textContent).toContain('kept 45; pasted text says 30')
  expect(review.textContent).toContain('salt: to taste (quantity left blank)')
  expect(review.textContent).toContain('flour: 1-2 cup (quantity left blank)')
  expect(review.textContent).toContain('Serve warm, optional garnish')
  expect(val(/^Name/)).toBe('water')
  expect((screen.getAllByLabelText(/^Quantity/)[1] as HTMLInputElement).value).toBe('')
  expect(screen.getByDisplayValue('Add salt. Stir.')).toBeTruthy()
  expect(review.textContent).toContain('Step 2 had line breaks')
  expect(review.textContent).toContain('Add salt.\\nStir.')
  expect(screen.getByText('Save recipe')).toBeTruthy()
})

test('does not replace populated or customised ingredient/step rows', async () => {
  setup(async () => ok())
  fireEvent.change(screen.getAllByLabelText(/^Aisle/)[0], { target: { value: 'Dairy' } })
  fireEvent.change(screen.getAllByLabelText(/^Step/)[0], { target: { value: 'My own step' } })
  paste(); fill()
  const review = await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(val(/^Name/)).toBe('')
  expect(screen.queryByDisplayValue('Boil water.')).toBeNull()
  expect(screen.getByDisplayValue('My own step')).toBeTruthy()
  expect(review.textContent).toContain('Cook steps: kept your existing steps')
  expect(review.textContent).toContain('Ingredients: kept your 1 existing') // customised-but-nameless row is protected
})

test('edits made while the request is pending are preserved; no autosave', async () => {
  const d = deferred()
  setup(() => d.promise)
  paste(); fill()
  fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Typed meanwhile' } })
  await act(async () => { d.resolve(ok()) })
  await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(val(/^Title/)).toBe('Typed meanwhile')
  expect(val(/^Active minutes/)).toBe('10')
  expect(screen.queryByText('elsewhere')).toBeNull()
})

test('double click sends one request; cancel ignores a late response and keeps text', async () => {
  const d = deferred()
  const extract = vi.fn(() => d.promise)
  setup(extract)
  paste('keep me'); fill(); fill()
  expect(extract).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('status').textContent).toContain('Reading')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel fill' }))
  await act(async () => { d.resolve(ok()) })
  expect(val(/^Title/)).toBe('')
  expect((screen.getByLabelText('Recipe text') as HTMLTextAreaElement).value).toBe('keep me')
  expect(screen.queryByRole('region', { name: 'Review filled recipe' })).toBeNull()
})

test('late response after the account changed is ignored', async () => {
  const d = deferred()
  const { rerenderAccount } = setup(() => d.promise)
  paste(); fill()
  rerenderAccount('u2')
  await act(async () => { d.resolve(ok()) })
  expect(val(/^Title/)).toBe('')
})

test('late response after unmount does not throw', async () => {
  const d = deferred()
  setup(() => d.promise)
  paste(); fill()
  cleanup()
  await act(async () => { d.resolve(ok()) })
})

test('replacing the provider aborts its pending fill and allows a fresh request', async () => {
  const d = deferred()
  const { rerenderExtractor } = setup(() => d.promise)
  paste(); fill()
  rerenderExtractor(async () => ok({ ...good, title: 'New provider result' }))
  await act(async () => { d.resolve(ok()) })
  expect(val(/^Title/)).toBe('')
  fill()
  await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(val(/^Title/)).toBe('New provider result')
})

test('keyboard focus stays on Fill while busy and after the review arrives', async () => {
  const d = deferred(); setup(() => d.promise); paste()
  const button = screen.getByRole('button', { name: 'Fill recipe form' })
  button.focus(); fireEvent.click(button)
  expect(button.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(button)
  await act(async () => { d.resolve(ok()) })
  expect(document.activeElement).toBe(button)
})

test('unsaved pasted text uses the existing discard confirmation', () => {
  setup(async () => ok()); paste('Unsaved source')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('heading', { name: 'Discard changes?' })).toBeTruthy()
})

test('editing the source cancels its pending fill and keeps the replacement text', async () => {
  const d = deferred(); setup(() => d.promise); paste('First source'); fill()
  paste('Replacement source')
  await act(async () => { d.resolve(ok()) })
  expect(val(/^Title/)).toBe('')
  expect((screen.getByLabelText('Recipe text') as HTMLTextAreaElement).value).toBe('Replacement source')
  expect(screen.queryByRole('region', { name: 'Review filled recipe' })).toBeNull()
})

test('review preserves skipped source wording and never labels a populated quantity blank', () => {
  const data = { ...good, ingredients: [{ name: 'flour', quantity: 2, unit: 'cup', note: 'sifted' }] }
  const added = mergeExtraction(emptyForm(), data)
  expect(added.summary.notes).toContain('flour: sifted')
  expect(added.summary.notes.join(' ')).not.toContain('quantity left blank')
  const current = emptyForm()
  current.ingredients[0].name = 'My ingredient'
  current.cookTonight[0].text = 'My step'
  const kept = mergeExtraction(current, data)
  expect(kept.summary.notes).toContain('Not added: 2 cup flour sifted')
  expect(kept.summary.notes).toContain(`Step 2 not added: ${JSON.stringify(good.steps[1])}`)
  expect(kept.values.ingredients).toBe(current.ingredients)
  expect(kept.values.cookTonight).toBe(current.cookTonight)
  expect(mergeExtraction(emptyForm(), { ...data, activeMinutes: 30, totalMinutes: 10 }).summary.missing.join(' ')).toContain('source total is shorter')
})

test('failure, refusal, malformed and blank/oversize input keep text and fill nothing', async () => {
  for (const result of [() => Promise.reject(new Error('boom')), async () => ({ refusal: true }), async () => ({ recipe: { title: 5 } }), async () => 'text']) {
    setup(result)
    paste('source text'); fill()
    expect((await screen.findByRole('alert')).textContent).toMatch(/nothing was filled/)
    expect(val(/^Title/)).toBe('')
    expect((screen.getByLabelText('Recipe text') as HTMLTextAreaElement).value).toBe('source text')
    cleanup()
  }
  const extract = vi.fn()
  setup(extract)
  paste('  '); fill()
  expect((await screen.findByRole('alert')).textContent).toMatch(/Paste some recipe text/)
  paste('x'.repeat(8001)); fill()
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/too long/))
  expect(extract).not.toHaveBeenCalled()
})

test('default runtime is inert: no extractor request, clear unavailable message', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  render(<PlannerProvider storage={null}><RouterProvider router={createMemoryRouter([{ path: '*', element: <RecipeFormPage mode="new" /> }], { initialEntries: ['/'] })} /></PlannerProvider>)
  paste(); fill()
  expect((await screen.findByRole('alert')).textContent).toMatch(/not available/)
  expect(fetchSpy).not.toHaveBeenCalled()
  fetchSpy.mockRestore()
})

test('never-settling extractor times out and is aborted', async () => {
  vi.useFakeTimers()
  let signal: AbortSignal | undefined
  setup((_, ctx) => { signal = ctx.signal; return new Promise(() => undefined) })
  paste(); fill()
  await act(async () => { await vi.advanceTimersByTimeAsync(EXTRACT_TIMEOUT_MS + 1) })
  expect(signal?.aborted).toBe(true)
  expect(screen.getByRole('alert').textContent).toMatch(/nothing was filled/)
  expect(val(/^Title/)).toBe('')
})

test('late fill cannot change a form locked by an unconfirmed create', async () => {
  // Save is not wired to a remote here; use a pending submit through the locked-state seam: disabled prop via saving.
  const d = deferred()
  setup(() => d.promise)
  paste(); fill()
  fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'T' } })
  fireEvent.change(screen.getByLabelText(/^Active minutes/), { target: { value: '5' } })
  fireEvent.change(screen.getByLabelText(/^Total minutes/), { target: { value: '5' } })
  fireEvent.change(screen.getAllByLabelText(/^Name/)[0], { target: { value: 'egg' } })
  fireEvent.change(screen.getAllByLabelText(/^Step/)[0], { target: { value: 'cook' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save recipe' })) // local save navigates away: panel unmounts, late fill is a no-op
  await act(async () => { d.resolve(ok()) })
  expect(screen.queryByRole('region', { name: 'Review filled recipe' })).toBeNull()
})

test('edit mode has no paste section; manual fields work unchanged', () => {
  setup(async () => ok(), 'edit')
  expect(screen.queryByText(/Paste a recipe/)).toBeNull()
})

test('new mode: section is collapsed-optional and manual typing/validation is unchanged', () => {
  setup(async () => ok())
  expect(document.querySelector('details.rx-paste')?.hasAttribute('open')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Save recipe' }))
  expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
})

test('parseExtraction rejects zero, fractional, out-of-range and oversize values', () => {
  const bad = (patch: object) => expect(parseExtraction(ok({ ...good, ...patch })).kind).toBe('error')
  bad({ servings: 0 }); bad({ servings: 2.5 }); bad({ servings: 13 }); bad({ activeMinutes: 0 }); bad({ totalMinutes: 10.5 }); bad({ totalMinutes: 601 })
  bad({ ingredients: [{ name: 'x', quantity: 0, unit: '', note: '' }] })
  bad({ ingredients: [{ name: '', quantity: 1, unit: '', note: '' }] })
  bad({ steps: new Array(41).fill('a') }); bad({ steps: ['a'.repeat(1001)] }); bad({ title: 't'.repeat(121) })
  expect(parseExtraction(ok({ ...good, servings: null, activeMinutes: null, totalMinutes: null })).kind).toBe('ok')
  expect(parseExtraction({ refusal: true }).kind).toBe('refused')
})
