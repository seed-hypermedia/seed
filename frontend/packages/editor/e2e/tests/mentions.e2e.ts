import {expect, test, type Page} from '@playwright/test'

async function openEditor(page: Page) {
  await page.goto('/?real=1&fixture=empty')
  await page.waitForFunction(() => !!window.TEST_EDITOR && !!window.TEST_MACHINE)
  await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
  const paragraph = page.locator('[data-id="p-empty"] [data-content-type="paragraph"]')
  await paragraph.click()
  await expect(page.locator('.ProseMirror').first()).toHaveAttribute('contenteditable', 'true')
}

test('account and home-document mentions have distinct stored destinations', async ({page}) => {
  await openEditor(page)
  await page.keyboard.type('@Alice')
  await expect(page.getByRole('option', {name: /Alice/}).first()).toBeVisible()
  await expect(page.getByRole('option', {name: /Alice/}).first()).toBeEnabled()
  await expect(page.getByRole('option', {name: /Alice/}).first()).toContainText('Published 2m ago · Space editor')
  await page.keyboard.press('Enter')
  const account = page.locator('[data-inline-embed]').first()
  await expect(account).toContainText('@Alice')
  await expect(account).toHaveAttribute('data-inline-embed', /\/:profile$/)
  await page.keyboard.type('[[Home')
  await expect(page.getByRole('option', {name: /Home/}).first()).toBeVisible()
  await expect(page.getByRole('option', {name: /Home/}).first()).toBeEnabled()
  await page.keyboard.press('Enter')
  const document = page.locator('[data-inline-embed]').nth(1)
  await expect(document).not.toContainText('@')
  await expect(document).toHaveAttribute('data-inline-embed', /\?v=v-current&l$/)
  const mentions = await page.evaluate(() => {
    const result: {link: string; mentionKind: string}[] = []
    window.TEST_EDITOR.editor!._tiptapEditor.state.doc.descendants((node: any) => {
      if (node.type.name === 'inline-embed') result.push(node.attrs)
    })
    return result
  })
  expect(mentions.map((mention) => mention.mentionKind)).toEqual(['account', 'document'])
  expect(mentions[1]!.link).not.toContain(':profile')
  const savedKinds = await page.evaluate(() =>
    window.TEST_EDITOR.getBlocks().flatMap((block: any) =>
      (block.content || []).filter((item: any) => item.type === 'inline-embed').map((item: any) => item.mentionKind),
    ),
  )
  expect(savedKinds).toEqual(['account', 'document'])
})

test('cancelling an autocomplete preserves the typed query', async ({page}) => {
  await openEditor(page)
  await page.keyboard.type('[[Home')
  await expect(page.getByRole('option', {name: /Home/}).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await expect(page.locator('[data-id="p-empty"]')).toContainText('[[Home')
  await expect(page.locator('[data-inline-embed]')).toHaveCount(0)
})

test('comment mentions select without submitting the comment', async ({page}) => {
  await page.goto('/?real=1&comment=1&thread=1')
  const composer = page.locator('[data-testid="comment-harness"] .ProseMirror')
  await composer.click()
  await page.keyboard.type('@Alice')
  await expect(page.getByRole('option', {name: /Alice/}).first()).toBeEnabled()
  await expect(page.getByRole('option', {name: /Alice/}).first()).toContainText('Replied 2m ago · Replying to')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-inline-embed]').first()).toHaveAttribute('data-inline-embed', /\/:profile$/)
  await page.keyboard.type('[[Home')
  await expect(page.getByRole('option', {name: /Home/}).first()).toBeEnabled()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-inline-embed]').nth(1)).toHaveAttribute('data-inline-embed', /\?v=v-current&l$/)
  await expect(page.getByTestId('comment-harness')).not.toHaveAttribute('data-submitted', 'true')
})

