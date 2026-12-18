// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { useAuth } from '../auth/AuthProvider'
import { AppRoutes } from '../App'
import { RecipeExtractorContext, type RecipeExtractor } from '../pages/recipeImport'
import { recipeExtractor, RecipeExtractionProvider, recipeExtractMockFixture as fixture } from './RecipeExtraction'

vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const ctx = (accountId = 'a1', signal = new AbortController().signal) => ({ signal, accountId })

test('posts only {text} with the account token, once', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ mock: true, recipe: {} }))
  const getToken = vi.fn(async () => 'tok')
  expect(await recipeExtractor(getToken, vi.fn(), () => true, fetcher)(fixture, ctx())).toEqual({ mock: true, recipe: {} })
  expect(getToken).toHaveBeenCalledWith('a1')
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0]
  expect(url).toBe('/api/recipe-extract')
  expect(init?.method).toBe('POST')
  expect(init?.body).toBe(JSON.stringify({ text: fixture }))
  expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok')
})

test('no token means no request', async () => {
  const fetcher = vi.fn<typeof fetch>()
  await expect(recipeExtractor(async () => null, vi.fn(), () => true, fetcher)(fixture, ctx())).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled()
})

test('401 expires the session; disabled/other errors do not, and nothing retries', async () => {
  const expire = vi.fn()
  const fetcher = vi.fn<typeof fetch>()
  const run = recipeExtractor(async () => 't', expire, () => true, fetcher)
  const failures = [403, 404, 422, 429, 503]
  for (const status of failures) {
    fetcher.mockResolvedValueOnce(json({}, status))
    await expect(run(fixture, ctx())).rejects.toThrow(String(status))
  }
  expect(expire).not.toHaveBeenCalled()
  fetcher.mockResolvedValueOnce(json({}, 401))
  await expect(run(fixture, ctx())).rejects.toThrow('unauthorized')
  expect(expire).toHaveBeenCalledOnce()
  expect(fetcher).toHaveBeenCalledTimes(failures.length + 1)
})

test.each([false, undefined, 'true'])('requires a literal mock marker, rejecting %s', async (mock) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ mock, recipe: {} }))
  await expect(recipeExtractor(async () => 'synthetic', vi.fn(), () => true, fetcher)(fixture, ctx())).rejects.toThrow('unavailable')
  expect(fetcher).toHaveBeenCalledOnce()
})

function mountNewRecipe(mode: string) {
  vi.stubEnv('MODE', mode)
  vi.mocked(useAuth).mockReturnValue({
    status: 'signed-in', user: { id: 'a1', email: 'synthetic@example.test', emailVerified: true },
    getAccessToken: async () => 'synthetic', expireSession: vi.fn(),
  } as unknown as ReturnType<typeof useAuth>)
  const recipes: unknown[] = []
  const writes: string[] = [] // real mutating recipe or sharing calls only (strictly asserted per test)
  const reads: string[] = [] // known read-only GETs: "GET <path>"
  const unexpected: string[] = [] // anything else: asserted empty by every test that mounts this harness
  const extract = vi.fn(async () => json({ mock: true, recipe: {
    title: 'Synthetic Test Pancakes', servings: 4, activeMinutes: 10, totalMinutes: 20,
    ingredients: [{ name: 'flour', quantity: 2, unit: 'cups' }], steps: ['Whisk.'], notes: [],
  } }))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    // Classify by method and path. A request with no method is a GET. The extraction call is its own class, so it is
    // never counted as a recipe write; only a mutating call on the recipe or sharing APIs is a write.
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase()
    const path = new URL(target, 'http://localhost').pathname
    if (path === '/api/recipe-extract' && method === 'POST') return extract()
    if (path === '/api/recipes' && method === 'GET') { reads.push(`GET ${path}`); return json({ recipes, nextCursor: null }) }
    if (path === '/api/recipe-sharing' && method === 'GET') { reads.push(`GET ${path}`); return json({ eligible: false }) }
    if ((path === '/api/recipes' || path.startsWith('/api/recipes/') || path.startsWith('/api/recipe-sharing')) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      writes.push(method)
      if (method !== 'POST' || path !== '/api/recipes') return json({}, 409) // only the one explicit create is served
      const record = {
        id: '11111111-1111-4111-8111-111111111111', revision: 1, status: 'approved', origin: 'manual',
        createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z',
        content: JSON.parse(String(init?.body)).content,
      }
      recipes.push(record)
      return json(record, 201)
    }
    unexpected.push(`${method} ${path}`) // fails loudly via the end-of-test ledger assertion; a throw alone could be caught by the component
    return json({}, 500)
  })
  const router = createMemoryRouter([{ path: '*', element: <AppRoutes plannerStorage={null} /> }], { initialEntries: ['/recipes/new'] })
  render(<RouterProvider router={router} />)
  fireEvent.click(screen.getByText('Paste a recipe (optional)'))
  return { extract, writes, reads, unexpected }
}

