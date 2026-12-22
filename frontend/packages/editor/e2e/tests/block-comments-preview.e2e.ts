import {expect, test} from '@playwright/test'

test('keeps a tall source quote compact above block comments and expands it on demand', async ({page}) => {
  await page.addInitScript(() => {
    ;(window as any).BLOCK_COMMENTS_REVIEW = true
  })
  await page.goto('/gallery.html')
  const panel = page.getByTestId('block-comments-panel')
  const quote = panel.locator('[data-content-type="embed"][data-url$="#long-source"]')
  const comment = panel.getByText('Root comment', {exact: true})
  const expand = panel.getByRole('button', {name: 'Show full block', exact: true})
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(comment).toBeInViewport()
  expect((await quote.boundingBox())!.height).toBeLessThanOrEqual(40)
  expect((await comment.boundingBox())!.y - (await panel.boundingBox())!.y).toBeLessThan(200)

  const composer = panel.getByTestId('thread-composer').locator('[contenteditable="true"]')
  await panel.getByRole('button', {name: 'Write a Reply', exact: true}).click()
  await composer.fill('My unfinished reply')
  await expand.click()
  const collapse = panel.getByRole('button', {name: 'Hide full block', exact: true})
  await expect(collapse).toHaveAttribute('aria-expanded', 'true')
  expect((await quote.boundingBox())!.height).toBeGreaterThan(page.viewportSize()!.height)
  await expect(composer).toHaveText('My unfinished reply')

  // The same disclosure is accessible without clicking the source link.
  await collapse.focus()
  await page.keyboard.press('Enter')
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(comment).toBeInViewport()
  await expect(composer).toHaveText('My unfinished reply')
  expect(await page.evaluate(() => (window as any).GALLERY_NAVIGATION)).toEqual([])

  await quote.click()
  await expect
    .poll(() => page.evaluate(() => (window as any).GALLERY_NAVIGATION.at(-1)?.route.id.blockRef))
    .toBe('long-source')
})
