import {expect, test} from '@playwright/test'

// In the center layout the top-nav links (plus the overflow trigger when
// present) must be centered under the logo within 1px, and the owner-only
// "Add or edit links" button must sit to the right of that group without being
// clipped. The harness (TestSiteHeader.tsx) reads `layout=center` and
// `editNav=1` from the URL so the same page exercises every variation.
const measure = () => {
  const header = document.querySelector('header')!
  const logoAnchor = header.querySelector('a[data-resourceid]')! as HTMLAnchorElement
  const logoRect = logoAnchor.getBoundingClientRect()
  const logoCenter = (logoRect.left + logoRect.right) / 2
  // The nav container is the element carrying the `group/nav` class.
  const navContainer = header.querySelector('[class*="group/nav"]')! as HTMLElement
  const navRect = navContainer.getBoundingClientRect()
  // Visible nav links: anchors inside the nav container, excluding the hidden
  // measurement copy (`.pointer-events-none`). The centered unit is the link
  // item wrapper (the flex child containing the anchor), measured at the same
  // level as the overflow trigger so the group's bounds are consistent.
  const allAnchors = Array.from(navContainer.querySelectorAll('a')) as HTMLAnchorElement[]
  const visibleAnchors = allAnchors.filter((a) => !a.closest('.pointer-events-none'))
  const linkItems = visibleAnchors.map((a) => (a.parentElement as HTMLElement) || a)
  // The overflow trigger button: any button inside the nav container other than
  // the "Add or edit links" edit pane button, excluding the hidden copy.
  const allButtons = Array.from(navContainer.querySelectorAll('button')) as HTMLButtonElement[]
  const overflowTrigger = allButtons.find(
    (b) => !b.closest('.pointer-events-none') && !b.textContent?.includes('Add or edit links'),
  )
  // The centered group is the link items plus the overflow trigger when
  // present; its center is the midpoint of the union of their rects.
  const groupRects = linkItems.map((el) => el.getBoundingClientRect())
  if (overflowTrigger) groupRects.push(overflowTrigger.getBoundingClientRect())
  const minLeft = Math.min(...groupRects.map((r) => r.left))
  const maxRight = Math.max(...groupRects.map((r) => r.right))
  const groupCenter = (minLeft + maxRight) / 2
  // The edit-nav pane button (mirrors HeaderAddLink's label).
  const paneBtn = allButtons.find((b) => b.textContent?.includes('Add or edit links'))
  const paneRect = paneBtn ? paneBtn.getBoundingClientRect() : null
  return {
    logoCenter: +logoCenter.toFixed(2),
    groupCenter: +groupCenter.toFixed(2),
    delta: +(groupCenter - logoCenter).toFixed(2),
    linkCount: visibleAnchors.length,
    hasOverflow: !!overflowTrigger,
    groupRight: +maxRight.toFixed(2),
    pane: paneRect
      ? {left: +paneRect.left.toFixed(2), right: +paneRect.right.toFixed(2), width: +paneRect.width.toFixed(2)}
      : null,
    container: {left: +navRect.left.toFixed(2), right: +navRect.right.toFixed(2), width: +navRect.width.toFixed(2)},
  }
}

async function setup(page: import('@playwright/test').Page, url: string) {
  await page.goto(url, {waitUntil: 'networkidle'})
  await page.locator('header a[data-resourceid] p').waitFor()
  await page
    .locator('header a')
    .filter({hasNot: page.locator('[data-resourceid]')})
    .first()
    .waitFor()
  await page.evaluate(() => document.fonts.ready)
  return page.evaluate(measure)
}

// Tight tolerance: the asymmetric container padding is symmetric in the center
// layout, so the group should sit exactly under the logo.
const CENTER_TOLERANCE = 1

test.describe('center layout: nav links centered under the logo', () => {
  test('A: centered nav links ignore the Add or edit links button', async ({page}) => {
    await page.setViewportSize({width: 1280, height: 400})
    const data = await setup(page, '/site-header.html?layout=center&editNav=1')
    expect(Math.abs(data.delta)).toBeLessThanOrEqual(CENTER_TOLERANCE)
    // The edit button sits to the right of the centered group.
    expect(data.pane!.left).toBeGreaterThanOrEqual(data.groupRight)
    // The edit button is not clipped by the nav container.
    expect(data.pane!.right).toBeLessThanOrEqual(data.container.right)
  })

  test('B: centered nav links without the edit button', async ({page}) => {
    await page.setViewportSize({width: 1280, height: 400})
    const data = await setup(page, '/site-header.html?layout=center')
    expect(Math.abs(data.delta)).toBeLessThanOrEqual(CENTER_TOLERANCE)
  })

  test('C: button stays visible beside links when items overflow', async ({page}) => {
    await page.setViewportSize({width: 900, height: 400})
    const data = await setup(page, '/site-header.html?layout=center&editNav=1')
    // At 900px some nav items must overflow into the dropdown.
    expect(data.hasOverflow).toBe(true)
    expect(Math.abs(data.delta)).toBeLessThanOrEqual(CENTER_TOLERANCE)
    expect(data.pane!.left).toBeGreaterThanOrEqual(data.groupRight)
    expect(data.pane!.right).toBeLessThanOrEqual(data.container.right)
  })
})
