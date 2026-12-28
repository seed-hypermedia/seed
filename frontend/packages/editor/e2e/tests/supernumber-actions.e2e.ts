import {expect, test} from '@playwright/test'

test.beforeEach(async ({page}) => {
  await page.goto('/?real=1&fixture=withExternalLink&badges=1')
  await page.waitForFunction(() => !!window.TEST_EDITOR)
})

test('hover reveals block actions while the number opens backlinks', async ({page}) => {
  const badge = page.locator('.bn-supernumber-badge[data-block-id="p-ext"]')
  await badge.hover()
  const comments = page.getByRole('button', {name: 'Comment on this block', exact: true})
  await expect(comments).toBeVisible()
  const card = page.locator('[data-bn-block-hover-actions="true"]')
  expect((await card.boundingBox())!.y).toBeGreaterThanOrEqual(
    (await badge.boundingBox())!.y + (await badge.boundingBox())!.height,
  )
  await badge.click()
  expect(await page.evaluate(() => (window as any).TEST_BLOCK_TOOL_CALLS.citations)).toEqual(['p-ext'])
  await badge.hover()
  await comments.click()
  expect(await page.evaluate(() => (window as any).TEST_BLOCK_TOOL_CALLS.comment)).toEqual([
    {blockId: 'p-ext', startNew: true},
  ])
})

test('keyboard focus reveals the same actions without changing the number click', async ({page}) => {
  const badge = page.locator('.bn-supernumber-badge[data-block-id="p-ext"]')
  await badge.focus()
  await expect(page.getByRole('button', {name: 'Comment on this block', exact: true})).toBeVisible()
  await page.keyboard.press('Enter')
  expect(await page.evaluate(() => (window as any).TEST_BLOCK_TOOL_CALLS.citations)).toEqual(['p-ext'])
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', {name: 'Copy link to block', exact: true})).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', {name: 'Comment on this block', exact: true})).toBeFocused()
  await page.keyboard.press('Enter')
  expect(await page.evaluate(() => (window as any).TEST_BLOCK_TOOL_CALLS.comment)).toEqual([
    {blockId: 'p-ext', startNew: true},
  ])
})

test('hovering a number reveals actions even when text is still selected', async ({page}) => {
  const selectedText = await page.evaluate(() => {
    window.TEST_EDITOR.editor!._tiptapEditor.commands.setTextSelection({from: 2, to: 7})
    return window.TEST_EDITOR.getSelectedText()
  })
  expect(selectedText.length).toBeGreaterThan(0)
  await page.locator('.bn-supernumber-badge[data-block-id="p-ext"]').hover()
  await expect(page.getByRole('button', {name: 'Comment on this block', exact: true})).toBeVisible()
  expect(await page.evaluate(() => window.TEST_EDITOR.getSelectedText())).toBe(selectedText)
})
