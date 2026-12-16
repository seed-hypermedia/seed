import {expect, test} from '@playwright/test'

test.beforeEach(async ({page}) => {
  await page.goto('/?sidebar')
})

test('follows Card order and opens the latest whole document', async ({page}) => {
  const sidebar = page.getByRole('complementary', {name: 'Document navigation'})
  await expect(
    sidebar
      .getByRole('treeitem')
      .getByRole('link')
      .filter({hasText: /^(Guides|Install Seed)$/}),
  ).toHaveText(['Guides', 'Install Seed'])
  await sidebar.getByRole('link', {name: 'Document Install Seed', exact: true}).click()
  await expect(page.getByLabel('Navigation destination')).toHaveText(
    'hm://navigation-fixture/reference/install | latest=true | version=',
  )
  await expect(sidebar.getByRole('link', {name: 'Document Install Seed', exact: true})).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(sidebar.getByRole('link', {name: 'Unpublished draft Working draft', exact: true})).toBeHidden()
  await sidebar.getByRole('button', {name: 'Drafts', exact: true}).click()
  await expect(sidebar.getByRole('link', {name: 'Unpublished draft Working draft', exact: true})).toBeVisible()
  await sidebar.getByRole('button', {name: 'Expand Guides'}).click()
  await expect(sidebar.getByRole('link', {name: /^Document Archive/})).toBeVisible()
  await page.getByRole('button', {name: 'Inspect requests'}).click()
  const requests: string[] = JSON.parse((await page.getByLabel('Info requests').textContent()) ?? '[]')
  // Home, its ordered siblings, then the newly expanded group; no per-row or full document reads.
  expect(requests).toEqual([
    'BatchDocumentInfo hm://navigation-fixture',
    'BatchDocumentInfo hm://navigation-fixture/guides hm://navigation-fixture/reference/install',
    'BatchDocumentInfo hm://navigation-fixture/archive',
  ])
  const directoryRequests = JSON.parse((await page.getByLabel('Directory requests').textContent()) ?? '[]')
  // The separate All documents count reads the directory, not the navigation branches.
  // StrictMode mounts it twice in the development harness.
  expect(new Set(directoryRequests)).toEqual(new Set(['AllDescendants /']))
})

test('updates navigation from the published info cache and follows moved targets', async ({page}) => {
  const sidebar = page.getByRole('complementary', {name: 'Document navigation'})
  await expect(sidebar.getByRole('link', {name: 'Document Install Seed', exact: true})).toBeVisible()
  await page.getByRole('button', {name: 'Publish new Home version'}).click()
  await expect(sidebar.getByRole('link', {name: 'Document Install Seed', exact: true})).toHaveCount(0)
  await expect(
    sidebar
      .getByRole('treeitem')
      .getByRole('link')
      .filter({hasText: /^(Archive|Guides)$/}),
  ).toHaveText(['Archive', 'Guides'])
  await page.getByRole('button', {name: 'Link moved page'}).click()
  await sidebar.getByRole('link', {name: 'Document Install Seed', exact: true}).click()
  await expect(page.getByLabel('Navigation destination')).toHaveText(
    'hm://navigation-fixture/reference/install | latest=true | version=',
  )
})

test('keeps pages without Cards reachable through search only', async ({page}) => {
  const sidebar = page.getByRole('complementary', {name: 'Document navigation'})
  await expect(sidebar.getByRole('link', {name: 'Document Unlisted page', exact: true})).toHaveCount(0)
  await sidebar.getByRole('button', {name: 'Filter documents', exact: true}).click()
  await sidebar.getByRole('textbox', {name: 'Filter documents'}).fill('Unlisted')
  await sidebar.getByRole('link', {name: 'Document Unlisted page', exact: true}).click()
  await expect(page.getByLabel('Navigation destination')).toHaveText(
    'hm://navigation-fixture/hidden | latest=true | version=',
  )
})

test('expands cross-path navigation and stops ancestor cycles', async ({page}) => {
  const sidebar = page.getByRole('complementary', {name: 'Document navigation'})
  await sidebar.getByRole('button', {name: 'Expand Install Seed', exact: true}).click()
  await sidebar.getByRole('button', {name: 'Expand Guides', exact: true}).last().click()
  await expect(sidebar.getByRole('link', {name: /^Document Archive/})).toBeVisible()
  await expect(sidebar.getByRole('link', {name: 'Home', exact: true})).toHaveCount(1)
})
