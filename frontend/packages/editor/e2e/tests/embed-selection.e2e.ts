import {expect, test, type Locator, type Page} from '@playwright/test'
import {SHOW_BLOCK_MENUS_ON_HOVER} from '../../src/block-menu'

/**
 * Embed-card selection UX, verified against the REAL DocumentEditor driven by
 * the REAL document machine (harness `?real=1`), with the issue-857 document
 * shape: an unpublished draft card directly above a published card.
 *
 * These tests assert that ALL selection indicators — the ProseMirror selection,
 * the blue outline (.bn-media-selected), the side-menu block tools, and the
 * embed action strip — agree, because they all derive from the single
 * FullBlockSelection plugin state.
 */

// window.TEST_EDITOR is declared by the harness (test-app/TestEditor.tsx).
declare global {
  interface Window {
    TEST_MACHINE: any
    TEST_DRAFT_CALLS: {onOpenDraft: any[]; onDeleteDraft: any[]}
    TEST_OPEN_URL?: any[]
    TEST_OPEN_ROUTE?: [{key: string; id: {id: string}}][]
  }
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const T = window.TEST_EDITOR
    const sideMenu = document.querySelector('.side-menu') as HTMLElement | null
    const sideMenuBox = sideMenu?.getBoundingClientRect()
    return {
      pm: T.pmSelection(),
      blockTools: T.blockToolsBlockId(),
      fullBlockIds: T.fullBlockIds(),
      outline: document.querySelectorAll('.bn-media-selected').length,
      sideMenuVisible: !!sideMenuBox && sideMenuBox.width > 0 && sideMenuBox.height > 0 && sideMenuBox.y > -50,
      openDraftCalls: window.TEST_DRAFT_CALLS?.onOpenDraft.length ?? 0,
      openUrlCalls: window.TEST_OPEN_URL?.length ?? 0,
    }
  })
}

async function setupRealEditor(
  page: Page,
  opts: {fixture?: string; cursor?: number; startEditing?: boolean; documentActions?: boolean; readOnly?: boolean} = {},
) {
  const {fixture = 'draftAndPublished', cursor, startEditing = true} = opts
  const params = new URLSearchParams({fixture, real: '1'})
  if (opts.readOnly) params.set('readOnly', '1')
  if (opts.documentActions) params.set('documentActions', '1')
  if (cursor != null) params.set('cursor', String(cursor))
  await page.goto(`/?${params}`)
  await page.waitForFunction(() => !!window.TEST_EDITOR && !!window.TEST_MACHINE, {timeout: 15000})
  await page.waitForTimeout(400)
  if (startEditing && !opts.readOnly) {
    await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
    await page.waitForTimeout(300)
  }
}

async function clickEmbedBody(page: Page, blockIndex: 0 | 1) {
  // blockIndex 0 = draft card, 1 = published card (fixture order).
  const el = page.locator('[data-content-type="embed"]').nth(blockIndex === 0 ? 0 : 1)
  const box = (await el.boundingBox())!
  // With the real web theme loaded, the card center can land on the
  // published title link. Click the card body gutter so this helper exercises
  // selection, while link-specific tests can click the title directly.
  await page.mouse.click(box.x + 8, box.y + box.height / 2)
  await page.waitForTimeout(250)
}

