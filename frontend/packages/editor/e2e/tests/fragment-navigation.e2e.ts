import {expect, test} from '@playwright/test'

for (const scroll of ['window', 'nested']) {
  test(`reveals a fragment in a tall block when the ${scroll} scrolls`, async ({page}) => {
    await page.goto(`/?real=1&fixture=longFragment&scroll=${scroll}`)
    await page.waitForFunction(() => !!window.TEST_EDITOR)
    const source = page.locator('[data-node-type="blockNode"][data-id="long-fragment"]')
    await expect(source).toBeVisible()
    const open = page.getByRole('button', {name: 'Open quoted fragment'})
    await open.click()
    const fragment = source.locator('[data-range-focus="true"]').first()
    const fragmentPosition = () =>
      fragment.evaluate((element) => {
        const container = element.closest('[data-testid="editor-container"]')!
        const nested = getComputedStyle(container).overflowY === 'auto'
        const top = nested ? container.getBoundingClientRect().top : 0
        return element.getBoundingClientRect().top - top
      })
    await expect.poll(fragmentPosition).toBeGreaterThanOrEqual(0)
    await expect.poll(fragmentPosition).toBeLessThan(40)
    expect((await source.boundingBox())!.y).toBeLessThan(-500)

    // A fresh text selection clears the visual highlight. Reopening the same
    // reference must restore it and navigate even though its offsets are unchanged.
    await page.evaluate(() => {
      window.TEST_EDITOR.editor!._tiptapEditor.commands.setTextSelection({from: 2, to: 7})
      const container = document.querySelector('[data-testid="editor-container"]')!
      container.scrollTo({top: 0, behavior: 'instant'})
      window.scrollTo({top: 0, behavior: 'instant'})
    })
    await open.click()
    await expect(fragment).toBeVisible()
    await expect.poll(fragmentPosition).toBeLessThan(40)
  })
}
