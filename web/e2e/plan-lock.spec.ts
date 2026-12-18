import { expect, test as base, type BrowserContext, type Page, type Route } from '@playwright/test'
import { prepKey, shoppingKey } from '../src/planner/keys'

// Planner multi-tab / partial-recipe checks on the REAL AppRoutes, native browser Web Locks and localStorage, two pages
// in one context. Synthetic recipes only. The recipe API is an in-memory mock; every other /api call fails the test.
// Documents live under /e2e-session/ (see vite.config.ts), so a full reload stays on the synthetic fixture.
const ACCOUNT = 'synthetic-lock-account'
const KEY = `mealplanner.preview.v1.account.${ACCOUNT}`
const R1 = '11111111-1111-4111-8111-111111111111'
const R2 = '22222222-2222-4222-8222-222222222222'
const ing = (id: string, name: string, quantity: number, unit: string) => ({ id, name, quantity, unit, aisle: 'Produce', isPantry: false })
const content = (title: string, ingredients: unknown[], prep: { id: string; text: string }) => ({
  title, icon: '🍲', activeMinutes: 10, totalMinutes: 20, attention: 'low', tags: [], defaultServings: 4, ingredients,
  prepAhead: [{ ...prep, minutes: 10, keepsDays: null, storageNote: '' }], prepTonight: [], cookTonight: [{ id: 'cook', text: 'Cook it', timerSeconds: null }],
})
const envelope = (id: string, c: unknown) => ({ id, revision: 1, status: 'approved', origin: 'manual', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', content: c })
const RECIPES = [
  envelope(R1, content('Synthetic lentil stew', [ing('i1', 'Red lentils', 1, 'lb'), ing('i2', 'Carrots', 2, '')], { id: 'soak', text: 'Soak the lentils' })),
  envelope(R2, content('Synthetic spinach pie', [ing('i3', 'Spinach', 1, 'bunch')], { id: 'rinse', text: 'Rinse the spinach' })),
]
const LENTILS = shoppingKey('Red lentils', 'lb'), SPINACH = shoppingKey('Spinach', 'bunch'), OLD_SPICE = shoppingKey('Old spice', 'jar')
const SOAK = prepKey(R1, 'soak'), RINSE = prepKey(R2, 'rinse'), OLD_PREP = prepKey(R1, 'old-step')
const checked = (name: string, unit: string, checkedQuantity: number | null) => ({ checkedQuantity, name, unit, aisle: 'Produce' })
const done = (text: string, mealTitle: string) => ({ doneFactor: 1, text, minutes: 10, mealTitle })
// Deliberately NOT in the order the app serializes (state keys reversed), so an unchanged-plan mount that rewrote the
// parsed state would change these bytes.
function seed(shopping: Record<string, unknown>, prep: Record<string, unknown>): string {
  const night = (day: number, recipeId?: string) => recipeId
    ? { pinned: false, servings: 4, recipeId, status: 'planned', day } : { pinned: false, status: 'open', day }
  return JSON.stringify({ state: {
    houseRules: { prepDay: 0, targetDinners: 3 }, pantryLow: [], progress: { prepDone: prep, shoppingChecked: shopping },
    plan: { nights: [night(0), night(1, R1), night(2, R2), night(3), night(4), night(5), night(6)], revision: 0 },
    drafts: [], recipes: [],
  }, version: 2 })
}

// ---- Hosted-CI startup diagnostics (diagnostic attempt 2; not a fix and not an acceptance claim) ----
// Collected per page for owned, synthetic, ephemeral fixture state only: no headers, request or response bodies, tokens,
// source dumps or browser/user data. Emitted ONLY when a test fails (or an unexpected /api request happened), as one
// capped, sanitized JSON line per page behind a fixed label. Collection and emission never throw, so they cannot hide the
// original failure, and the teardown ledger assertion below is unchanged.
const DIAG_LABEL = 'PLAN_LOCK_DIAGNOSTIC'
const DIAG_UNAVAILABLE = 'unavailable'
const DIAG_MAX_ITEMS = 10, DIAG_MAX_TEXT = 300, DIAG_MAX_BODY = 400, DIAG_SNAPSHOT_MS = 3000
const blankControls = (text: string): string => Array.from(text, (char) => {
  const code = char.charCodeAt(0)
  return code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? ' ' : char
}).join('')
const scrub = (value: unknown, max: number): string => blankControls(String(value)
  .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, '$1')).slice(0, max) // never keep a query or fragment
const pathOf = (url: string): string => { try { return new URL(url).pathname } catch { return DIAG_UNAVAILABLE } }
const keep = (list: string[], text: unknown) => { if (list.length < DIAG_MAX_ITEMS) list.push(scrub(text, DIAG_MAX_TEXT)) }
class PageTrace {
  pageErrors: string[] = []
  consoleErrors: string[] = []
  failedRequests: string[] = []
  documents: string[] = []
  recipeGets = 0
  counts = { pageErrors: 0, consoleErrors: 0, failedRequests: 0 }
  readonly page: Page
  constructor(page: Page) {
    this.page = page
    page.on('pageerror', (error) => { this.counts.pageErrors++; keep(this.pageErrors, error?.message ?? error) })
    page.on('console', (message) => { if (message.type() === 'error') { this.counts.consoleErrors++; keep(this.consoleErrors, message.text()) } })
    page.on('requestfailed', (request) => { this.counts.failedRequests++; keep(this.failedRequests, `${request.method()} ${pathOf(request.url())} ${request.failure()?.errorText ?? 'unknown'}`) })
    page.on('request', (request) => { if (request.method() === 'GET' && pathOf(request.url()) === '/api/recipes') this.recipeGets++ })
    page.on('response', (response) => {
      const request = response.request()
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) keep(this.documents, `${response.status()} ${pathOf(response.url())}`)
    })
  }
  async snapshot(api: Api): Promise<Record<string, unknown>> {
    let dom: { title: string; rootChildren: number; body: string } | typeof DIAG_UNAVAILABLE = DIAG_UNAVAILABLE
    if (!this.page.isClosed()) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        dom = await Promise.race([
          this.page.evaluate(() => ({ title: document.title, rootChildren: document.getElementById('root')?.childElementCount ?? -1, body: (document.body?.innerText ?? '').slice(0, 400) }))
            .catch((): typeof DIAG_UNAVAILABLE => DIAG_UNAVAILABLE),
          new Promise<typeof DIAG_UNAVAILABLE>((resolve) => { timer = setTimeout(() => resolve(DIAG_UNAVAILABLE), DIAG_SNAPSHOT_MS) }),
        ])
      } catch { dom = DIAG_UNAVAILABLE } finally { if (timer) clearTimeout(timer) }
    }
    return {
      pathname: this.page.isClosed() ? DIAG_UNAVAILABLE : pathOf(this.page.url()),
      closed: this.page.isClosed(),
      title: dom === DIAG_UNAVAILABLE ? DIAG_UNAVAILABLE : scrub(dom.title, DIAG_MAX_TEXT),
      rootChildren: dom === DIAG_UNAVAILABLE ? DIAG_UNAVAILABLE : dom.rootChildren,
      bodyText: dom === DIAG_UNAVAILABLE ? DIAG_UNAVAILABLE : scrub(dom.body, DIAG_MAX_BODY),
      documents: this.documents, pageErrors: this.pageErrors, consoleErrors: this.consoleErrors, failedRequests: this.failedRequests,
      counts: this.counts, recipeGetsSeenByPage: this.recipeGets, recipeGetsHandled: api.recipeGets,
      apiMode: api.mode, unexpectedCount: api.unexpected.length, unexpected: api.unexpected.slice(0, DIAG_MAX_ITEMS).map((entry) => scrub(entry, DIAG_MAX_TEXT)),
    }
  }
}
async function emitDiagnostics(traces: Map<Page, PageTrace>, api: Api) {
  try {
    let index = 0
    for (const trace of traces.values()) {
      let line: string
      try { line = JSON.stringify({ page: index++, ...(await trace.snapshot(api)) }) } catch { line = JSON.stringify({ page: index++, snapshot: DIAG_UNAVAILABLE }) }
      console.log(`${DIAG_LABEL} ${line}`)
    }
    if (traces.size === 0) console.log(`${DIAG_LABEL} ${JSON.stringify({ pages: 0, recipeGetsHandled: api.recipeGets, unexpectedCount: api.unexpected.length })}`)
  } catch { /* diagnostics must never hide the original failure */ }
}