test.describe('Document embed settings', () => {
  test('offers the Document command when the host can create child drafts', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty', documentActions: true})
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.type('/')
    await expect(page.getByText('Collection', {exact: true})).toBeVisible()
    await expect(page.getByText('Embed', {exact: true})).toBeVisible()
    await page.getByText('Document', {exact: true}).click()
    await expect(page.getByPlaceholder('Untitled document')).toBeFocused()
  })

  test('keeps comment insertion and edits the resulting embed and button through their menus', async ({page}) => {
    await page.goto('/?real=1&fixture=empty&comment=1')
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.type('/embed')
    await page.keyboard.press('Enter')
    await expect(page.getByPlaceholder('Query or input Embed URL…')).toBeVisible()
    await expect(page.getByRole('dialog', {name: 'Insert Embed'})).toHaveCount(0)

    const input = page.getByPlaceholder('Query or input Embed URL…')
    await input.fill('hm://bafy-doc-uid/Projects')
    await input.press('Enter')
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const form = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(form.getByRole('radio', {name: 'Collection'})).toHaveCount(0)
    await form.getByRole('radio', {name: 'Button'}).click()
    await form.getByLabel('Button text').fill('Review')
    await form.getByRole('button', {name: 'Done'}).click()
    await page.getByRole('button', {name: 'Review', exact: true}).click()
    await expect(page.getByTestId('hm-link-preview')).toHaveCount(0)
    await page.getByRole('button', {name: 'Button options'}).click()
    await page.getByRole('menuitem', {name: 'Edit button'}).click()
    await expect(form.getByLabel('Button text')).toHaveValue('Review')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('comment-harness')).not.toHaveAttribute('data-submitted', 'true')
  })

  for (const dismiss of ['Escape', 'Close', 'outside']) {
    test(`cancels insertion on ${dismiss} and returns the caret to the document`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'empty'})
      const editor = page.locator('.ProseMirror').first()
      await editor.click()
      await page.keyboard.type('/embed')
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
      await expect(dialog.getByRole('combobox', {name: 'From'})).toBeFocused()
      if (dismiss === 'Escape') await page.keyboard.press('Escape')
      else if (dismiss === 'Close') await dialog.getByRole('button', {name: 'Close'}).click()
      else await page.mouse.click(10, 12)
      await expect(dialog).toBeHidden()
      await expect(editor.locator('[data-content-type="embed"]')).toHaveCount(0)
      await expect(editor).toBeFocused()
      await page.keyboard.type('Keep writing')
      await expect(editor.locator('p')).toHaveText(['Keep writing', ''])
    })
  }

  for (const dismiss of ['Close', 'outside']) {
    test(`keeps live edits on ${dismiss} and undoes the entire session`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'embedCard'})
      const original = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
      await page.getByRole('button', {name: 'Subdocument options'}).click()
      await page.getByRole('menuitem', {name: 'Edit embed'}).click()
      const form = page.getByRole('dialog', {name: 'Edit Embed'})
      await form.getByRole('radio', {name: 'Link', exact: true}).click()
      await expect(page.locator('[data-id="embed-projects"] a[data-hm-link]')).toHaveText('Projects')
      await form.getByRole('radio', {name: 'Button'}).click()
      await form.getByLabel('Button text').fill('Open projects')
      // Cross ProseMirror's history grouping timeout while deciding on alignment.
      await page.waitForTimeout(600)
      await form.getByRole('radio', {name: 'Center'}).click()
      const live = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
      expect(live[0]).toMatchObject({type: 'button', props: {name: 'Open projects', alignment: 'center'}})
      if (dismiss === 'Close') await form.getByRole('button', {name: 'Close'}).click()
      else await page.mouse.click(10, 12)
      await expect(form).toBeHidden()
      expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(live)
      await expect(page.locator('.ProseMirror').first()).toBeFocused()
      await page.keyboard.press('ControlOrMeta+z')
      expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(original)
      await page.keyboard.press('ControlOrMeta+Shift+z')
      expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(live)
    })
  }

  test('dismissing an unfinished embed rejoins the text at the original cursor', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    const editor = page.locator('.ProseMirror').first()
    await editor.click()
    await page.keyboard.type('Before after')
    const end = await page.evaluate(() => window.TEST_EDITOR.pmSelection().from)
    await page.keyboard.press('Home')
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.evaluate(() => window.TEST_EDITOR.pmSelection().from)).toBe(end - 'after'.length)
    await page.keyboard.type('/embed')
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
    await expect(dialog.getByRole('combobox', {name: 'From'})).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(editor).toBeFocused()
    await page.keyboard.type('and ')
    await expect(editor.locator('p')).toHaveText(['Before and after', ''])
  })

  for (const entry of ['plus', 'slash']) {
    test(`creates a child Collection card from ${entry} with an editable title`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'empty', documentActions: true})
      await page.locator('.ProseMirror').first().click()
      if (entry === 'plus') {
        await page.getByTitle('Insert block').click()
        await page.getByText('Collection', {exact: true}).click()
      } else {
        await page.keyboard.type('/collection')
        await page.keyboard.press('Enter')
      }
      const card = page.locator('[data-content-type="embed"]')
      const title = card.getByPlaceholder('Untitled collection')
      await expect(title).toBeFocused()
      await expect(card.getByLabel('Collection', {exact: true})).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
        type: 'embed',
        props: {view: 'Card', draftId: 'new-child', url: ''},
      })
      await title.fill('Team projects')
      await title.press('Enter')
      await expect
        .poll(() => page.evaluate(() => window.TEST_DRAFT_CALLS.onOpenDraft))
        .toEqual([['new-child', ['-new-child']]])
    })

    test(`inserts a Query via Embed from ${entry} with validated, undoable settings`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'empty'})
      await page.locator('.ProseMirror').first().click()
      if (entry === 'plus') {
        await page.getByTitle('Insert block').click()
        await page.getByText('Embed', {exact: true}).click()
      } else {
        await page.keyboard.type('/embed')
        await page.keyboard.press('Enter')
      }
      const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
      const from = dialog.getByRole('combobox', {name: 'From'})
      await expect(from).toBeFocused()
      await expect(from).toHaveValue('Mock Doc')
      await dialog.getByRole('radio', {name: 'Collection', exact: true}).click()
      await expect(dialog.getByRole('radio', {name: 'Collection', exact: true})).toBeChecked()
      await expect(dialog.getByRole('radio', {name: 'Cards', exact: true})).toBeChecked()
      await expect(dialog.getByLabel('Sort order').locator('option:checked')).toHaveText('Last created')
      const search = dialog.getByRole('combobox', {name: 'Search documents'})
      if (entry === 'slash') {
        await search.click()
        await dialog.getByRole('option', {name: /This document/}).click()
      } else {
        await search.fill('hm://bafy-doc-uid/Projects')
        await dialog.getByRole('option', {name: /Projects/}).click()
      }
      await expect(dialog.getByText(/Showing all 30 matching documents/)).toBeVisible()
      await expect(page.locator('[data-content-type="query"]')).toBeVisible()
      const save = dialog.getByRole('button', {name: 'Done'})
      if (entry === 'plus') {
        await dialog.getByRole('switch', {name: 'Limit the number of documents'}).click()
        const limit = dialog.getByLabel('Document limit')
        await expect(limit).toHaveValue('10')
        for (const value of ['', '-1', '0', '0.5']) {
          await limit.fill(value)
          await expect(save).toBeDisabled()
        }
        await limit.fill('5')
        await dialog.getByText('More options').click()
        await dialog.getByRole('combobox', {name: 'Include', exact: true}).selectOption('AllDescendants')
        await dialog.getByRole('switch', {name: 'Show banner'}).click()
        await dialog.getByRole('radio', {name: '2', exact: true}).click()
      }
      await save.click()
      await expect(dialog).toBeHidden()
      await expect(page.getByTestId('collection-results')).toBeVisible()
      const block = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0]!)
      expect(block.type).toBe('query')
      expect(block.props).toMatchObject({
        style: 'Card',
        columnCount: entry === 'plus' ? '2' : '3',
        banner: entry === 'plus' ? 'true' : 'false',
        queryLimit: entry === 'plus' ? '5' : '',
      })
      expect(JSON.parse(block.props.querySort!)).toEqual([{term: 'created', reverse: true}])
      expect(JSON.parse(block.props.queryIncludes!)).toEqual([
        {
          space: 'bafy-doc-uid',
          path: entry === 'plus' ? 'Projects' : '',
          mode: entry === 'plus' ? 'AllDescendants' : 'Children',
        },
      ])
      await page.keyboard.press('ControlOrMeta+z')
      await expect(page.getByTestId('collection-results')).toHaveCount(0)
      await page.keyboard.press('ControlOrMeta+Shift+z')
      await expect(page.getByTestId('collection-results')).toBeVisible()
      await expect(dialog).toBeHidden()
      await page.getByRole('button', {name: 'Collection options'}).click()
      await page.getByRole('menuitem', {name: 'Remove'}).click()
      await expect(page.getByTestId('collection-results')).toHaveCount(0)
      await expect(page.locator('body')).not.toHaveAttribute('data-deleted', 'true')
    })

    test(`opens on ${entry} with the current space focused and inserts a card`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'empty'})
      await page.locator('.ProseMirror').first().click()
      if (entry === 'plus') {
        await page.getByTitle('Insert block').click()
        await page.getByText('Embed', {exact: true}).click()
      } else {
        await page.keyboard.type('/embed')
        await page.keyboard.press('Enter')
      }

      const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
      const from = dialog.getByRole('combobox', {name: 'From'})
      await expect(from).toBeFocused()
      await expect(from).toHaveValue('Mock Doc')
      await expect(dialog.getByRole('button', {name: 'Done'})).toBeDisabled()
      const placeholder = page.locator('[data-content-type="embed"]')
      await expect(placeholder).toHaveCount(1)
      await expect(placeholder).toContainText('Embed')
      await expect(placeholder.locator('input, button, [role=button]')).toHaveCount(0)
      const search = dialog.getByRole('combobox', {name: 'Search documents'})
      await search.fill('test')
      const result = dialog.getByRole('option', {name: /Test HM Doc/})
      await expect(result).toContainText('Root / Notes')
      await dialog.getByRole('button', {name: 'Clear space'}).click()
      await expect(from).toHaveValue('')
      await search.focus()
      await expect(search).toHaveValue('test')
      await expect(result).toBeVisible()
      await search.press('Enter')
      await expect(dialog.getByRole('radio', {name: 'Card'})).toBeFocused()
      await expect(dialog.getByRole('radiogroup', {name: 'Show as'}).getByRole('radio')).toHaveText([
        'Card',
        'Content embed',
        'Link',
        'Mention',
        'Button',
        'Collection',
        'Embed link',
        'Discussion',
      ])
      await expect(dialog.getByRole('radio', {name: 'Card'})).toBeChecked()
      await dialog.getByRole('button', {name: 'Done'}).click()
      await expect(dialog).toBeHidden()
      const card = page.locator('.block-embed[data-view="Card"]')
      await expect(card).toHaveCount(1)
      await expect(page.locator('.ProseMirror').first()).toBeFocused()
      await page.keyboard.press('ControlOrMeta+z')
      await expect(placeholder).toHaveCount(0)
      await page.keyboard.press('ControlOrMeta+Shift+z')
      await expect(card).toHaveCount(1)
      await expect(dialog).toBeHidden()
    })
  }

  test('anchors Edit to the menu and bounds both long result lists on a short screen', async ({page}) => {
    await page.setViewportSize({width: 1024, height: 525})
    await setupRealEditor(page, {fixture: 'embedCard'})
    const menu = page.getByRole('button', {name: 'Subdocument options'})
    const button = (await menu.boundingBox())!
    await menu.click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(dialog.getByRole('combobox', {name: 'From'})).toBeFocused()
    await expect
      .poll(async () => {
        const box = (await dialog.boundingBox())!
        return Math.abs(box.x + box.width - button.x - button.width)
      })
      .toBeLessThan(2)
    for (const name of ['From', 'Search documents']) {
      const field = dialog.getByRole('combobox', {name})
      await field.fill('many')
      const list = dialog.getByRole('listbox')
      await expect(list.getByRole('option')).toHaveCount(50)
      expect(await list.evaluate((el) => el.clientHeight <= 200 && el.scrollHeight > el.clientHeight)).toBe(true)
      await field.press('ArrowUp')
      await expect(list.getByRole('option').last()).toHaveAttribute('aria-selected', 'true')
      await expect
        .poll(async () => {
          const box = (await dialog.boundingBox())!
          return box.y >= 10 && box.y + box.height <= 515
        })
        .toBe(true)
      if (name === 'From') {
        await dialog.getByRole('button', {name: 'Clear space'}).click()
        await dialog.getByRole('button', {name: 'Clear document'}).click()
      }
    }
  })

  test('moves above the trigger and stays in the viewport when the form grows', async ({page}) => {
    await page.setViewportSize({width: 850, height: 650})
    await setupRealEditor(page, {fixture: 'embedCard'})
    await page
      .locator('.ProseMirror')
      .first()
      .evaluate((el) => (el.style.paddingTop = '450px'))
    const menu = page.getByRole('button', {name: 'Subdocument options'})
    await menu.click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(dialog).toHaveAttribute('data-side', 'top')
    const anchor = (await menu.boundingBox())!
    await expect
      .poll(async () => {
        const box = (await dialog.boundingBox())!
        return Math.abs(box.y + box.height + 8 - anchor.y)
      })
      .toBeLessThan(2)
    await dialog.getByRole('radio', {name: 'Button'}).click()
    await expect
      .poll(async () => {
        const box = (await dialog.boundingBox())!
        return (
          box.y >= 10 &&
          box.y + box.height <= 640 &&
          (await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight))
        )
      })
      .toBe(true)
    await page.setViewportSize({width: 360, height: 420})
    await expect
      .poll(async () => {
        const box = (await dialog.boundingBox())!
        return box.x >= 10 && box.x + box.width <= 350 && box.y >= 10 && box.y + box.height <= 410
      })
      .toBe(true)
  })

  test('lets a typed URL in From reach an unlisted space and a nested document', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.type('/embed')
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
    const from = dialog.getByRole('combobox', {name: 'From'})
    await from.fill('https://dev.hyper.media/hm/another-space')
    await expect(dialog.getByRole('option', {name: /Other Space/})).toBeVisible()
    await from.pressSequentially('/parent/Notes')
    await expect(dialog.getByRole('option', {name: /Notes/})).toBeVisible()
    await from.press('Enter')
    await dialog.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0]?.props.url)).toBe(
      'hm://another-space/parent/Notes',
    )
  })

  test('keeps the address editable after choosing an unlisted space and preserves adjacent text', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    const editor = page.locator('.ProseMirror').first()
    await editor.click()
    await page.keyboard.type('Before after')
    const end = await page.evaluate(() => window.TEST_EDITOR.pmSelection().from)
    await page.keyboard.press('Home')
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.evaluate(() => window.TEST_EDITOR.pmSelection().from)).toBe(end - 'after'.length)
    await page.keyboard.type('/embed')
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
    await dialog.getByRole('combobox', {name: 'From'}).fill('hm://another-space')
    await dialog.getByRole('option', {name: /Other Space/}).click()
    const search = dialog.getByRole('combobox', {name: 'Search documents'})
    await expect(search).toBeFocused()
    await expect(search).toHaveValue('hm://another-space')
    await page.keyboard.type('/Projects')
    await dialog.getByRole('option', {name: /Projects/}).click()
    await dialog.getByRole('radio', {name: 'Link', exact: true}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    await expect(editor.getByRole('link', {name: 'Projects'})).toHaveAttribute('href', /\/another-space\/Projects$/)
    await expect(editor.locator('p')).toHaveText(['Before', 'Projects', 'after', ''])
    await page.keyboard.press('ControlOrMeta+z')
    await expect(editor.locator('p')).toHaveText(['Before after', ''])
  })

  test('searches inside a newly selected space and uses the live document title for a blank button', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard'})
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    const from = dialog.getByRole('combobox', {name: 'From'})
    await from.fill('Other Space')
    await expect(dialog.getByRole('option', {name: /Other Space/})).toBeVisible()
    await from.press('Enter')
    const search = dialog.getByRole('combobox', {name: 'Search documents'})
    await expect(search).toBeFocused()
    await search.fill('Projects')
    await dialog.getByRole('option', {name: /Projects.*Other Space/}).click()
    await dialog.getByRole('radio', {name: 'Button'}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    await expect(page.getByRole('button', {name: 'Projects', exact: true})).toBeVisible()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      type: 'button',
      props: {url: 'hm://another-space/Projects', name: ''},
    })
  })

  test('shows the collection icon for a card pointing to a published Collection', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard'})
    const card = page.locator('[data-content-type="embed"]')
    await expect(card.getByLabel('Document', {exact: true})).toBeVisible()
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await dialog.getByRole('button', {name: 'Clear document'}).click()
    await dialog.getByRole('combobox', {name: 'Search documents'}).fill('hm://bafy-doc-uid/Assets')
    await dialog.getByRole('button', {name: 'Done'}).click()
    await expect(card.getByLabel('Collection', {exact: true})).toBeVisible()
  })

  for (const view of ['Link', 'Mention', 'Button', 'Collection']) {
    test('converts an existing card to ' + view + ' and undoes in one step', async ({page}) => {
      await setupRealEditor(page, {fixture: 'embedCard'})
      await page.getByRole('button', {name: 'Subdocument options'}).click()
      await page.getByRole('menuitem', {name: 'Edit embed'}).click()
      const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
      await dialog.getByRole('radio', {name: view, exact: true}).click()
      if (view === 'Collection') {
        await expect(page.locator('[data-content-type="query"]')).toBeVisible()
        await expect(dialog.getByRole('radio', {name: 'Collection', exact: true})).toBeChecked()
        await dialog.getByRole('radio', {name: 'List', exact: true}).click()
      }
      if (view === 'Button') {
        await expect(page.getByRole('button', {name: 'Projects', exact: true})).toBeVisible()
        await dialog.getByLabel('Button text').pressSequentially('Visit projects')
        await expect(dialog.getByLabel('Button text')).toBeFocused()
        const face = page.getByRole('button', {name: 'Visit projects', exact: true})
        await expect(face).toBeVisible()
        const left = (await face.boundingBox())!.x
        await dialog.getByRole('radio', {name: 'Right'}).click()
        expect((await face.boundingBox())!.x).toBeGreaterThan(left)
        await dialog.getByLabel('Colour').fill('#335577')
        await expect(face).toHaveCSS('background-color', 'rgb(51, 85, 119)')
      }
      const live = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])
      await dialog.getByRole('button', {name: 'Done'}).click()
      await expect(dialog).toBeHidden()
      const block = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])
      expect(block).toEqual(live)
      expect(block?.id).toBe('embed-projects')
      const url = 'hm://bafy-doc-uid/Projects'
      if (view === 'Link')
        expect(block).toMatchObject({
          type: 'paragraph',
          content: [{type: 'link', href: url, content: [{text: 'Projects'}]}],
        })
      if (view === 'Mention')
        expect(block).toMatchObject({
          type: 'paragraph',
          content: [
            {type: 'inline-embed', mentionKind: 'document', link: url + '?v=v-mock&l'},
            {type: 'text', text: ''},
          ],
        })
      if (view === 'Button')
        expect(block).toMatchObject({
          type: 'button',
          props: {url, name: 'Visit projects', alignment: 'flex-end', color: '#335577'},
        })
      if (view === 'Collection') {
        expect(block).toMatchObject({type: 'query', props: {style: 'List'}})
        expect(JSON.parse(block!.props.queryIncludes!)).toEqual([
          {space: 'bafy-doc-uid', path: 'Projects', mode: 'Children'},
        ])
        await expect(page.getByTestId('collection-results')).toBeVisible()
      }
      if (view === 'Button') {
        await page.getByRole('button', {name: 'Button options'}).click()
        await page.getByRole('menuitem', {name: 'Edit button'}).click()
        await expect(dialog.getByRole('radio', {name: 'Button', exact: true})).toBeChecked()
        await expect(dialog.getByLabel('Button text')).toHaveValue('Visit projects')
        await expect(dialog.getByRole('radio', {name: 'Right'})).toBeChecked()
        await expect(dialog.getByLabel('Colour')).toHaveValue('#335577')
        await expect(page.getByTestId('hm-link-preview')).toHaveCount(0)
        await dialog.getByLabel('Button text').fill('')
        await expect(page.getByRole('button', {name: 'Projects', exact: true})).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.locator('.ProseMirror').first()).toBeFocused()
        await expect(page.getByRole('button', {name: 'Projects', exact: true})).toBeVisible()
        await page.keyboard.press('ControlOrMeta+z')
        await expect(page.getByRole('button', {name: 'Visit projects', exact: true})).toBeVisible()
      }
      await expect(page.getByText('Below the card')).toBeVisible()
      await expect(page.locator('.ProseMirror').first()).toBeFocused()
      await page.keyboard.press('ControlOrMeta+z')
      await expect(page.locator('.block-embed[data-view="Card"]')).toHaveCount(1)
    })
  }

  for (const view of ['Card', 'Button']) {
    test(`resizes the ${view} live, remembers its size and undoes the change`, async ({page}) => {
      await setupRealEditor(page, {fixture: 'embedCard'})
      const form = page.getByRole('dialog', {name: 'Edit Embed'})
      const edit = async (button: boolean) => {
        await page.getByRole('button', {name: button ? 'Button options' : 'Subdocument options'}).click()
        await page.getByRole('menuitem', {name: button ? 'Edit button' : 'Edit embed'}).click()
      }
      const button = view === 'Button'
      if (button) {
        await edit(false)
        await form.getByRole('radio', {name: 'Button'}).click()
        await form.getByRole('button', {name: 'Done'}).click()
      }
      const face = button
        ? page.getByRole('button', {name: 'Projects', exact: true})
        : page.locator('.block-embed[data-view="Card"]')
      await expect(face).toBeVisible()
      const height = async () => (await face.boundingBox())!.height
      const medium = await height()
      await edit(button)
      const sizes = form.getByRole('radiogroup', {name: 'Size', exact: true})
      const option = (name: string) => sizes.getByRole('radio', {name, exact: true})
      await expect(sizes.getByRole('radio')).toHaveText(['S', 'M', 'L'])
      await expect(option('M')).toBeChecked()
      await option('S').click()
      await expect.poll(height).toBeLessThan(medium)
      await option('M').click()
      await expect.poll(height).toBe(medium)
      await option('L').click()
      await expect.poll(height).toBeGreaterThan(medium)
      await page.keyboard.press('Escape')
      await expect(form).toBeHidden()
      expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0]?.props.size)).toBe('L')
      await edit(button)
      await expect(option('L')).toBeChecked()
      await form.getByRole('button', {name: 'Done'}).click()
      await expect(page.locator('.ProseMirror').first()).toBeFocused()
      await page.keyboard.press('ControlOrMeta+z')
      await expect.poll(height).toBe(medium)
    })
  }

  test('keeps Button options at the right edge of the row for every alignment', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    const row = page.locator('[data-content-type="button"]')
    const options = row.getByRole('button', {name: 'Button options'})
    for (const width of [1024, 320]) {
      await page.setViewportSize({width, height: 640})
      for (const alignment of ['flex-start', 'center', 'flex-end'] as const) {
        const name = width === 320 ? `Long button label that needs to truncate at ${alignment}` : `Visit ${alignment}`
        await page.evaluate(
          ({name, alignment}) => {
            window.TEST_EDITOR.editor!.updateBlock('p-empty', {
              type: 'button',
              props: {url: 'https://example.com', name, alignment},
            })
          },
          {name, alignment},
        )
        const face = (await row.getByRole('button', {name, exact: true}).boundingBox())!
        const bounds = (await row.boundingBox())!
        const menu = (await options.boundingBox())!
        expect(Math.abs(menu.x + menu.width - bounds.x - bounds.width)).toBeLessThan(1)
        expect(Math.abs(menu.y + menu.height / 2 - face.y - face.height / 2)).toBeLessThan(1)
        expect(face.x + face.width).toBeLessThan(menu.x)
        if (alignment === 'flex-start') expect(face.x).toBeCloseTo(bounds.x, 0)
        if (alignment === 'center') expect(face.x + face.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0)
        if (alignment === 'flex-end') expect(menu.x - face.x - face.width).toBeLessThan(16)
      }
    }
  })

  test('inserts and edits a web button without document actions', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.type('/button')
    await page.keyboard.press('Enter')
    const form = page.getByRole('dialog')
    await expect(form.getByRole('radio', {name: 'Button', exact: true})).toBeChecked()
    await form.getByText('Use a web address').click()
    await form.getByLabel('Button URL').fill('https://example.com')
    await form.getByLabel('Button text').fill('Example')
    await form.getByRole('button', {name: 'Done'}).click()
    await page.getByRole('button', {name: 'Button options'}).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Edit button', 'Remove'])
    await page.getByRole('menuitem', {name: 'Edit button'}).click()
    await expect(form.getByLabel('Button URL')).toHaveValue('https://example.com')
    await form.getByLabel('Button URL').fill('https://example.com/start')
    await form.getByRole('radio', {name: 'Center'}).click()
    await form.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      type: 'button',
      props: {url: 'https://example.com/start', alignment: 'center', name: 'Example'},
    })
  })

  test('a web embed link has block actions and keeps its URL in the shared settings', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard'})
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const form = page.getByRole('dialog', {name: 'Edit Embed'})
    await form.getByRole('radio', {name: 'Embed link'}).click()
    await form.getByText('Use a web address').click()
    await form.getByLabel('Embed link URL').fill('https://example.com/start')
    await form.getByRole('button', {name: 'Done'}).click()
    await page.getByRole('button', {name: 'Embed options'}).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Edit embed', 'Remove'])
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    await expect(form.getByLabel('Embed link URL')).toHaveValue('https://example.com/start')
    await expect(page.getByTestId('hm-link-preview')).toHaveCount(0)
  })

  const documentActions = ['Open document', 'Versions history', 'Copy link', 'Move', 'Republish', 'Export document']

  for (const startEditing of [false, true]) {
    test(`shows the same embed menu and removes only the block while ${startEditing ? 'editing' : 'reading'}`, async ({
      page,
    }) => {
      await setupRealEditor(page, {fixture: 'embedCard', documentActions: true, startEditing})
      await page.getByRole('button', {name: 'Subdocument options'}).click()
      await expect(page.getByRole('menuitem')).toHaveText(['Edit embed', ...documentActions, 'Remove'])
      expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(startEditing)
      await page.getByRole('menuitem', {name: 'Remove'}).click()
      await expect(page.locator('[data-content-type="embed"]')).toHaveCount(0)
      await expect(page.getByText('Below the card')).toBeVisible()
      await expect(page.locator('body')).not.toHaveAttribute('data-deleted', 'true')
    })
  }

  for (const mode of ['reader', 'writer', 'editing']) {
    test(`applies the block menu visibility setting in ${mode} mode`, async ({page}) => {
      await page.setViewportSize({width: 1100, height: 2100})
      await setupRealEditor(page, {
        fixture: 'allBlocks',
        readOnly: mode === 'reader',
        startEditing: mode === 'editing',
      })
      for (const name of [
        'Subdocument options',
        'Draft options',
        'Button options',
        'Collection options',
        'Image options',
        'Video options',
      ]) {
        await page.mouse.move(1, 1)
        const trigger = page.getByRole('button', {name, exact: true})
        await expect(trigger).toBeVisible()
        // Playwright's toBeVisible() alone also accepts fully transparent controls.
        const visible = () => trigger.evaluate((el) => el.checkVisibility({checkOpacity: true}))
        expect(await visible(), name).toBe(!SHOW_BLOCK_MENUS_ON_HOVER)
        await trigger.hover()
        expect(await visible(), name).toBe(true)
      }
    })
  }

  test('limits reader menus to document, draft and copy actions', async ({page}) => {
    await setupRealEditor(page, {fixture: 'allBlocks', documentActions: true, readOnly: true})
    for (const [name, expected] of [
      ['Button options', documentActions],
      ['Draft options', ['Open draft']],
      ['Collection options', ['Copy link']],
      ['Image options', ['Copy block link']],
      ['Video options', ['Copy block link']],
    ] as const) {
      await page.getByRole('button', {name, exact: true}).click()
      const items = page.getByRole('menuitem')
      await expect(items).toHaveText([...expected])
      if (expected[0] === 'Copy block link') await items.click()
      else await page.keyboard.press('Escape')
      await expect(items).toHaveCount(0)
    }
    expect(await page.evaluate(() => window.TEST_BLOCK_TOOL_CALLS.copyLink.map((call) => call.blockId))).toEqual([
      'blk-image',
      'blk-video',
    ])
    expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(false)
  })

  test('keeps the collection menu available to readers without granting block edits', async ({page}) => {
    await setupRealEditor(page, {fixture: 'externalQueryAtEnd', documentActions: true, readOnly: true})
    const trigger = page.getByRole('button', {name: 'Collection options'})
    expect(await trigger.evaluate((el) => el.checkVisibility({checkOpacity: true}))).toBe(!SHOW_BLOCK_MENUS_ON_HOVER)
    await trigger.click()
    await expect(page.getByRole('menuitem')).toHaveText(documentActions)
  })

  test('keeps versions history as the only default action on collection result cards', async ({page}) => {
    await setupRealEditor(page, {fixture: 'externalQueryAtEnd', readOnly: true})
    const options = page.getByTestId('collection-results').getByRole('button', {name: 'Open options'}).first()
    await options.hover()
    await options.click()
    await expect(page.getByRole('menuitem')).toHaveText(['Versions history'])
  })

  test('offers only document actions when the containing document is read-only', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard', documentActions: true, readOnly: true})
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await expect(page.getByRole('menuitem')).toHaveText(documentActions)
    await page.getByRole('menuitem', {name: 'Move', exact: true}).click()
    await expect(page.locator('body')).toHaveAttribute('data-move-source', 'hm://bafy-doc-uid#embed-projects')
    expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(false)
  })

  test('Edit embed starts editing from reading mode and focuses the settings', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard', startEditing: false})
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(dialog.getByRole('combobox', {name: 'From'})).toBeFocused()
    await expect(dialog.getByText('Projects')).toBeVisible()
    await dialog.getByRole('radio', {name: 'Content embed'}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.isEditable())).toBe(true)
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      id: 'embed-projects',
      props: {view: 'Content'},
    })
  })

  test('can change a card to content and edit its target again without losing a pasted fragment', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard', documentActions: true})
    const edit = async () => {
      await page.getByRole('button', {name: 'Subdocument options'}).click()
      await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    }
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await edit()
    await dialog.getByRole('radio', {name: 'Content embed'}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Move', exact: true}).click()
    await expect(page.locator('body')).toHaveAttribute('data-move-source', 'hm://bafy-doc-uid#embed-projects')
    await edit()
    await expect(dialog.getByRole('radio', {name: 'Content embed'})).toBeChecked()
    await dialog.getByRole('button', {name: 'Clear document'}).click()
    const search = dialog.getByRole('combobox', {name: 'Search documents'})
    await expect(search).toBeFocused()
    await search.fill('hm://bafy-doc-uid/Notes?v=v1#example')
    await dialog.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      id: 'embed-projects',
      type: 'embed',
      props: {view: 'Content', url: 'hm://bafy-doc-uid/Notes?v=v1#example'},
    })
    await edit()
    await dialog.getByRole('switch', {name: 'Include Children'}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0]?.props.url)).toBe(
      'hm://bafy-doc-uid/Notes?v=v1#example+',
    )
  })

  test('retargeting an existing discussion keeps its view', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedDiscussion'})
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(dialog.getByRole('radio', {name: 'Discussion'})).toBeChecked()
    await dialog.getByRole('button', {name: 'Clear document'}).click()
    await dialog.getByRole('combobox', {name: 'Search documents'}).fill('hm://bafy-doc-uid/Notes')
    await dialog.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      id: 'embed-comments',
      type: 'embed',
      props: {view: 'Comments', url: 'hm://bafy-doc-uid/Notes'},
    })
  })

  test('inserts a Link block for a pasted Seed URL and preserves it when editing is cancelled', async ({page}) => {
    await setupRealEditor(page, {fixture: 'empty'})
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.type('/embed')
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', {name: 'Insert Embed'})
    const from = dialog.getByRole('combobox', {name: 'From'})
    const url = 'hm://another-space/Projects'
    const search = dialog.getByRole('combobox', {name: 'Search documents'})
    await search.fill('hm://another-space')
    await expect(dialog.getByRole('option', {name: /Other Space/})).toBeVisible()
    await expect(search).toBeFocused()
    await search.pressSequentially('/Projects')
    await expect(search).toHaveValue(url)
    await expect(dialog.getByRole('option', {name: /Projects/})).toBeVisible()
    await search.press('Enter')
    await expect(from).toHaveValue('Other Space')
    await expect(dialog.getByText('Projects', {exact: true})).toBeVisible()
    await dialog.getByRole('radio', {name: 'Embed link', exact: true}).click()
    await dialog.getByRole('button', {name: 'Done'}).click()
    const link = page.locator('.block-embed[data-view="Link"]')
    await expect(link).toHaveText('Projects')
    await page.getByRole('button', {name: 'Subdocument options'}).click()
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const edit = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(edit.getByRole('radio', {name: 'Embed link'})).toBeChecked()
    await expect(edit.getByRole('combobox', {name: 'From'})).toHaveValue('Other Space')
    await edit.getByRole('combobox', {name: 'From'}).fill('Mock')
    await edit.getByRole('option', {name: /Mock Doc/}).click()
    await expect(edit.getByRole('combobox', {name: 'Search documents'})).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(edit).toBeHidden()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])).toMatchObject({
      type: 'embed',
      props: {url, view: 'Link'},
    })
  })
})

