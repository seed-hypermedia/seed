import {expect, test} from '@playwright/test'

function svgDataUrl(color: string, label: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="500" viewBox="0 0 900 500"><rect width="900" height="500" fill="${color}"/><text x="450" y="270" font-family="sans-serif" font-size="72" text-anchor="middle" fill="white">${label}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

test('opens the ramka media lightbox, navigates images and video, zooms, and closes', async ({page}) => {
  await page.goto('/?real=1&fixture=allBlocks')
  await page.waitForSelector('[data-id="blk-image"] img')
  await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))

  await page.evaluate(
    ({first, second}) => {
      const editor = window.TEST_EDITOR.editor
      if (!editor) throw new Error('Editor not ready')
      editor.updateBlock('blk-image', {props: {url: first, name: 'first-lightbox-test'}})
      editor.insertBlocks(
        [
          {
            type: 'image',
            props: {url: second, name: 'second-lightbox-test'},
            content: [{type: 'text', text: 'Second caption', styles: {}}],
          },
        ],
        'blk-image',
        'after',
      )
    },
    {first: svgDataUrl('#2457d6', 'ONE'), second: svgDataUrl('#c43b62', 'TWO')},
  )

  const firstImage = page.locator('[data-id="blk-image"] [data-ramka-trigger] img')
  await expect(firstImage).toBeVisible()
  const videoBlock = page.locator('[data-id="blk-video"]')
  const inlineVideo = videoBlock.locator('video')
  await expect(inlineVideo).toBeVisible()

  await videoBlock.hover()
  await expect(videoBlock.getByRole('button', {name: /Open video in gallery/})).toHaveCount(0)
  // Clicking the player still controls playback without opening the gallery.
  await inlineVideo.click()
  await expect(page.locator('[role="dialog"][data-open]')).toHaveCount(0)

  await inlineVideo.evaluate((video) => (video as HTMLVideoElement).play())
  await expect.poll(() => inlineVideo.evaluate((video) => (video as HTMLVideoElement).paused)).toBe(false)

  await firstImage.dblclick()

  const dialog = page.locator('[role="dialog"][data-open]')
  await expect(dialog).toBeVisible()
  await expect(page.locator('[data-ramka-counter]')).toHaveText('1 / 3')
  await expect(page.locator('[data-ramka-caption]')).toHaveText('the caption')
  await expect(page.getByRole('button', {name: 'Close media gallery'})).toBeVisible()
  await expect(page.getByRole('button', {name: 'Zoom in'})).toBeVisible()

  await page.keyboard.press('ArrowRight')
  await expect(page.locator('[data-ramka-counter]')).toHaveText('2 / 3')
  await expect(page.locator('[data-ramka-caption]')).toHaveText('Second caption')

  await page.keyboard.press('ArrowRight')
  await expect(page.locator('[data-ramka-counter]')).toHaveText('3 / 3')
  await expect(dialog.locator('video')).toBeVisible()
  await expect.poll(() => inlineVideo.evaluate((video) => (video as HTMLVideoElement).paused)).toBe(true)

  await page.getByRole('button', {name: 'Zoom in'}).click()
  await expect(dialog).toHaveAttribute('data-zoomed', '')

  await page.keyboard.press('Escape')
  await expect(page.locator('[role="dialog"][data-open]')).toHaveCount(0)
})

test('readers have native video controls without a floating gallery button', async ({page}) => {
  await page.goto('/?real=1&fixture=allBlocks&readOnly=1')
  const block = page.locator('[data-id="blk-video"]')
  await expect(block.locator('video')).toHaveJSProperty('controls', true)
  await block.hover()
  await expect(block.getByRole('button', {name: /Open video in gallery/})).toHaveCount(0)
  await expect(block.getByRole('button', {name: 'Video options'})).toBeVisible()
})