class Api {
  mode: 'ok' | '503' | 'hold' = 'ok'
  held: Route[] = []
  unexpected: string[] = []
  recipeGets = 0
  async handle(route: Route) {
    const request = route.request(), path = new URL(request.url()).pathname
    if (request.method() === 'GET' && path === '/api/recipes') {
      this.recipeGets++
      if (this.mode === 'hold') { this.held.push(route); return }
      return this.mode === '503' ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { recipes: RECIPES, nextCursor: null } })
    }
    if (request.method() === 'GET' && path === '/api/recipe-sharing') return route.fulfill({ json: { eligible: false } })
    if (request.method() === 'GET' && path.startsWith('/api/feedback/')) return route.continue() // owned synthetic backend, as the Cook fixture
    this.unexpected.push(`${request.method()} ${path}`)
    return route.abort('failed')
  }
  async settleHeld(status: 200 | 503) {
    await Promise.all(this.held.splice(0).map((route) => status === 200 ? route.fulfill({ json: { recipes: RECIPES, nextCursor: null } }) : route.fulfill({ status, json: {} })))
  }
}
const test = base.extend<{ api: Api }>({
  api: [async ({ context }, use, testInfo) => {
    const api = new Api()
    const traces = new Map<Page, PageTrace>()
    const attach = (page: Page) => { if (!traces.has(page)) traces.set(page, new PageTrace(page)) }
    context.on('page', attach)
    for (const existing of context.pages()) attach(existing) // pages that predate the fixture, once each
    await context.route('**/api/**', (route) => api.handle(route))
    await use(api)
    context.off('page', attach)
    if (testInfo.status !== testInfo.expectedStatus || api.unexpected.length > 0) await emitDiagnostics(traces, api)
    expect(api.unexpected, 'unexpected /api request (a recipe mutation or an unknown call)').toEqual([])
  }, { auto: true }],
})