// A non-overlay scrollbar can recenter the entire harness when editing starts.
// Measure against the harness so a shift of the card itself still fails the test.
async function boundsInEditor(locator: Locator) {
  return locator.evaluate((element) => {
    const editor = element.closest('[data-testid="editor-harness"]')!.getBoundingClientRect()
    const {x, y, width, height} = element.getBoundingClientRect()
    return {x: x - editor.x, y: y - editor.y, width, height}
  })
}

test.describe('Embed card selection (real DocumentEditor + machine)', () => {
  test('keeps the card size and right-aligned counts and menu when editing starts', async ({page}) => {
    await setupRealEditor(page, {fixture: 'embedCard', startEditing: false})
    const card = page.locator('.block-embed[data-view="Card"]')
    const actions = card.getByTestId('document-card-action-row')
    await expect(card.getByText('Product development workflow')).toBeVisible()
    await expect(actions.getByText('5', {exact: true})).toBeVisible()
    await card.hover()
    const before = await boundsInEditor(card)
    const menu = actions.getByRole('button', {name: 'Subdocument options'})
    const menuBefore = await boundsInEditor(menu)
    const counts = actions.locator('[title="Subdocuments"], [title="Comments"], [title="Backlinks"]')
    await expect(counts).toHaveText(['6', '5', '12'])
    const positions = async () => Promise.all((await counts.all()).map(boundsInEditor))
    const countsBefore = await positions()

    await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
    await expect(page.locator('.ProseMirror').first()).toHaveAttribute('contenteditable', 'true')
    await expect(menu).toBeVisible()
    expect(await boundsInEditor(card)).toEqual(before)
    expect(await boundsInEditor(menu)).toEqual(menuBefore)
    expect(await positions()).toEqual(countsBefore)
    expect(menuBefore.x + menuBefore.width).toBeGreaterThan(before.x + before.width - 24)

    let right = before.x + before.width
    for (const box of [...countsBefore, menuBefore].reverse()) {
      expect(box.x + box.width).toBeLessThanOrEqual(right)
      expect(Math.abs(box.y + box.height / 2 - (before.y + before.height / 2))).toBeLessThan(1)
      right = box.x
    }
    await menu.click()
    await expect(page.getByRole('menuitem')).toHaveText(['Edit embed', 'Open document', 'Versions history', 'Remove'])
    await page.getByRole('menuitem', {name: 'Edit embed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Edit Embed'})
    await expect(dialog.getByRole('combobox', {name: 'From'})).toBeFocused()
    await expect(dialog.getByText('Projects')).toBeVisible()
    await expect(dialog.getByText('Document · 6 sub-documents')).toBeVisible()
    await dialog.getByRole('radio', {name: 'Content embed'}).click()
    await expect(card).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('.ProseMirror').first()).toBeFocused()
    await expect(card).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(card).toBeVisible()
    expect((await snapshot(page)).openUrlCalls).toBe(0)
  })

  test('keeps the title readable and actions inside a narrow card', async ({page}) => {
    await page.setViewportSize({width: 320, height: 640})
    await setupRealEditor(page, {fixture: 'embedCard'})
    const card = page.locator('.block-embed[data-view="Card"]')
    const title = card.getByText('Projects', {exact: true})
    const menu = card.getByRole('button', {name: 'Subdocument options'})
    const bounds = (await card.boundingBox())!
    const button = (await menu.boundingBox())!
    expect(button.x + button.width).toBeLessThan(bounds.x + bounds.width)
    const backlinks = (await card.getByTitle('Backlinks').boundingBox())!
    expect(Math.abs(backlinks.y + backlinks.height / 2 - (button.y + button.height / 2))).toBeLessThan(1)
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(
      true,
    )
    await card.getByRole('button', {name: 'View discussions (5)'}).click()
    expect(await page.evaluate(() => window.TEST_OPEN_ROUTE?.map(([route]) => route))).toMatchObject([
      {key: 'comments', id: {id: 'hm://bafy-doc-uid/Projects'}},
    ])
    const state = await snapshot(page)
    expect(state.openUrlCalls).toBe(0)
    expect(state.fullBlockIds).toEqual([])
  })

  test('preserves a wide cover and skips empty counts in both modes', async ({page}) => {
    await page.route('**/test-cover', (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><rect width="100%" height="100%" fill="teal"/></svg>',
      }),
    )
    await setupRealEditor(page, {fixture: 'embedCover', startEditing: false})
    const card = page.locator('.block-embed[data-view="Card"]')
    const actions = card.getByTestId('document-card-action-row')
    await expect(actions).toHaveText('')
    const cover = await boundsInEditor(card.locator('img'))
    expect(cover.width).toBeGreaterThan(cover.height)
    const before = await boundsInEditor(card)
    await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
    await expect(page.locator('.ProseMirror').first()).toHaveAttribute('contenteditable', 'true')
    await expect(actions.getByRole('button', {name: 'Subdocument options'})).toBeVisible()
    await expect(actions).toHaveText('')
    expect(await boundsInEditor(card.locator('img'))).toEqual(cover)
    expect(await boundsInEditor(card)).toEqual(before)
  })

  test('single click on the published card selects it with all indicators, no navigation', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 1)

    const s = await snapshot(page)
    expect(s.pm.kind).toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-pub')
    expect(s.outline, 'blue outline must show on first click').toBe(1)
    expect(s.blockTools, 'block tools must show for the selected card').toBe('embed-pub')
    expect(s.fullBlockIds).toEqual(['embed-pub'])
    expect(s.sideMenuVisible, 'block tools must be visibly positioned').toBe(true)
    expect(s.openUrlCalls, 'first click must not navigate').toBe(0)
  })

  test('second click on the selected published card navigates', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 1)
    await clickEmbedBody(page, 1)

    const s = await snapshot(page)
    expect(s.openUrlCalls, 'click on an already-selected card opens it').toBe(1)
  })

  test('single click on the draft card selects it and does NOT open the draft', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 0)

    const s = await snapshot(page)
    expect(s.pm.kind).toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-draft')
    expect(s.outline).toBe(1)
    expect(s.blockTools).toBe('embed-draft')
    expect(s.openDraftCalls, 'first click must select, not open the draft').toBe(0)
  })

  test('second click on the selected draft card opens the draft', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 0)
    await clickEmbedBody(page, 0)

    const s = await snapshot(page)
    expect(s.openDraftCalls).toBe(1)
  })

  test('arrow keys move the selection between the two adjacent cards, all indicators agreeing', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 0)

    let s = await snapshot(page)
    expect(s.pm.blockId).toBe('embed-draft')

    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(200)
    s = await snapshot(page)
    expect(s.pm.kind).toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-pub')
    expect(s.blockTools).toBe('embed-pub')
    expect(s.outline).toBe(1)

    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(200)
    s = await snapshot(page)
    expect(s.pm.kind).toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-draft')
    expect(s.blockTools).toBe('embed-draft')
    expect(s.outline).toBe(1)
  })

  test('ArrowUp from the paragraph below selects the published card', async ({page}) => {
    await setupRealEditor(page)
    await page.locator('p:has-text("Below the cards")').first().click()
    await page.keyboard.press('Home')
    await page.waitForTimeout(100)

    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(200)
    const s = await snapshot(page)
    expect(s.pm.kind).toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-pub')
    expect(s.blockTools).toBe('embed-pub')
    expect(s.outline).toBe(1)
  })

  test('keyboard-only selection reveals the embed menu without hover', async ({page}) => {
    await setupRealEditor(page)
    await page.locator('p:has-text("Below the cards")').first().click()
    await page.keyboard.press('Home')
    // Park the mouse away from the cards so hover cannot reveal anything.
    await page.mouse.move(5, 5)
    await page.waitForTimeout(100)

    await page.keyboard.press('ArrowUp') // selects published card
    await page.waitForTimeout(300)

    const s = await snapshot(page)
    expect(s.pm.blockId).toBe('embed-pub')
    const menu = page.getByRole('button', {name: 'Subdocument options'})
    expect(await menu.evaluate((el) => el.checkVisibility({checkOpacity: true}))).toBe(true)
  })

  test('Backspace deletes the selected card', async ({page}) => {
    await setupRealEditor(page)
    await clickEmbedBody(page, 1)

    await page.keyboard.press('Backspace')
    await page.waitForTimeout(250)
    const blocks = await page.evaluate(() => window.TEST_EDITOR.getBlocks().map((b: any) => ({id: b.id, type: b.type})))
    expect(blocks.find((b: any) => b.id === 'embed-pub')).toBeFalsy()
    expect(blocks.find((b: any) => b.id === 'embed-draft')).toBeTruthy()
  })

  test('clicking a card while in loaded mode enters editing and keeps the card selected (placeCursor must not clobber)', async ({
    page,
  }) => {
    // A saved draft cursor makes placeCursor dispatch a TextSelection + a rAF re-apply.
    await setupRealEditor(page, {cursor: 3, startEditing: false})

    const machineBefore = await page.evaluate(() => window.TEST_MACHINE.matches('loaded'))
    expect(machineBefore).toBe(true)

    await clickEmbedBody(page, 1)
    // Wait a few frames so the placeCursor rAF re-apply has definitely run.
    await page.waitForTimeout(300)

    const s = await snapshot(page)
    const machineAfter = await page.evaluate(() => window.TEST_MACHINE.matches('editing'))
    expect(machineAfter).toBe(true)
    expect(s.pm.kind, 'card selection must survive the edit-start cursor placement').toBe('NodeSelection')
    expect(s.pm.blockId).toBe('embed-pub')
    expect(s.outline).toBe(1)
  })
})
