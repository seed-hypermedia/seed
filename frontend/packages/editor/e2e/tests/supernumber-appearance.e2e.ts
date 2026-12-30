import {expect, test} from '@playwright/test'

test.beforeEach(async ({page}) => {
  await page.goto('/?real=1&fixture=withExternalLink&badges=1')
  await page.waitForFunction(() => !!window.TEST_EDITOR)
})

test('supernumbers render as circular badges in the UI sans font', async ({page}) => {
  const badge = page.locator('.bn-supernumber-badge[data-block-id="p-ext"]')
  await expect(badge).toBeVisible()

  const result = await page.evaluate(() => {
    const badge = document.querySelector<HTMLElement>('.bn-supernumber-badge[data-block-id="p-ext"]')
    if (!badge) throw new Error('badge not found')

    const rect = badge.getBoundingClientRect()
    const cs = getComputedStyle(badge)
    const width = rect.width
    const height = rect.height
    const radius = parseFloat(cs.borderTopLeftRadius)

    // Probe spans resolve the same CSS custom properties the Tailwind
    // `font-sans` and `text-muted-foreground` utilities resolve to, so the
    // comparison is robust against quote/whitespace differences in the raw
    // variable strings.
    const fontProbe = document.createElement('span')
    fontProbe.style.fontFamily = 'var(--font-sans)'
    document.body.appendChild(fontProbe)
    const probeFont = getComputedStyle(fontProbe).fontFamily

    const colorProbe = document.createElement('span')
    colorProbe.style.color = 'var(--muted-foreground)'
    document.body.appendChild(colorProbe)
    const probeColor = getComputedStyle(colorProbe).color

    const badgeFont = cs.fontFamily
    const badgeColor = cs.color

    fontProbe.remove()
    colorProbe.remove()

    return {
      width,
      height,
      radius,
      badgeFont,
      probeFont,
      badgeColor,
      probeColor,
    }
  })

  // Circular: width and height match within 0.5px, and the corner radius is at
  // least half the width (a true circle).
  expect(Math.abs(result.width - result.height)).toBeLessThanOrEqual(0.5)
  expect(result.radius).toBeGreaterThanOrEqual(result.width / 2)

  // Font: the badge uses the UI sans stack, not the inherited serif body font.
  expect(result.badgeFont).toEqual(result.probeFont)

  // Color: the badge uses the muted-foreground token, not the default
  // foreground text color.
  expect(result.badgeColor).toEqual(result.probeColor)
})
