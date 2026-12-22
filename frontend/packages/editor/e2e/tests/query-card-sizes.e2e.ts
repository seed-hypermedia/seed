import {expect, test, type Page} from '@playwright/test'

const titles = [
  'Stories',
  'Research',
  'Workflows',
  'Onboarding guide for new team members joining the design and engineering groups',
  'Release notes',
  'Glossary',
]

function card(page: Page, blockId: string, title: string) {
  // The stretched link that carries a card's navigation is a direct child of the card root.
  return page.locator(`[data-id="${blockId}"] a[aria-label="${title}"]`).locator('..')
}

async function cardHeights(page: Page, blockId: string) {
  const heights: number[] = []
  for (const title of titles) {
    const box = await card(page, blockId, title).boundingBox()
    heights.push(Math.round(box?.height ?? 0))
  }
  return heights
}

test.beforeEach(async ({page}) => {
  await page.setViewportSize({width: 1280, height: 1600})
  await page.goto('/?real=1&fixture=queryCards')
  await page.waitForFunction(() => window.TEST_EDITOR && window.TEST_MACHINE)
  for (const blockId of ['query-grid', 'query-rows']) {
    await expect(card(page, blockId, 'Glossary')).toBeVisible()
  }
})

test('grid cards keep the same 264px height whatever their cover and summary', async ({page}) => {
  expect(await cardHeights(page, 'query-grid')).toEqual(titles.map(() => 264))
})

test('horizontal cards keep the same 104px height whatever their cover and summary', async ({page}) => {
  expect(await cardHeights(page, 'query-rows')).toEqual(titles.map(() => 104))
})

test('a fixed height card does not clip its title, summary and badges', async ({page}) => {
  for (const blockId of ['query-grid', 'query-rows']) {
    for (const title of titles) {
      // The block holding the title, summary and badges.
      const content = card(page, blockId, title).getByText(title, {exact: true}).locator('..')
      const overflow = await content.evaluate((element) => element.scrollHeight - element.clientHeight)
      expect(overflow, `${blockId} › ${title}`).toBeLessThanOrEqual(0)
    }
  }
})

test('a card without a cover fills the cover space with its icon panel', async ({page}) => {
  for (const blockId of ['query-grid', 'query-rows']) {
    const cover = await card(page, blockId, 'Stories').getByTestId('document-card-thumbnail').boundingBox()
    for (const title of ['Workflows', 'Glossary']) {
      const panel = await card(page, blockId, title).getByTestId('document-card-thumbnail').boundingBox()
      expect(
        {width: Math.round(panel?.width ?? 0), height: Math.round(panel?.height ?? 0)},
        `${blockId} › ${title}`,
      ).toEqual({width: Math.round(cover?.width ?? 0), height: Math.round(cover?.height ?? 0)})
    }
  }
})

test('every card shows its comment and backlink counts, including zero', async ({page}) => {
  for (const blockId of ['query-grid', 'query-rows']) {
    for (const title of titles) {
      const counts = card(page, blockId, title).getByTestId('selected-attribute-counts')
      await expect(counts.getByRole('button', {name: /View discussions \(\d+\)/})).toBeVisible()
      await expect(counts.getByTitle('Backlinks')).toBeVisible()
    }
  }
  await expect(card(page, 'query-grid', 'Stories').getByRole('button', {name: 'View discussions (14)'})).toBeVisible()
  await expect(card(page, 'query-grid', 'Workflows').getByTitle('Backlinks')).toHaveText('0')
})