test.each([
  ['production', fixture], ['development', fixture], ['preview', fixture],
  ['recipe-import-mock', fixture + ' '], ['recipe-import-mock', 'Another synthetic recipe'],
])('signed-in new recipe stays local on Fill for disabled builds or non-fixtures (%s)', async (mode, text) => {
  const { extract, writes, unexpected } = mountNewRecipe(mode)
  fireEvent.change(screen.getByLabelText('Recipe text'), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'Fill recipe form' }))
  await screen.findByText(/Fill recipe is not available/)
  expect(extract).not.toHaveBeenCalled()
  expect(writes).toEqual([])
  expect(unexpected).toEqual([])
  expect((screen.getByLabelText('Recipe text') as HTMLTextAreaElement).value).toBe(text)
})

test('signed-in mock build fills the exact fixture once and writes only on explicit Save', async () => {
  const { extract, writes, reads, unexpected } = mountNewRecipe('recipe-import-mock')
  fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Kept title' } })
  fireEvent.change(screen.getByLabelText('Recipe text'), { target: { value: fixture } })
  expect(extract).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Fill recipe form' }))
  await screen.findByRole('region', { name: 'Review filled recipe' })
  expect(extract).toHaveBeenCalledOnce()
  expect(screen.getByDisplayValue('Kept title')).toBeTruthy()
  expect(screen.getByDisplayValue('flour')).toBeTruthy()
  expect(writes).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Save recipe' }))
  await screen.findByText('Saved.')
  expect(writes).toEqual(['POST'])
  expect(extract).toHaveBeenCalledOnce()
  // After Save the detail page's Family sharing eligibility probe is a read-only GET; wait for that condition, not a delay.
  await vi.waitFor(() => expect(reads).toContain('GET /api/recipe-sharing'))
  expect(writes).toEqual(['POST'])
  expect(extract).toHaveBeenCalledOnce()
  expect(unexpected).toEqual([])
})

test('a late 401 after an account switch or abort does not expire the new session', async () => {
  const expire = vi.fn()
  let account = 'a1'
  let resolve!: (r: Response) => void
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise((done) => { resolve = done }))
  const pending = recipeExtractor(async () => 't', expire, (id) => id === account, fetcher)(fixture, ctx())
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
  account = 'b2'
  resolve(json({}, 401))
  await expect(pending).rejects.toThrow('stale')
  const controller = new AbortController()
  const aborted = recipeExtractor(async () => 't', expire, () => true, vi.fn<typeof fetch>().mockImplementation(async () => { controller.abort(); return json({}, 401) }))(fixture, ctx('a1', controller.signal))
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
  const first = extract(fixture, { signal: new AbortController().signal, accountId: 'a1' })
  const firstResult = expect(first).rejects.toThrow('stale')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  view.rerender(<RecipeExtractionProvider accountId="b2"><Probe /></RecipeExtractionProvider>)
  resolve(json({}, 401))
  await firstResult
  const second = extract(fixture, { signal: new AbortController().signal, accountId: 'b2' })
  const secondResult = expect(second).rejects.toThrow('stale')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  view.unmount()
  resolve(json({}, 401))
  await secondResult
  expect(expire).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
