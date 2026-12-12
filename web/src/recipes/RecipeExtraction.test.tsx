// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { useAuth } from '../auth/AuthProvider'
import { RecipeFormPage } from '../pages/RecipeFormPage'
import { RecipeExtractorContext, type RecipeExtractor } from '../pages/recipeImport'
import { PlannerProvider } from '../planner/store'
import { recipeClient } from './api'
import { RemoteRecipesProvider } from './RemoteRecipes'
import { recipeExtractor, RecipeExtractionProvider } from './RecipeExtraction'

vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const ctx = (accountId = 'a1', signal = new AbortController().signal) => ({ signal, accountId })

test('posts only {text} with the account token, once', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ mock: true, recipe: {} }))
  const getToken = vi.fn(async () => 'tok')
  expect(await recipeExtractor(getToken, vi.fn(), () => true, fetcher)('hello', ctx())).toEqual({ mock: true, recipe: {} })
  expect(getToken).toHaveBeenCalledWith('a1')
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0]
  expect(url).toBe('/api/recipe-extract')
  expect(init?.method).toBe('POST')
  expect(init?.body).toBe('{"text":"hello"}')
  expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
})

test('no token means no request', async () => {
  const fetcher = vi.fn<typeof fetch>()
  await expect(recipeExtractor(async () => null, vi.fn(), () => true, fetcher)('x', ctx())).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled()
})

test('401 expires the session; disabled/other errors do not, and nothing retries', async () => {
  const expire = vi.fn()
  const fetcher = vi.fn<typeof fetch>()
  const run = recipeExtractor(async () => 't', expire, () => true, fetcher)
  const failures = [403, 404, 422, 429, 503]
  for (const status of failures) {
    fetcher.mockResolvedValueOnce(json({}, status))
    await expect(run('x', ctx())).rejects.toThrow(String(status))
  }
  expect(expire).not.toHaveBeenCalled()
  fetcher.mockResolvedValueOnce(json({}, 401))
  await expect(run('x', ctx())).rejects.toThrow('unauthorized')
  expect(expire).toHaveBeenCalledOnce()
  expect(fetcher).toHaveBeenCalledTimes(failures.length + 1)
})

test('one mock fill preserves existing fields and issues no recipe writes until explicit Save', async () => {
  const extract = vi.fn<typeof fetch>().mockResolvedValue(json({ mock: true, recipe: {
    title: 'Synthetic pancakes', servings: 4, activeMinutes: 10, totalMinutes: 20,
    ingredients: [{ name: 'flour', quantity: 2, unit: 'cups' }], steps: ['Whisk.'], notes: [],
  } }))
  vi.stubGlobal('fetch', extract)
  const getAccessToken = async () => 'synthetic'
  const expireSession = vi.fn()
  vi.mocked(useAuth).mockReturnValue({ getAccessToken, expireSession } as unknown as ReturnType<typeof useAuth>)
  const writes: string[] = []
  const client = recipeClient(getAccessToken, expireSession, async (_url, init) => {
    if (!init?.method || init.method === 'GET') return json({ recipes: [], nextCursor: null })
    writes.push(init.method)
    return json({
      id: '11111111-1111-4111-8111-111111111111', revision: 1, status: 'approved', origin: 'manual',
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z',
      content: JSON.parse(String(init.body)).content,
    })
  })
  const router = createMemoryRouter([
    { path: '/recipes/new', element: <RecipeFormPage mode="new" /> },
    { path: '*', element: <p>Recipe saved</p> },
  ], { initialEntries: ['/recipes/new'] })
  render(<RemoteRecipesProvider client={client}><PlannerProvider storage={null}>
    <RecipeExtractionProvider accountId="a1"><RouterProvider router={router} /></RecipeExtractionProvider>
  </PlannerProvider></RemoteRecipesProvider>)
  fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Kept title' } })
  fireEvent.change(screen.getByLabelText('Recipe text'), { target: { value: 'Synthetic pancakes' } })
  expect(extract).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Fill recipe form' }))
  await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(extract).toHaveBeenCalledOnce()
  expect(extract.mock.calls[0][0]).toBe('/api/recipe-extract')
  expect(screen.getByDisplayValue('Kept title')).toBeTruthy()
  expect(screen.getByDisplayValue('flour')).toBeTruthy()
  expect(writes).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Save recipe' }))
  await screen.findByText('Recipe saved')
  expect(writes).toEqual(['POST'])
  expect(extract).toHaveBeenCalledOnce()
})

test('a late 401 after an account switch or abort does not expire the new session', async () => {
  const expire = vi.fn()
  let account = 'a1'
  let resolve!: (r: Response) => void
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise((done) => { resolve = done }))
  const pending = recipeExtractor(async () => 't', expire, (id) => id === account, fetcher)('x', ctx())
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
  account = 'b2'
  resolve(json({}, 401))
  await expect(pending).rejects.toThrow('stale')
  const controller = new AbortController()
  const aborted = recipeExtractor(async () => 't', expire, () => true, vi.fn<typeof fetch>().mockImplementation(async () => { controller.abort(); return json({}, 401) }))('x', ctx('a1', controller.signal))
  await expect(aborted).rejects.toThrow('stale')
  expect(expire).not.toHaveBeenCalled()
})

test('the provider guards the account boundary: a late 401 after an account switch or unmount does not expire the session', async () => {
  const expire = vi.fn()
  let resolve!: (r: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise((done) => { resolve = done })))
  vi.mocked(useAuth).mockReturnValue({ getAccessToken: async () => 't', expireSession: expire } as unknown as ReturnType<typeof useAuth>)
  let extract!: RecipeExtractor
  const Probe = () => { extract = useContext(RecipeExtractorContext).extract; return null }
  const view = render(<RecipeExtractionProvider accountId="a1"><Probe /></RecipeExtractionProvider>)
  const first = extract('x', { signal: new AbortController().signal, accountId: 'a1' })
  const firstResult = expect(first).rejects.toThrow('stale')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  view.rerender(<RecipeExtractionProvider accountId="b2"><Probe /></RecipeExtractionProvider>)
  resolve(json({}, 401))
  await firstResult
  const second = extract('x', { signal: new AbortController().signal, accountId: 'b2' })
  const secondResult = expect(second).rejects.toThrow('stale')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  view.unmount()
  resolve(json({}, 401))
  await secondResult
  expect(expire).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
