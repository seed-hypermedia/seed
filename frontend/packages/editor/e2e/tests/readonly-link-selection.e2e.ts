import {expect, test, type Page} from '@playwright/test'

/**
 * Regression coverage for the read-only document viewer bug where drag-selecting
 * text that starts in plain text and ends inside a link (or selecting part of a
 * link) opened the link on mouseup. Selecting text must only select; a plain
 * click on the link must still navigate.
 *
 * The embed gallery harness (`/gallery.html`) renders a read-only viewer with a
 * fixture `openUrl` that records navigations on `window.GALLERY_NAVIGATION`
 * instead of changing the page URL.
 *
 * These tests use only real mouse input (`page.mouse.move/down/move/up`) — no
 * synthetic clicks or selection restoration. In a real browser (and in CI's
 * headed Chromium with xvfb), a drag-select that ends inside a link fires a
 * `click` on the common ancestor (or the anchor) on mouseup; the fix in
 * `clickHandler` guards against that by checking the DOM selection.
 */

declare global {
  interface Window {
    GALLERY_NAVIGATION: Array<{url?: string; route?: any; newWindowRoute?: any; replace?: boolean}>
  }
}

const CASE_SELECTOR = '[data-case="Read-only web link"]'
const LINK_HREF = 'https://example.com/pr/1590'

async function gotoGallery(page: Page) {
  await page.goto('/gallery.html')
  await page.locator(`${CASE_SELECTOR} .ProseMirror`).waitFor()
  await page.evaluate(() => {
    window.GALLERY_NAVIGATION = []
  })
  // Scroll the read-only web link section into view so the link text is
  // on-screen for real-mouse drags.
  await page.locator(CASE_SELECTOR).scrollIntoViewIfNeeded()
}

/**
 * Resolve the center of a character slice in the read-only web link paragraph.
 * `where` picks the text node ("plain" = the leading plain text, "link" = the
 * anchor text, "trailing" = the plain text after the link) and `offset`/`length`
 * select a character slice.
 */
async function pointInText(
  page: Page,
  where: 'plain' | 'link' | 'trailing',
  offset: number,
  length: number,
): Promise<{x: number; y: number}> {
  return page.evaluate(
    ([selector, where, offset, length]) => {
      const section = document.querySelector(selector)!
      const paragraph = section.querySelector('.ProseMirror p')!
      const anchor = paragraph.querySelector('a[href]') as HTMLAnchorElement | null
      let textNode: Text
      if (where === 'link') {
        if (!anchor) throw new Error('link anchor not rendered')
        textNode = Array.from(anchor.childNodes).find((n): n is Text => n.nodeType === Node.TEXT_NODE)!
      } else {
        // Plain text nodes are the non-anchor text children of the paragraph.
        // The first is the leading text ("Read the PR: "), the last is the
        // trailing text (" for details.").
        const plainNodes = Array.from(paragraph.childNodes).filter((n): n is Text => n.nodeType === Node.TEXT_NODE)
        if (where === 'plain') {
          textNode = plainNodes[0]!
        } else {
          textNode = plainNodes[plainNodes.length - 1]!
        }
      }
      const range = document.createRange()
      range.setStart(textNode, offset)
      range.setEnd(textNode, Math.min(offset + length, textNode.nodeValue!.length))
      const rect = range.getBoundingClientRect()
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}
    },
    [CASE_SELECTOR, where, offset, length] as const,
  )
}

/** Real-mouse drag from `from` to `to`. */
async function dragMouse(page: Page, from: {x: number; y: number}, to: {x: number; y: number}) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, {steps: 10})
  await page.mouse.up()
}

async function expectNoNavigation(page: Page) {
  const navigation = await page.evaluate(() => window.GALLERY_NAVIGATION)
  expect(navigation, 'selecting text must not navigate').toEqual([])
}

async function expectSelectionIncludes(page: Page, fragment: string) {
  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(selected, 'a text selection must remain').not.toBe('')
  expect(selected, 'selection must include part of the link text').toContain(fragment)
}

test.describe('Read-only link selection', () => {
  test.beforeEach(async ({page}) => {
    await gotoGallery(page)
  })

  test('drag from plain text into the link selects without navigating', async ({page}) => {
    const urlBefore = page.url()
    // Start in the leading plain text "Read the PR:" and release inside the link.
    const from = await pointInText(page, 'plain', 0, 5)
    const to = await pointInText(page, 'link', 5, 6)
    await dragMouse(page, from, to)

    await expectNoNavigation(page)
    expect(page.url(), 'page URL must not change').toBe(urlBefore)
    await expectSelectionIncludes(page, 'Embed')
  })

  test('drag from plain text through the link into trailing plain text selects without navigating', async ({page}) => {
    const urlBefore = page.url()
    // Start in the leading plain text "Read the PR:", drag across the entire
    // link, and release in the trailing plain text " for details." The anchor
    // keeps its default draggable behavior; the drag spans plain text on both
    // ends so a text selection is produced and the click fires on the common
    // ancestor (the paragraph).
    const from = await pointInText(page, 'plain', 0, 5)
    const to = await pointInText(page, 'trailing', 0, 5)
    await dragMouse(page, from, to)

    await expectNoNavigation(page)
    expect(page.url(), 'page URL must not change').toBe(urlBefore)
    await expectSelectionIncludes(page, 'Embed without automatic version pinning')
  })

  test('a plain click on the link still navigates', async ({page}) => {
    const link = page.locator(`${CASE_SELECTOR} a[href="${LINK_HREF}"]`)
    await link.click()

    const navigation = await page.evaluate(() => window.GALLERY_NAVIGATION)
    expect(navigation, 'plain click must navigate the link').toHaveLength(1)
    expect(navigation[0]!.url).toBe(LINK_HREF)
  })
})
