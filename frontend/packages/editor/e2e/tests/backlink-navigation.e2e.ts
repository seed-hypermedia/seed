import {expect, test, type Page} from '@playwright/test'

const comment = (id: string, targetFragment = 'p-ext') => ({
  source: `hm://alice/${id}`,
  sourceDocument: 'hm://bafy-editmode-doc',
  sourceType: 'Comment',
  sourceContext: 'quote',
  targetFragment,
})
const documentCitation = {
  source: 'hm://alice/source-document',
  sourceType: 'Ref',
  sourceContext: 'citing-block',
  targetFragment: 'p-ext',
}

async function setup(page: Page, records: unknown[]) {
  await page.addInitScript((records) => {
    ;(window as any).CITATION_TEST_RECORDS = records
    ;(window as any).CITATION_TEST_DOCUMENTS = {
      'hm://alice/source-document': {
        version: 'v1',
        metadata: {name: 'source-document'},
        authors: [],
        content: [
          {
            block: {
              id: 'citing-block',
              type: 'Paragraph',
              text: 'Citing text that explains this reference.',
              attributes: {},
            },
          },
        ],
      },
    }
    ;(window as any).CITATION_TEST_COMMENTS = ['first', 'second'].map((id) => ({
      id: `alice/${id}`,
      author: 'alice',
      content: [{block: {id, type: 'Paragraph', text: `${id} comment`, attributes: {}}}],
    }))
  }, records)
  await page.goto('/?real=1&fixture=withExternalLink&citations=1')
  await page.waitForFunction(() => !!window.TEST_EDITOR)
  return page.locator('.bn-supernumber-badge[data-block-id="p-ext"]')
}

test('one whole-block comment opens its thread directly without a block-discussions route', async ({page}) => {
  const badge = await setup(page, [comment('first')])
  await expect(badge).toHaveText('1')
  await badge.click()
  await expect
    .poll(() => page.evaluate(() => (window as any).TEST_OPEN_ROUTE?.[0]?.[0]?.panel))
    .toMatchObject({key: 'comments', openComment: 'alice/first'})
  expect(await page.evaluate(() => (window as any).TEST_OPEN_ROUTE[0][0].panel.targetBlockId)).toBeUndefined()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('one whole-block document backlink opens the citing block', async ({page}) => {
  const badge = await setup(page, [documentCitation])
  await badge.click()
  await expect.poll(() => page.evaluate(() => (window as any).TEST_OPEN_URL?.[0])).toMatchObject({newWindow: true})
  expect(await page.evaluate(() => (window as any).TEST_OPEN_URL[0].url)).toContain('#citing-block')
  expect(await page.evaluate(() => (window as any).TEST_OPEN_URL[0].url)).toContain('source-document')
})

test('several backlinks show the existing chooser beside the number and open the selected source', async ({page}) => {
  const badge = await setup(page, [comment('first'), comment('second'), documentCitation])
  await expect(badge).toHaveText('3')
  await expect(badge).toHaveAttribute('title', 'References: 2 comments and 1 document reference')
  await badge.hover()
  const actions = page.locator('[data-bn-block-hover-actions="true"]')
  await expect(actions.getByRole('button')).toHaveCount(2)
  await expect(actions.getByRole('button', {name: 'Copy link to block', exact: true})).toBeVisible()
  await expect(actions.getByRole('button', {name: 'Comment on this block', exact: true})).toBeVisible()
  await expect(actions).toHaveText('')
  await badge.focus()
  await page.keyboard.press('Enter')
  const chooser = page.getByRole('dialog', {name: 'References', exact: true})
  await expect(chooser.getByText('References (3)', {exact: true})).toBeVisible()
  await expect(chooser.getByRole('button')).toHaveCount(3)
  await expect(chooser.getByRole('button', {name: /first comment/})).toBeVisible()
  await expect(chooser.getByRole('button', {name: /second comment/})).toBeVisible()
  await expect(chooser.getByRole('button', {name: /source-document/})).toBeVisible()
  await expect(chooser.getByText('Citing text that explains this reference.', {exact: true})).toBeVisible()
  await expect(chooser.getByText('Block citing-block', {exact: true})).toHaveCount(0)
  expect(Math.abs((await chooser.boundingBox())!.y - (await badge.boundingBox())!.y)).toBeLessThan(80)
  await page.keyboard.press('Escape')
  await expect(chooser).toHaveCount(0)
  await expect(badge).toBeFocused()
  expect(await page.evaluate(() => (window as any).TEST_OPEN_ROUTE ?? [])).toEqual([])
  await badge.click()
  await chooser.getByRole('button', {name: /second comment/}).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).TEST_OPEN_ROUTE?.[0]?.[0]?.panel.openComment))
    .toBe('alice/second')
  await expect(chooser).toHaveCount(0)
})

test('fragment highlights use the same chooser limited to references to that fragment', async ({page}) => {
  const badge = await setup(page, [comment('first', 'p-ext[0:10]'), comment('second', 'p-ext[0:10]'), documentCitation])
  await expect(badge).toHaveText('3')
  await page.locator('[data-citation-fragment="true"]').first().click()
  const chooser = page.getByRole('dialog', {name: 'References', exact: true})
  await expect(chooser.getByText('References (2)', {exact: true})).toBeVisible()
  await expect(chooser.getByRole('button')).toHaveCount(2)
  await expect(chooser.getByRole('button', {name: /first comment/})).toBeVisible()
  await expect(chooser.getByRole('button', {name: /second comment/})).toBeVisible()
})

test('repeated references to one source count once and fragment clicks still open that source', async ({page}) => {
  const badge = await setup(page, [comment('first', 'p-ext[0:10]'), comment('first', 'p-ext[2:12]')])
  await expect(badge).toHaveText('1')
  await page.locator('[data-citation-fragment="true"]').nth(1).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).TEST_OPEN_ROUTE?.[0]?.[0]?.panel.openComment))
    .toBe('alice/first')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})
