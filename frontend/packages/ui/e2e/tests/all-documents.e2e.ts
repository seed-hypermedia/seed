import {expect, test} from '@playwright/test'

test('bounds rendering for 10,000 documents and keeps distant results reachable', async ({page}) => {
  await page.goto('/all-documents.html')
  await expect(page.getByText('10000 documents', {exact: true})).toBeVisible()
  const titles = page.locator('tbody button').filter({hasText: /^Page /})
  await expect(titles.first()).toHaveText('Page 00000')
  expect(await titles.count()).toBeLessThan(100)
  await page.screenshot({path: test.info().outputPath('all-documents-after.png')})
  await expect(page.getByRole('table')).toHaveAttribute('aria-rowcount', '10001')
  const scroller = page.locator('[data-virtuoso-scroller]')
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(page.getByRole('button', {name: 'Page 09999', exact: true})).toBeVisible()
  expect(await titles.count()).toBeLessThan(100)
  await expect(
    page.getByRole('row').filter({has: page.getByRole('button', {name: 'Page 09999', exact: true})}),
  ).toHaveAttribute('aria-rowindex', '10001')
  await page.getByRole('button', {name: 'Page 09999', exact: true}).click({modifiers: ['Shift']})
  await expect(page.getByLabel('Navigation destination')).toContainText('/09900/09999 new window')
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('Page 05001')
  await expect(titles).toHaveText(['Page 05001'])
  await expect(titles).toBeVisible()
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('')
  await page.getByRole('columnheader', {name: 'Title'}).getByRole('button').click()
  await page.getByRole('columnheader', {name: 'Title'}).getByRole('button').click()
  await expect(titles.first()).toHaveText('Page 09999')
})

test('does not request author profiles for hidden columns', async ({page}) => {
  await page.goto('/all-documents.html')
  await expect(page.getByText('10000 documents', {exact: true})).toBeVisible()
  await page.getByRole('button', {name: 'Inspect account requests'}).click()
  await expect(page.getByLabel('Account requests')).toHaveText('["large-site"]')
})

test('keeps rows stable while scrolling results containing historical generations', async ({page}) => {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto('/all-documents.html?duplicateGenerations')
  await expect(page.getByText('2400 documents', {exact: true})).toBeVisible()
  const titles = page.locator('tbody button').filter({hasText: /^Page /})
  const scroller = page.locator('[data-virtuoso-scroller]')
  for (let pass = 0; pass < 3; pass++) {
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect(page.getByRole('button', {name: 'Page 02399', exact: true})).toBeVisible()
    await scroller.evaluate((element) => {
      element.scrollTop = 0
    })
    await expect(titles.first()).toHaveText('Page 00000')
    const names = await titles.allTextContents()
    expect(new Set(names).size).toBe(names.length)
    expect(names.length).toBeLessThan(100)
  }
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('Page 01001')
  await expect(titles).toHaveText(['Page 01001'])
  await titles.click()
  await expect(page.getByLabel('Navigation destination')).toContainText('/01000/01001')
  expect(errors.filter((message) => /same key|unique.*key/i.test(message))).toEqual([])
})

test('virtualizes expanded trees and preserves search ancestry and type filters', async ({page}) => {
  await page.goto('/all-documents.html')
  await page.getByRole('radio', {name: 'Tree', exact: true}).click()
  await page.getByRole('button', {name: 'Expand document', exact: true}).first().click()
  await expect(page.getByRole('button', {name: 'Page 00001', exact: true})).toBeVisible()
  expect(await page.locator('tbody button').count()).toBeLessThan(100)
  await page.getByRole('button', {name: 'Collapse document'}).click()
  await expect(page.getByRole('button', {name: 'Page 00001', exact: true})).toHaveCount(0)
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('Page 05001')
  await expect(page.getByRole('button', {name: 'Page 05000', exact: true})).toBeVisible()
  await expect(page.getByRole('button', {name: 'Page 05001', exact: true})).toBeVisible()
  await expect(page.getByText('1 document', {exact: true})).toBeVisible()
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('')
  await page.getByRole('radio', {name: 'Collections', exact: true}).click()
  await expect(page.getByText('100 documents', {exact: true})).toBeVisible()
})

test('keeps search, sorting and scrolling usable on mobile', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844})
  await page.goto('/all-documents.html')
  await expect(page.getByRole('button', {name: 'Page 00000', exact: true})).toBeVisible()
  expect(await page.locator('tbody button').count()).toBeLessThan(100)
  await expect(page.getByRole('columnheader', {name: 'Location'})).toBeHidden()
  await page.locator('[data-virtuoso-scroller]').evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(page.getByRole('button', {name: 'Page 09999', exact: true})).toBeVisible()
  await page.getByRole('textbox', {name: 'Search all documents'}).fill('Page 01001')
  await expect(page.getByRole('button', {name: 'Page 01001', exact: true})).toBeVisible()
})

test('retains keyboard focus when sorting', async ({page}) => {
  await page.goto('/all-documents.html')
  const sort = page.getByRole('columnheader', {name: 'Title'}).getByRole('button')
  await sort.focus()
  await page.keyboard.press('Enter')
  await expect(sort).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('tbody button').first()).toHaveText('Page 09999')
})
