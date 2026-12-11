import { expect, test, vi } from 'vitest'
import { recipeExtractor } from './RecipeExtraction'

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
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({}, 404)).mockResolvedValueOnce(json({}, 422)).mockResolvedValueOnce(json({}, 401))
  const run = recipeExtractor(async () => 't', expire, () => true, fetcher)
  await expect(run('x', ctx())).rejects.toThrow('404')
  await expect(run('x', ctx())).rejects.toThrow('422')
  expect(expire).not.toHaveBeenCalled()
  await expect(run('x', ctx())).rejects.toThrow('unauthorized')
  expect(expire).toHaveBeenCalledOnce()
  expect(fetcher).toHaveBeenCalledTimes(3)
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