const SHOP = '/e2e-session/shopping'
const TITLE = 'Synthetic planner lock verification'
const SAVED = /this browser only\. Existing browser recipes/
const seedStorage = (context: BrowserContext, raw: string) =>
  context.addInitScript(([key, value]) => { if (localStorage.getItem(key) === null) localStorage.setItem(key, value) }, [KEY, raw])
const raw = (page: Page) => page.evaluate((key) => localStorage.getItem(key), KEY)
const box = (page: Page, name: RegExp) => page.getByRole('checkbox', { name })
const ready = async (page: Page) => {
  await expect(page).toHaveTitle(TITLE)
  await expect(box(page, /Red lentils/)).toBeVisible()
  await expect(page.locator('.preview-notice')).toContainText(SAVED)
  expect(new URL(page.url()).pathname.startsWith('/e2e-session/')).toBe(true)
  await expect(page.locator('#root')).toBeVisible()
}
const link = (page: Page, name: RegExp) => page.getByRole('link', { name }).first() // desktop label or the phone nav's short label
const stored = async (page: Page) => (JSON.parse((await raw(page))!) as { state: { plan: { nights: { status: string }[] }; progress: { shoppingChecked: Record<string, unknown>; prepDone: Record<string, unknown> } } }).state
const dismissButtons = (page: Page) => page.getByRole('button', { name: /^Dismiss/ })
const PARTIAL = 'Partial list · some planned recipes are unavailable. Your checks are kept.'

