import {expect, test} from '@playwright/test'

test.use({video: 'on'})

test('document path uses typed icons, aligned rows, and available pane width', async ({page}, testInfo) => {
  await page.setViewportSize({width: 1280, height: 720})
  await page.goto('/document-path.html')
  const trigger = page.getByRole('button', {name: 'Document path', exact: true})
  await trigger.click()
  const items = page.getByRole('menuitem')
  await expect(items).toHaveCount(5)
  await page.screenshot({path: testInfo.outputPath('path-light.png'), animations: 'disabled'})
  await expect(items.nth(1).locator('svg[aria-label="Collection"]')).toBeVisible()
  await expect(items.nth(2).locator('svg[aria-label="Document"]')).toBeVisible()
  await expect(items.nth(3).locator('svg[aria-label="Agent"]')).toBeVisible()
  await expect(items.nth(4).locator('svg[aria-label="Trigger"]')).toBeVisible()
  const geometry = await items.evaluateAll((rows) =>
    rows.map((row) => {
      const icon = row.querySelector('svg')!.getBoundingClientRect()
      const label = row.querySelector('[data-path-label]')!.getBoundingClientRect()
      return {
        height: row.getBoundingClientRect().height,
        gap: label.left - icon.right,
        font: getComputedStyle(row.querySelector('[data-path-label]')!).fontSize,
      }
    }),
  )
  expect(new Set(geometry.map((row) => row.height)).size).toBe(1)
  expect(new Set(geometry.map((row) => row.gap)).size).toBe(1)
  expect(new Set(geometry.map((row) => row.font)).size).toBe(1)
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await page.getByRole('button', {name: 'Toggle theme'}).click()
  await trigger.click()
  await page.screenshot({path: testInfo.outputPath('path-dark.png'), animations: 'disabled'})
  await items.nth(2).click()
  await expect(page.locator('output')).toContainText('research')
  // The harness records navigation without unmounting the current page.
  await page.keyboard.press('Escape')
  await page.getByRole('button', {name: 'Wide pane'}).click()
  await expect(trigger).toBeHidden()
  await expect(page.getByRole('navigation', {name: 'Breadcrumb'})).toBeVisible()
  await page.getByRole('button', {name: 'Toggle long title'}).click()
  await expect(trigger).toBeVisible()
  await trigger.click()
  const current = page.locator('[role="menuitem"][aria-current="page"]')
  expect(await current.locator('[data-path-label] > span').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await page.keyboard.press('Escape')
  await page.getByRole('button', {name: 'Toggle long title'}).click()
  await expect(trigger).toBeHidden()
  await page.getByRole('button', {name: 'Narrow pane'}).click()
  await expect(trigger).toBeVisible()
  await page.setViewportSize({width: 375, height: 720})
  await trigger.click()
  await expect(page.getByRole('menu')).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
})
