import { expect, test, type Page } from '@playwright/test'

// Synthetic recipe only; no household data. The recipe API is an in-memory mock.
async function mockRecipes(page: Page) {
  const records: unknown[] = []
  await page.route('**/api/recipes**', async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const content = request.postDataJSON().content
      const now = new Date().toISOString()
      const record = { id: '11111111-1111-4111-8111-111111111111', revision: 1, status: 'approved', origin: 'manual', createdAt: now, updatedAt: now, content }
      records.push(record)
      return route.fulfill({ status: 201, json: record })
    }
    if (request.method() === 'PUT') {
      const body = request.postDataJSON()
      const record = records[0] as { revision: number; content: unknown }
      record.content = body.content
      record.revision += 1
      return route.fulfill({ json: record })
    }
    return route.fulfill({ json: { recipes: records, nextCursor: null } })
  })
}

async function reachCook(page: Page): Promise<string> {
  await mockRecipes(page)
  await page.goto('/e2e/cook-timer.html')
  await page.getByLabel('Title').fill('Synthetic timer soup')
  await page.getByLabel('Active minutes').fill('5')
  await page.getByLabel('Total minutes').fill('10')
  await page.getByLabel('Servings').fill('2')
  await page.getByLabel('Name', { exact: false }).first().fill('Water')
  await page.locator('input[id^="cook-"][id$="-text"]').fill('Boil briefly')
  await page.getByLabel('Timer (minutes)').fill('0.1') // 6 seconds
  await page.getByRole('button', { name: /^(Save|Add recipe|Create)/ }).click()
  const add = page.getByRole('button', { name: /^Add to week · / })
  const day = (await add.textContent())!.split('· ')[1].trim()
  await add.click()
  // In-app navigation only: a full page load would drop the synthetic fixture session.
  await page.getByRole('link', { name: day, exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  return day
}

test('real editor → week → Cook: timer Start, countdown, completion, resume after background', async ({ page, context, browser }, info) => {
  console.log(`BROWSER ${info.project.name} ${browser.browserType().name()} ${browser.version()}`)
  const day = await reachCook(page)
  await page.getByRole('button', { name: day, exact: true }).click() // the Cook link shows on the selected night
  await page.getByRole('link', { name: 'Cook tonight →', description: new RegExp(day) }).click()
  await expect(page.getByRole('heading', { name: 'Synthetic timer soup' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('cook-before-start.png') })
  const start = page.getByRole('button', { name: 'Start' })
  if (await start.count() === 0) {
    await page.getByText(/0:06/).first().click()
    await page.waitForTimeout(3000)
    await page.screenshot({ path: info.outputPath('cook-no-start-control.png') })
  }
  await start.click()
  const display = page.getByTestId('timer-display')
  await expect(display).not.toHaveText('0:06')
  // Background the tab (a second foreground page) past the deadline, then resume.
  const other = await context.newPage(); await other.goto('about:blank')
  await other.waitForTimeout(7000)
  console.log(`BACKGROUND document.hidden=${await page.evaluate(() => document.hidden)} visibility=${await page.evaluate(() => document.visibilityState)}`)
  await page.bringToFront(); await other.close()
  await expect(page.getByText('Time’s up')).toBeVisible({ timeout: 5000 })
  await page.screenshot({ path: info.outputPath('cook-complete.png') })
})

// Real RecipeForm edit → save (mocked PUT) → back to Cook, entirely through in-app navigation.
async function editTimer(page: Page, minutes: string) {
  await page.locator('a[href="/recipes"]:visible').first().click() // desktop or mobile nav
  await page.getByRole('link', { name: /Synthetic timer soup/ }).first().click()
  await page.getByRole('link', { name: 'Edit' }).click()
  await page.locator('input[id$="-timerMinutes"]').fill(minutes)
  await page.locator('form button[type="submit"]').click()
  await expect(page.getByRole('heading', { name: 'Synthetic timer soup' })).toBeVisible()
}

async function openCook(page: Page, day: string) {
  await page.locator('a[href="/week"]:visible').first().click()
  await page.getByRole('button', { name: day, exact: true }).click()
  await page.getByRole('link', { name: 'Cook tonight →', description: new RegExp(day) }).click()
  await expect(page.getByRole('heading', { name: 'Synthetic timer soup' })).toBeVisible()
}

test('real RecipeForm edit/remove/restore resets the timer: 6s → removed → restored 6s is fresh Ready', async ({ page }) => {
  const day = await reachCook(page)
  await openCook(page, day)
  await page.getByRole('button', { name: 'Start' }).click()
  await expect(page.getByTestId('timer-display')).not.toHaveText('0:06')
  await editTimer(page, '') // remove the timer
  await openCook(page, day)
  await expect(page.getByTestId('timer-display')).toHaveCount(0)
  await editTimer(page, '0.1') // restore 6s
  await openCook(page, day)
  await expect(page.getByTestId('timer-display')).toHaveText('0:06')
  await expect(page.getByText('Ready')).toBeVisible()
  await editTimer(page, '0.15') // 9s while off the Cook page, then back to 6s
  await editTimer(page, '0.1')
  await openCook(page, day)
  await expect(page.getByTestId('timer-display')).toHaveText('0:06')
  await expect(page.getByText('Ready')).toBeVisible()
})