test.describe('mobile mention picker', () => {
  test.use({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true})

  test('opens a dedicated account picker and inserts at the saved caret', async ({page}) => {
    await openEditor(page)
    await page.keyboard.insertText('@')
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveCSS('animation-name', 'mention-mobile-in')
    await dialog.getByRole('textbox').fill('Alice')
    await expect(dialog.getByRole('option', {name: /Alice/}).first()).toContainText('Published 2m ago · Space editor')
    await dialog.getByRole('option', {name: /Alice/}).first().click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('[data-inline-embed]').first()).toHaveAttribute('data-inline-embed', /\/:profile$/)
    await page.keyboard.insertText('after')
    await expect(page.locator('[data-id="p-empty"]')).toContainText('after')
    await page.emulateMedia({reducedMotion: 'reduce'})
    await page.keyboard.insertText(' @')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveCSS('animation-name', 'none')
    await dialog.getByRole('button', {name: 'Cancel mention'}).click()
    await expect(page.locator('.ProseMirror').first()).toBeFocused()
  })

  test('comment toolbar opens a document-only picker', async ({page}) => {
    await page.goto('/?real=1&comment=1')
    await page.locator('[data-testid="comment-harness"] .ProseMirror').click()
    await page.getByRole('button', {name: 'Link document', exact: true}).last().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', {name: 'Link document'})).toBeVisible()
    await dialog.getByRole('textbox').fill('Home')
    await dialog.getByRole('option', {name: /Home/}).first().click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('[data-inline-embed]').first()).toHaveAttribute('data-inline-embed', /\?v=v-current&l$/)
  })
})

test('popover motion respects reduced motion and does not restart on search updates', async ({page}) => {
  await openEditor(page)
  await page.keyboard.type('@')
  const box = page.locator('.tippy-box[data-animation="mention-popover"]')
  await expect(box).toBeVisible()
  await expect(box).toHaveCSS('transition-duration', '0.18s')
  await page.keyboard.type('Alice')
  await expect(page.getByRole('option', {name: /Alice/}).first()).toBeEnabled()
  await expect(box).toHaveAttribute('data-state', 'visible')
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  await expect(page.locator('.ProseMirror').first()).toBeFocused()

  await page.emulateMedia({reducedMotion: 'reduce'})
  await page.keyboard.press('Space')
  await page.keyboard.type('@')
  await expect(box).toBeVisible()
  await expect(box).toHaveCSS('transition-duration', '0s')
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
})

test('inserted comment mentions follow the selected viewer petnames without changing their target', async ({page}) => {
  await page.goto('/?real=1&comment=1&petnames=1')
  await page.locator('[data-testid="comment-harness"] .ProseMirror').click()
  await page.keyboard.type('@burdi')
  await expect(page.getByRole('option', {name: /Burdi/}).first()).toBeEnabled()
  await page.keyboard.press('Enter')
  const mention = page.locator('[data-inline-embed]').first()
  await expect(mention).toContainText('@Burdi')
  const destination = await mention.getAttribute('data-inline-embed')
  await page.evaluate(() => (window as any).TEST_SELECT_MENTION_ACCOUNT('viewer-b'))
  await expect(mention).toContainText('@Buddy')
  await page.evaluate(() => (window as any).TEST_SELECT_MENTION_ACCOUNT(null))
  await expect(mention).toContainText('@Alice')
  await page.evaluate(() => (window as any).TEST_SELECT_MENTION_ACCOUNT('viewer-a'))
  await expect(mention).toContainText('@Burdi')
  await expect(mention).toHaveAttribute('data-inline-embed', destination!)
})