for (const [first, second] of [[0, 1], [1, 0]] as const) {
  test(`two tabs: tab ${first + 1} saves first, stale tab ${second + 1} cannot overwrite it`, async ({ context }) => {
    const SEED = seed({}, {})
    await seedStorage(context, SEED)
    const tabs = [await context.newPage(), await context.newPage()]
    for (const tab of tabs) { await tab.goto(SHOP); await ready(tab) }
    // Native Web Locks are required: this is an explicit failure, never a skip or a substitute.
    expect(await tabs[0].evaluate(() => isSecureContext && typeof navigator.locks?.request === 'function'), 'native Web Locks unavailable').toBe(true)
    // Second-tab mount of an unchanged plan: stored bytes (not in app key order) are untouched.
    expect(await raw(tabs[0])).toBe(SEED)
    const [writer, stale] = [tabs[first], tabs[second]]

    await box(writer, /Red lentils/).check()
    await expect.poll(() => raw(writer)).toContain(encodeURIComponent('red lentils'))
    await expect(writer.locator('.preview-notice')).toContainText(SAVED)
    const savedBytes = (await raw(writer))!
    expect(savedBytes).not.toBe(SEED)

    // The stale tab cannot overwrite, including on a further attempt.
    const alert = stale.getByRole('alert').filter({ hasText: 'Another tab changed this planner' })
    await box(stale, /Spinach/).check()
    await stale.evaluate(k => navigator.locks.request(k, () => {}), KEY)
    await expect(alert).toBeVisible()
    expect(await raw(stale)).toBe(savedBytes)
    await box(stale, /Carrots/).check()
    await stale.evaluate(k => navigator.locks.request(k, () => {}), KEY)
    await expect(alert).toBeVisible()
    expect(await raw(stale)).toBe(savedBytes)

    // Cancelling the confirmation keeps the stale tab's own edits and does not reload it.
    await stale.evaluate(() => Object.assign(window, { staleTabMarker: true }))
    const prompts: string[] = []
    stale.once('dialog', (dialog) => { prompts.push(dialog.message()); void dialog.dismiss() })
    await stale.getByRole('button', { name: 'Reload latest' }).click()
    expect(prompts).toEqual(['Discard unsaved changes in this tab and reload the latest planner?'])
    expect(await stale.evaluate(() => 'staleTabMarker' in window)).toBe(true)
    await expect(alert).toBeVisible()
    await expect(box(stale, /Spinach/)).toBeChecked()
    await expect(box(stale, /Carrots/)).toBeChecked()
    expect(await raw(stale)).toBe(savedBytes)

    // Accepting reloads the document (still the fixture) and shows the latest saved plan.
    stale.once('dialog', (dialog) => void dialog.accept())
    await Promise.all([stale.waitForEvent('load'), stale.getByRole('button', { name: 'Reload latest' }).click()])
    await ready(stale)
    expect(await stale.evaluate(() => 'staleTabMarker' in window)).toBe(false)
    await expect(box(stale, /Red lentils/)).toBeChecked()
    await expect(box(stale, /Spinach/)).not.toBeChecked()
    await expect(box(stale, /Carrots/)).not.toBeChecked()
    await expect(stale.getByRole('alert').filter({ hasText: 'Another tab' })).toHaveCount(0)
    expect(await raw(stale)).toBe(savedBytes)

    // A full document reload after the save keeps the ordinary check.
    await writer.reload()
    await ready(writer)
    await expect(box(writer, /Red lentils/)).toBeChecked()
    expect(await raw(writer)).toBe(savedBytes)
  })
}

