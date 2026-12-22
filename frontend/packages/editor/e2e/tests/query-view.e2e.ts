import {expect, test} from '@playwright/test'

for (const fixture of ['queryAtEnd', 'externalQueryAtEnd']) {
  test(`edits a trailing ${fixture} in place with live settings and one-step undo`, async ({page}) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto('/?real=1&fixture=' + fixture)
    await page.waitForFunction(() => window.TEST_EDITOR && window.TEST_MACHINE)
    const blocks = () => page.evaluate(() => window.TEST_EDITOR.getBlocks())
    expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(false)
    const collection = page.getByTestId('collection-results')
    const actions = collection.getByRole('button', {name: 'Collection options'})
    const form = page.getByRole('dialog', {name: 'Edit Embed'})
    const edit = async () => {
      await actions.click()
      await page.getByRole('menuitem', {name: 'Edit embed'}).click()
      await expect(form.getByRole('radio', {name: 'Collection', exact: true})).toBeChecked()
    }
    const view = form.getByRole('radiogroup', {name: 'Default view'})
    await expect(actions).toHaveCount(1)
    await expect(collection.getByText('QueryDocOne', {exact: true})).toBeVisible()
    await edit()
    const before = await blocks()
    await view.getByRole('radio', {name: 'List'}).click()
    await form.getByRole('switch', {name: 'Limit the number of documents'}).click()
    await form.getByRole('spinbutton', {name: 'Document limit'}).fill('5')
    const live = await blocks()
    expect(live[1]).toMatchObject({type: 'query', props: {style: 'List', queryLimit: '5'}})
    expect(live[1]!.props.queryIncludes).toEqual(before[1]!.props.queryIncludes)
    await page.keyboard.press('Escape')
    await expect(form).toBeHidden()
    expect(await blocks()).toEqual(live)
    await expect(page.locator('.ProseMirror').first()).toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    expect(await blocks()).toEqual(before)
    for (const style of ['Table', 'List', 'Card']) {
      await edit()
      await view.getByRole('radio', {name: style === 'Card' ? 'Cards' : style, exact: true}).click()
      await form.getByRole('button', {name: 'Done'}).click()
      await expect(form).toBeHidden()
      const block = (await blocks())[1]!
      expect(block.id).toBe('query-at-end')
      expect(block).toMatchObject({type: 'query', props: {style}})
      expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(true)
      await expect(page.getByRole('heading', {name: 'Issues', exact: true})).toBeVisible()
      await expect(collection.getByText('QueryDocOne', {exact: true})).toBeVisible()
      await expect(collection.getByText('QueryDocTwo', {exact: true})).toBeVisible()
    }
    expect(errors).toEqual([])
    const ids = (await blocks()).map((block) => block.id)
    expect(ids.slice(0, 2)).toEqual(['query-heading', 'query-at-end'])
    expect(new Set(ids).size).toBe(ids.length)
  })
}

test('keeps advanced settings usable in a small viewport and restores a converted Query on undo', async ({page}) => {
  await page.goto('/?real=1&fixture=queryAtEnd')
  await page.waitForFunction(() => window.TEST_MACHINE && window.TEST_EDITOR)
  const actions = page.getByRole('button', {name: 'Collection options'})
  await actions.click()
  await page.getByRole('menuitem', {name: 'Edit embed'}).click()
  const form = page.getByRole('dialog', {name: 'Edit Embed'})
  await expect(form.getByRole('combobox', {name: 'From'})).toBeFocused()
  const before = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[1])
  await page.setViewportSize({width: 360, height: 420})
  await form.getByText('More options').click()
  await expect(form.getByRole('switch', {name: 'Show banner'})).toBeVisible()
  expect(
    await form.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return (
        rect.left >= 0 &&
        rect.top >= 0 &&
        rect.right <= innerWidth &&
        rect.bottom <= innerHeight &&
        el.scrollWidth === el.clientWidth
      )
    }),
  ).toBe(true)
  await form.getByRole('button', {name: 'Clear document'}).click()
  await form.getByRole('combobox', {name: 'Search documents'}).fill('hm://other/Assets')
  await form.getByRole('option', {name: /Assets/}).click()
  await expect(form.getByText('Collection · 30 documents')).toBeVisible()
  await expect(form.getByRole('radiogroup', {name: 'Show as'}).getByRole('radio')).toHaveText([
    'Card',
    'Link',
    'Mention',
    'Button',
    'Collection',
    'Embed link',
  ])
  await form.getByRole('radio', {name: 'Card', exact: true}).click()
  await form.getByRole('button', {name: 'Done'}).click()
  await expect(form).toBeHidden()
  expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[1])).toMatchObject({
    type: 'embed',
    id: 'query-at-end',
    props: {view: 'Card', url: 'hm://other/Assets'},
  })
  await expect(page.locator('.ProseMirror').first()).toBeFocused()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(actions).toBeVisible()
  expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[1])).toEqual(before)
})

test('saves author filters and sort together, then reopens the settings', async ({page}) => {
  await page.goto('/?real=1&fixture=externalQueryAtEnd')
  await page.waitForFunction(() => window.TEST_MACHINE && window.TEST_EDITOR)
  const form = page.getByRole('dialog', {name: 'Edit Embed'})
  const edit = async () => {
    await page.getByRole('button', {name: 'Collection options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    await form.getByText('More options').click()
  }
  await edit()
  await form.getByPlaceholder('Search profile name…').fill('Ali')
  await page.getByText('Add "Alice"', {exact: true}).click()
  await expect(form.getByText('Alice', {exact: true})).toBeVisible()
  await form.getByLabel('Sort order').selectOption({label: 'Title (A–Z)'})
  await form.getByRole('button', {name: 'Done'}).click()
  await expect(form).toBeHidden()
  const block = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[1]!)
  expect(block.type).toBe('query')
  expect(JSON.parse(block.props.queryFilters!)).toEqual([{type: 'Author', uid: 'author-a'}])
  expect(JSON.parse(block.props.querySort!)).toEqual([{term: 'title', reverse: false}])
  await edit()
  await expect(form.getByText('Alice', {exact: true})).toBeVisible()
  await expect(form.getByLabel('Sort order').locator('option:checked')).toHaveText('Title (A–Z)')
})