test.describe('Direct mention editing', () => {
  test.beforeEach(async ({page}) => {
    await page.goto('/?real=1&fixture=mentionTargets')
    await page.waitForFunction(() => window.TEST_EDITOR && window.TEST_MACHINE)
    await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
    await expect(page.locator('.ProseMirror').first()).toHaveAttribute('contenteditable', 'true')
  })

  async function editMention(page: Page, index: number) {
    await page.locator('[data-inline-embed]').nth(index).click()
    await page.getByRole('button', {name: 'Mention options'}).click()
    await page.getByRole('menuitem', {name: 'Edit mention'}).click()
    const form = page.getByRole('dialog', {name: 'Edit mention'})
    await expect(form.getByRole('radio', {name: 'Mention'})).toBeChecked()
    return form
  }

  test('uses the account picker for a profile and removes only the chosen mention', async ({page}) => {
    const form = await editMention(page, 0)
    const account = form.getByRole('combobox', {name: 'Account'})
    await expect(account).toBeFocused()
    await account.fill('Ali')
    await form.getByRole('option').filter({hasText: 'Alice'}).click()
    await form.getByRole('button', {name: 'Done'}).click()
    const mentions = page.locator('[data-inline-embed]')
    await expect(mentions.first()).toHaveAttribute('data-inline-embed', 'hm://bafy-mention-account/:profile')
    await expect(mentions.first()).toHaveAttribute('data-mention-kind', 'account')
    await mentions.first().click()
    await page.getByRole('button', {name: 'Mention options'}).click()
    await page.getByRole('menuitem', {name: 'Remove'}).click()
    await expect(mentions).toHaveCount(1)
    await expect(mentions.first()).toHaveAttribute('data-inline-embed', 'hm://bafy-doc-uid/Projects?v=v1')
    await expect(page.locator('[data-id=mention-targets]')).toContainText('today')
  })

  test('edits only the second of two mentions of the same home document', async ({page}) => {
    await page.evaluate(() => {
      const home = {
        type: 'inline-embed',
        link: 'hm://bafy-mention-account?v=v-current&l',
        mentionKind: 'document',
      } as const
      window.TEST_EDITOR.editor!.updateBlock('mention-targets', {
        content: [home, {type: 'text', text: ' and ', styles: {bold: true}}, home],
      })
    })
    // Select the first occurrence before moving directly to the second. Both have the same URL and block ID.
    await page.locator('[data-inline-embed]').first().click()
    await expect(page.getByRole('button', {name: 'Mention options'})).toBeVisible()
    const form = await editMention(page, 1)
    await expect(form.getByRole('combobox', {name: 'From'})).toBeFocused()
    await form.getByRole('switch', {name: 'Show Latest Version'}).click()
    await form.getByRole('button', {name: 'Done'}).click()
    const mentions = page.locator('[data-mention-kind="document"]')
    await expect(mentions).toHaveCount(2)
    await expect(mentions.first()).toHaveAttribute('data-inline-embed', 'hm://bafy-mention-account?v=v-current&l')
    await expect(mentions.last()).toHaveAttribute('data-inline-embed', 'hm://bafy-mention-account?v=v-current')
    await expect(page.locator('[data-id="mention-targets"] strong')).toHaveText('and')
  })

  test('updates a pinned mention live and rejoins the sentence when returning to inline', async ({page}) => {
    const original = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
    const form = await editMention(page, 1)
    await expect(form.getByRole('combobox', {name: 'From'})).toBeFocused()
    await expect(form.getByRole('switch', {name: 'Show Latest Version'})).not.toBeChecked()
    await form.getByRole('radio', {name: 'Card'}).click()
    await expect(page.locator('.block-embed[data-view="Card"]')).toHaveCount(1)
    await form.getByRole('radio', {name: 'Button'}).click()
    await form.getByLabel('Button text').fill('Read more')
    await expect(page.getByRole('button', {name: 'Read more'})).toBeVisible()
    await form.getByRole('radio', {name: 'Link', exact: true}).click()
    await expect(page.locator('[data-id="mention-targets"] a[data-hm-link]')).toHaveText('Projects')
    await page.keyboard.press('Escape')
    await expect(form).toBeHidden()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0]?.content)).toMatchObject([
      {text: 'See '},
      {type: 'inline-embed', mentionKind: 'account'},
      {text: ' in '},
      {type: 'link', href: 'hm://bafy-doc-uid/Projects?v=v1', content: [{text: 'Projects'}]},
      {text: ' today'},
    ])
    await expect(page.locator('.ProseMirror').first()).toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(original)
  })

  test('splits only at the selected mention when switching to a block', async ({page}) => {
    const original = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
    const form = await editMention(page, 1)
    await form.getByRole('radio', {name: 'Card'}).click()
    await form.getByRole('button', {name: 'Done'}).click()
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toMatchObject([
      {content: [{text: 'See '}, {type: 'inline-embed', mentionKind: 'account'}, {text: ' in '}]},
      {type: 'embed', props: {view: 'Card', url: 'hm://bafy-doc-uid/Projects?v=v1'}},
      {content: [{text: ' today'}]},
      ...original.slice(1),
    ])
    await expect(page.locator('.ProseMirror').first()).toBeFocused()
    await page.keyboard.press('ControlOrMeta+z')
    expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(original)
  })
})