test('cold, delayed recipe load then 503: checks are kept, destructive actions are hidden until a retry succeeds', async ({ context, api, page }) => {
  const SEED = seed({ [LENTILS]: checked('Red lentils', 'lb', 1), [OLD_SPICE]: checked('Old spice', 'jar', null) },
    { [SOAK]: done('Soak the lentils', 'Synthetic lentil stew'), [OLD_PREP]: done('Old prep', 'Synthetic lentil stew') })
  await seedStorage(context, SEED)
  api.mode = 'hold'
  await page.goto(SHOP)
  await expect(page).toHaveTitle(TITLE)
  await expect(page.getByRole('status').filter({ hasText: 'Loading database recipes' })).toBeVisible()
  await expect(page.getByText(PARTIAL)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'No longer needed' })).toHaveCount(0)
  await expect(dismissButtons(page)).toHaveCount(0)
  await link(page, /^Prep$/).click()
  await expect(page.getByText(PARTIAL)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Done, no longer planned' })).toHaveCount(0)
  await expect(dismissButtons(page)).toHaveCount(0)

  await api.settleHeld(503)
  const failure = page.getByRole('alert').filter({ hasText: 'Database recipes could not be loaded' })
  await expect(failure).toBeVisible()
  await expect(page.getByText(PARTIAL)).toBeVisible()
  await expect(dismissButtons(page)).toHaveCount(0)
  await link(page, /^Shop(ping)?$/).click()
  await expect(page.getByText(PARTIAL)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'No longer needed' })).toHaveCount(0)
  await expect(dismissButtons(page)).toHaveCount(0)
  expect(await raw(page)).toBe(SEED)

  api.mode = 'ok'
  await page.getByRole('button', { name: 'Retry loading recipes' }).click()
  await expect(page.getByText(PARTIAL)).toHaveCount(0)
  await expect(box(page, /Red lentils/)).toBeChecked()
  await expect(page.getByRole('heading', { name: 'No longer needed' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Dismiss Old spice' })).toBeVisible()
  await link(page, /^Prep$/).click()
  await expect(page.getByRole('checkbox', { name: /Soak the lentils/ })).toBeChecked()
  await expect(page.getByRole('heading', { name: 'Done, no longer planned' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Dismiss Old prep' })).toBeVisible()
  expect(await raw(page)).toBe(SEED) // recovery rewrote nothing
})

test('removing a planned night frees only its checks; unrelated checks survive dismissal and reloads', async ({ context, page }) => {
  const SEED = seed({ [LENTILS]: checked('Red lentils', 'lb', 1), [SPINACH]: checked('Spinach', 'bunch', 1) },
    { [SOAK]: done('Soak the lentils', 'Synthetic lentil stew'), [RINSE]: done('Rinse the spinach', 'Synthetic spinach pie') })
  await seedStorage(context, SEED)
  await page.goto('/e2e-session/week')
  await expect(page).toHaveTitle(TITLE)
  await expect(page.getByText('Synthetic spinach pie').first()).toBeVisible()
  await page.getByRole('button', { name: 'Tuesday', exact: true }).click()
  await page.getByRole('button', { name: 'Make open' }).click()
  await expect.poll(async () => (await stored(page)).plan.nights.map((night) => night.status)).toEqual(['open', 'planned', 'open', 'open', 'open', 'open', 'open']) // gone, and saved

  const gone = async (heading: string, dismiss: string, kept: RegExp) => {
    await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    await expect(page.getByRole('button', { name: dismiss })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: kept })).toBeChecked()
  }
  await link(page, /^Shop(ping)?$/).click()
  await gone('No longer needed', 'Dismiss Spinach', /Red lentils/)
  await page.reload()
  await gone('No longer needed', 'Dismiss Spinach', /Red lentils/)
  await page.getByRole('button', { name: 'Dismiss Spinach' }).click()
  await expect.poll(async () => Object.keys((await stored(page)).progress.shoppingChecked)).toEqual([LENTILS])
  await page.reload()
  await expect(box(page, /Red lentils/)).toBeChecked()
  await expect(page.getByRole('heading', { name: 'No longer needed' })).toHaveCount(0)

  await link(page, /^Prep$/).click()
  await gone('Done, no longer planned', 'Dismiss Rinse the spinach', /Soak the lentils/)
  await page.reload()
  await gone('Done, no longer planned', 'Dismiss Rinse the spinach', /Soak the lentils/)
  await page.getByRole('button', { name: 'Dismiss Rinse the spinach' }).click()
  await expect.poll(async () => Object.keys((await stored(page)).progress.prepDone)).toEqual([SOAK])
  await page.reload()
  await expect(page.getByRole('checkbox', { name: /Soak the lentils/ })).toBeChecked()
  await expect(page.getByRole('heading', { name: 'Done, no longer planned' })).toHaveCount(0)
})
