import {expect, test} from './fixtures'

// Opt out of clipboard permissions
test.use({clipboardPermissions: false})

async function insertTrailingEmbedCard(page: any) {
  await page.evaluate(() => {
    const editor = (window as any).TEST_EDITOR?.editor
    const firstBlock = editor?.topLevelBlocks?.[0]
    if (!editor || !firstBlock) throw new Error('Editor not ready')

    editor.insertBlocks(
      [
        {
          type: 'embed',
          props: {
            url: 'hm://z6MkrbYsRzKb1VABdvhsDSAk6JK8fAszKsyHhcaZigYeWCou/test-doc',
            view: 'Card',
          },
        },
      ],
      firstBlock.id,
      'after',
    )
  })
}

async function insertTrailingQueryCard(page: any) {
  await page.evaluate(() => {
    const editor = (window as any).TEST_EDITOR?.editor
    const firstBlock = editor?.topLevelBlocks?.[0]
    if (!editor || !firstBlock) throw new Error('Editor not ready')

    editor.insertBlocks(
      [
        {
          type: 'query',
          props: {
            style: 'Card',
            columnCount: '3',
            queryLimit: '',
            queryIncludes: '[{"space":"","path":"","mode":"Children"}]',
            querySort: '[{"term":"UpdateTime","reverse":false}]',
            banner: 'false',
            defaultOpen: 'false',
          },
        },
      ],
      firstBlock.id,
      'after',
    )
  })
}

test.describe('Selection Behavior', () => {
  test.describe('Text Selection', () => {
    // test('Should select text with keyboard shortcuts', async ({
    //   editorHelpers,
    //   page,
    // }) => {
    //   await editorHelpers.focusEditor()
    //   await editorHelpers.typeText('Hello World')

    //   // Select all with Cmd+A
    //   await editorHelpers.selectAll()
    //   // await page.waitForTimeout(50)

    //   const selectedText = await editorHelpers.getSelectedText()
    //   expect(selectedText).toBe('Hello World')
    // })

    test('Should select text with Shift+Arrow keys', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Hello')

      // Move to start
      await editorHelpers.pressKey('Home')

      // Select first 3 characters
      await editorHelpers.pressKey('Shift+ArrowRight')
      await editorHelpers.pressKey('Shift+ArrowRight')
      await editorHelpers.pressKey('Shift+ArrowRight')
      await page.waitForTimeout(50)

      const selectedText = await editorHelpers.getSelectedText()
      expect(selectedText).toBe('Hel')
    })

    test('Should select word with double-click', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Hello World')

      // Double-click on the first word
      const contentArea = editorHelpers.getContentArea()
      await contentArea.dblclick({position: {x: 30, y: 20}})
      await page.waitForTimeout(50)

      const selectedText = await editorHelpers.getSelectedText()
      // Should select a word
      expect(selectedText.length).toBeGreaterThan(0)
    })

    test('Should select line with triple-click', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Hello World')

      // Triple-click to select line
      const contentArea = editorHelpers.getContentArea()
      await contentArea.click({clickCount: 3, position: {x: 50, y: 20}})
      await page.waitForTimeout(100)

      const selectedText = await editorHelpers.getSelectedText()
      expect(selectedText).toContain('Hello World')
    })
  })

  test.describe('Selection Across Blocks', () => {
    test('Should select text across multiple blocks with Cmd+A', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('First block')
      await editorHelpers.pressKey('Enter')
      await page.waitForTimeout(100)
      await editorHelpers.typeText('Second block')

      await editorHelpers.selectAll()
      await page.waitForTimeout(200)

      const selectedText = await editorHelpers.getSelectedText()
      expect(selectedText).toContain('First block')
      expect(selectedText).toContain('Second block')
    })

    test('Should select and delete a trailing embed card with Cmd+A', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('First block')
      await insertTrailingEmbedCard(page)
      await page.waitForTimeout(200)

      await page.locator('[data-testid="editor-container"] p:has-text("First block")').click()
      await editorHelpers.selectAll()
      await page.waitForTimeout(200)

      await expect(page.locator('.bn-media-selected')).toHaveCount(1)

      await editorHelpers.pressKey('Backspace')
      await page.waitForTimeout(200)

      expect(await editorHelpers.getBlocks()).toEqual([])
    })

    test('Should select and delete a trailing query card with Cmd+A', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('First block')
      await insertTrailingQueryCard(page)
      await page.waitForTimeout(200)

      await page.locator('[data-testid="editor-container"] p:has-text("First block")').click()
      await editorHelpers.selectAll()
      await page.waitForTimeout(200)

      await expect(page.locator('.bn-media-selected')).toHaveCount(1)

      await editorHelpers.pressKey('Backspace')
      await page.waitForTimeout(200)

      expect(await editorHelpers.getBlocks()).toEqual([])
    })

    test('Should navigate between blocks with arrow keys', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('First')
      await editorHelpers.pressKey('Enter')
      await editorHelpers.typeText('Second')

      // Move the cursor to the first block with arrow up
      await editorHelpers.pressKey('ArrowUp')

      // Type at cursor position in first block
      await editorHelpers.typeText('!')

      const text = await editorHelpers.getEditorText()
      // The "!" should be either at the start or the end of the first block
      expect(text).toMatch(/First.*!|!.*First/)
    })
  })

  test.describe('Cursor Position', () => {
    test('Should maintain cursor position after typing', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('ABC')

      // Cursor is at end: ABC|
      // Move cursor left once to get: AB|C
      await editorHelpers.pressKey('ArrowLeft')

      // Type at cursor position: ABX|C
      await editorHelpers.typeText('X')

      const text = await editorHelpers.getEditorText()
      expect(text).toContain('ABXC')
    })

    test('Should place cursor at end when clicking empty area', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Hello')

      // Click at the end of the editor content area
      const contentArea = editorHelpers.getContentArea()
      await contentArea.click()
      await page.waitForTimeout(50)

      // Type should append
      await editorHelpers.typeText('!')

      const blocks = await editorHelpers.getBlocks()
      expect(blocks.length).toEqual(2)
      expect(blocks[0].content[0].text).toEqual('Hello')
      expect(blocks[1].content[0].text).toEqual('!')
    })
  })
})

test.describe('Formatting Toolbar', () => {
  test.describe('Text formatting via the formatting toolbar', () => {
    test('Formatting toolbar should show when text is select and hide when selection is collapsed', async ({
      editorHelpers,
      page,
    }) => {
      await editorHelpers.typeText('Hello World')

      // Select all
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)

      // Check that the formatting toolbar is visible
      const formattingToolbar = page.getByTestId('formatting-toolbar')
      await expect(formattingToolbar).toBeVisible()

      // Collapse selection by clicking in the editor
      await editorHelpers.getContentArea().click({position: {x: 5, y: 5}})
      await page.waitForTimeout(100)

      // Check that the formatting toolbar is hidden
      await expect(formattingToolbar).not.toBeVisible()
    })

    test('Should toggle bold formatting on and off with toolbar button', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Bold text')

      // Apply bold formatting with toolbar button
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)
      await expect(page.getByTestId('bold-button')).toBeVisible()
      await page.getByTestId('bold-button').click()
      await editorHelpers.getContentArea().click({position: {x: 5, y: 5}})
      await page.waitForTimeout(100)

      // Verify bold mark is applied
      const hasBoldAfterApply = await editorHelpers.hasMarkType('bold')
      expect(hasBoldAfterApply).toBe(true)
      const renderedBold = page.locator('[data-testid="editor-container"] strong').first()
      await expect(renderedBold).toHaveText('Bold text')
      const renderedBoldWeight = await renderedBold.evaluate((element) => getComputedStyle(element).fontWeight)
      expect(renderedBoldWeight).toBe('700')

      // Remove bold formatting with toolbar button
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)

      await expect(page.getByTestId('bold-button')).toBeVisible()
      await page.getByTestId('bold-button').click()
      await page.waitForTimeout(100)

      // Verify bold mark is removed
      const hasBoldAfterRemove = await editorHelpers.hasMarkType('bold')
      expect(hasBoldAfterRemove).toBe(false)
    })
  })

  test.describe('Text Formatting via Keyboard', () => {
    test('Should toggle bold formatting on and off with keyboard shortcut', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Bold text')
      await page.waitForTimeout(100)

      // Select all
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)

      // Apply bold formatting with keyboard shortcut
      await editorHelpers.pressKey('ControlOrMeta+B')
      await page.waitForTimeout(100)

      // Verify bold is applied
      const hasBoldAfterApply = await editorHelpers.hasMarkType('bold')
      expect(hasBoldAfterApply).toBe(true)

      // Remove box formatting with keyboard shortcut
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)
      await editorHelpers.pressKey('ControlOrMeta+B')
      await page.waitForTimeout(100)

      // Verify bold is removed
      const hasBoldAfterRemove = await editorHelpers.hasMarkType('bold')
      expect(hasBoldAfterRemove).toBe(false)
    })

    test('Should toggle italic formatting on and off with keyboard shortcut', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Italic text')
      await page.waitForTimeout(100)

      // Select all
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)

      // Apply italic with keyboard shortcut
      await editorHelpers.pressKey('ControlOrMeta+I')
      await page.waitForTimeout(100)

      // Verify italic mark is applied
      const hasItalicAfterApply = await editorHelpers.hasMarkType('italic')
      expect(hasItalicAfterApply).toBe(true)

      // Remove italic formatting with keyboard shortcut
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)
      await editorHelpers.pressKey('ControlOrMeta+I')
      await page.waitForTimeout(100)

      // Verify italic is removed
      const hasItalicAfterRemove = await editorHelpers.hasMarkType('italic')
      expect(hasItalicAfterRemove).toBe(false)
    })
  })

  test.describe('Formatting toolbar dropdown tests', () => {
    test('Should switch block type with dropdown', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Hello World')

      // Select all
      await editorHelpers.selectAll()
      await page.waitForTimeout(100)
      await expect(page.getByTestId('formatting-toolbar')).toBeVisible()

      // Switch block type from the style options popover.
      await page.getByTestId('style-options-trigger').click()
      await expect(page.getByTestId('style-options-panel')).toBeVisible()
      await page.getByTestId('block-type-heading').click()
      await page.waitForTimeout(100)

      const blocks = await editorHelpers.getBlocks()
      expect(blocks[0].type).toBe('heading')
      expect(blocks[0].content[0].text).toBe('Hello World')
    })

    test('Should switch group type with dropdown', async ({editorHelpers, page}) => {
      await editorHelpers.typeText('Parent')
      await editorHelpers.pressKey('Enter')
      await editorHelpers.typeText('Child 1')
      await editorHelpers.pressKey('Enter')
      await editorHelpers.typeText('Child 2')
      await editorHelpers.pressKey('Enter')
      await editorHelpers.typeText('Sibling')
      await page.waitForTimeout(100)

      // Select Child 1 and Child 2 by clicking Child 1 then shift-clicking Child 2
      await editorHelpers.selectText('Child 1')
      await page.waitForTimeout(50)
      const area = page.locator('[data-testid="editor-container"] [contenteditable="true"]').first()
      const child2 = area.locator(':text("Child 2")').first()
      await child2.click({modifiers: ['Shift']})
      await page.waitForTimeout(100)

      // Check that the correct text is selected
      const selectedText = await editorHelpers.getSelectedText()
      expect(selectedText).toContain('Child 1')
      expect(selectedText).toContain('Child 2')

      await expect(page.getByTestId('formatting-toolbar')).toBeVisible()

      // Set group type from the style options popover.
      await page.getByTestId('style-options-trigger').click()
      await expect(page.getByTestId('style-options-panel')).toBeVisible()
      await page.getByTestId('group-type-unordered').click()
      await page.waitForTimeout(500)

      // The two selected blocks become a single root-level Slot list; Parent and
      // Sibling stay plain paragraphs around it.
      const blocks = await editorHelpers.getBlocks()
      expect(blocks[0].content[0].text).toBe('Parent')

      const slot = blocks[1]
      expect(slot.type).toBe('slot')
      expect(slot.props.childrenType).toBe('Unordered')
      expect(slot.children[0].content[0].text).toBe('Child 1')
      expect(slot.children[1].content[0].text).toBe('Child 2')

      expect(blocks[2].content[0].text).toBe('Sibling')
    })
  })

  test("Should add a link with a link button's search input", async ({editorHelpers, page}) => {
    await editorHelpers.typeText('Hello Link')
    await page.waitForTimeout(100)
    await editorHelpers.selectText('Link')
    await page.waitForTimeout(100)
    const selectedText = await editorHelpers.getSelectedText()
    expect(selectedText).toBe('Link')
    await page.waitForTimeout(100)
    await expect(page.getByTestId('link-button')).toBeVisible()
    await page.getByTestId('link-button').click()
    await page.waitForTimeout(100)
    const destination = page.getByTestId('link-search-input')
    await expect(destination).toBeFocused()
    await expect(page.getByTestId('link-text-input')).toHaveValue('Link')
    await destination.fill('test')
    await page.getByTestId('search-result-Test HM Doc').click()
    await expect(destination).toHaveValue(/Test HM Doc/)
    expect(await editorHelpers.hasMarkType('link')).toBe(false)
    await page.getByRole('button', {name: 'Save', exact: true}).click()
    await expect(destination).not.toBeVisible()
    const blocks = await editorHelpers.getBlocks()
    expect(blocks[0].content[1].content[0].text).toBe('Link')
    expect(blocks[0].content[1].type).toBe('link')
    expect(blocks[0].content[1].href).toContain('hm://bafy-doc-uid/Root/Notes/Test HM Doc')
  })
})
test.describe('Slash Menu', () => {
  test('Should open slash menu when typing /', async ({editorHelpers, page}) => {
    await editorHelpers.typeText('/')

    // Wait for slash menu - Mantine Menu component
    const slashMenu = page.locator('.mantine-Menu-dropdown')
    await expect(slashMenu).toBeVisible({timeout: 5000})
  })

  test('Should close slash menu on Escape', async ({editorHelpers, page}) => {
    await editorHelpers.openSlashMenu()

    // Press Escape
    await editorHelpers.pressKey('Escape')
    await page.waitForTimeout(200)

    // Menu should be hidden
    const slashMenu = page.locator('.mantine-Menu-dropdown')
    await expect(slashMenu).not.toBeVisible({timeout: 2000})
  })

  test('Should navigate slash menu with arrow keys', async ({editorHelpers, page}) => {
    await editorHelpers.openSlashMenu()

    // Navigate down
    await editorHelpers.pressKey('ArrowDown')
    await page.waitForTimeout(50)

    // Menu should still be visible
    const slashMenu = page.locator('.mantine-Menu-dropdown')
    await expect(slashMenu).toBeVisible()
  })

  test('Should select item with Enter', async ({editorHelpers, page}) => {
    await editorHelpers.openSlashMenu()

    // Press Enter to select first item (Embed)
    await editorHelpers.pressKey('Enter')
    await page.waitForTimeout(200)

    // Menu should close
    const slashMenu = page.locator('.mantine-Menu-dropdown')
    await expect(slashMenu).not.toBeVisible({timeout: 2000})

    // Block type should change to embed (first slash menu item)
    const blocks = await editorHelpers.getBlocks()
    expect(blocks[0].type).toBe('embed')
  })
})

test.describe('Link Toolbar', () => {
  test('shortcut skips a bare cursor and stages a link on selected text', async ({page, editorHelpers}) => {
    await editorHelpers.typeText('Hello world')
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.getByTestId('hm-link-form')).toHaveCount(0)
    await editorHelpers.selectText('world')
    await expect(page.getByTestId('link-button')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    const destination = page.getByTestId('link-search-input')
    await expect(destination).toBeFocused()
    await destination.fill('example.com')
    expect(await editorHelpers.hasMarkType('link')).toBe(false)
    await destination.press('Escape')
    await expect(destination).toBeHidden()
    expect(await editorHelpers.hasMarkType('link')).toBe(false)
    await page.keyboard.press('ControlOrMeta+k')
    await destination.fill('example.com')
    await destination.press('Enter')
    await expect(editorHelpers.getContentArea().locator('a')).toHaveAttribute('href', 'https://example.com')
  })

  test('a standalone link becomes the block in place', async ({page, editorHelpers}) => {
    await editorHelpers.typeText('Only link')
    await editorHelpers.selectText('Only link')
    await page.getByTestId('link-button').click()
    const destination = page.getByTestId('link-search-input')
    await destination.fill('https://example.com')
    await destination.press('Enter')
    await editorHelpers.getContentArea().locator('a').click()
    await page.getByRole('button', {name: /Show as/}).click()
    await page.getByRole('menuitem', {name: 'Button'}).click()
    expect(await editorHelpers.getBlocks()).toMatchObject([
      {type: 'button', props: {url: 'https://example.com', name: 'Only link'}},
    ])
  })

  test('comment shortcuts and Enter edit links without posting the comment', async ({page}) => {
    await page.goto('/?real=1&comment=1')
    const composer = page.locator('[data-testid="comment-harness"] .ProseMirror')
    await composer.click()
    await page.keyboard.type('Read this')
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft')
    await expect(page.getByTestId('link-button')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    const destination = page.getByTestId('link-search-input')
    await expect(destination).toBeFocused()
    await destination.fill('https://example.com')
    await destination.press('Enter')
    const link = composer.locator('[data-hm-link]')
    await expect(link).toHaveText('this')
    await link.click()
    await page.getByTestId('hm-link-preview-edit-button').click()
    const text = page.getByTestId('link-text-input')
    await text.fill('more')
    await text.press('Enter')
    await expect(link).toHaveText('more')
    await expect(page.getByTestId('comment-harness')).not.toHaveAttribute('data-submitted', 'true')
  })

  test('Escape in document search cancels without leaving edit mode', async ({page}) => {
    await page.goto('/?real=1&fixture=withExternalLink')
    await page.waitForFunction(() => !!window.TEST_MACHINE && !!window.TEST_EDITOR)
    await page.evaluate(() => window.TEST_MACHINE.send({type: 'edit.start'}))
    const link = page.locator('.ProseMirror [data-hm-link]')
    await link.click()
    await page.getByRole('button', {name: 'Open link', exact: true}).click()
    expect(await page.evaluate(() => (window as any).TEST_OPEN_URL)).toEqual([{url: 'https://example.com'}])
    await page.getByTestId('hm-link-preview-edit-button').click()
    const destination = page.getByTestId('link-search-input')
    await destination.fill('test')
    await expect(page.getByTestId('search-result-Test HM Doc')).toBeVisible()
    await destination.press('Escape')
    await expect(destination).toBeHidden()
    await expect(link).toHaveAttribute('data-hm-link', 'https://example.com')
    await expect(page.locator('.ProseMirror').first()).toHaveAttribute('contenteditable', 'true')
  })

  test.describe('External link', () => {
    test.use({editorFixture: 'withExternalLink', clipboardPermissions: true})

    test('a registered site supports Seed display choices and keeps its URL through label edits', async ({
      page,
      editorHelpers,
    }) => {
      const link = editorHelpers.getContentArea().locator('a')
      await link.click()
      await page.getByTestId('hm-link-preview-edit-button').click()
      const destination = page.getByTestId('link-search-input')
      const url = 'https://seed.test/Notes?v=pinned'
      await destination.fill(url)
      await destination.press('Enter')
      await expect(link).toHaveAttribute('data-hm-link', url)
      await page.keyboard.press('ArrowLeft')
      await page.getByRole('button', {name: /Show as/}).click()
      await expect(page.getByRole('menuitem', {name: /Mention/})).toContainText('Notes')
      await page.keyboard.press('Escape')
      await page.getByTestId('hm-link-preview-edit-button').click()
      const text = page.getByTestId('link-text-input')
      await text.fill('Updated')
      await text.press('Enter')
      await expect(link).toHaveAttribute('data-hm-link', url)
      await expect(link).toHaveText('Updated')
    })

    test('caret navigation and copy keep the link intact', async ({page, editorHelpers}) => {
      const area = editorHelpers.getContentArea()
      await area.locator('a').click()
      await page.keyboard.press('ArrowLeft')
      await page.getByRole('button', {name: 'Copy link', exact: true}).click()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://example.com')
      await expect(area.locator('a')).toHaveText('Link')
    })

    test('only click activates the toolbar and Edit applies both fields live with one undo', async ({
      page,
      editorHelpers,
    }) => {
      const link = editorHelpers.getContentArea().locator('a')
      await link.hover()
      await expect(page.getByTestId('hm-link-preview')).toBeHidden()
      await link.click()
      await page.getByTestId('hm-link-preview-edit-button').click()
      const label = page.getByTestId('link-text-input')
      const destination = page.getByTestId('link-search-input')
      await expect(label).toBeFocused()
      await expect(destination).toHaveValue('https://example.com')
      await label.fill('New Link')
      await destination.fill('https://second.example')
      await expect(link).toHaveText('New Link')
      await expect(link).toHaveAttribute('href', 'https://second.example')
      await page.getByRole('button', {name: 'Save', exact: true}).click()
      await expect(link).toHaveText('New Link')
      await expect(link).toHaveAttribute('href', 'https://second.example')
      await page.keyboard.press('ControlOrMeta+z')
      await expect(link).toHaveText('Link')
      await expect(link).toHaveAttribute('href', 'https://example.com')
    })

    test('edits the selected link live when two labels share a URL', async ({page, editorHelpers}) => {
      await page.evaluate(() => {
        const editor = window.TEST_EDITOR.editor!
        const href = 'https://example.com'
        editor.updateBlock(editor.topLevelBlocks[0]!, {
          content: [
            {type: 'link', href, content: 'First'},
            {type: 'text', text: ' and ', styles: {}},
            {type: 'link', href, content: 'Second'},
          ],
        })
        editor._tiptapEditor.commands.setTextSelection(4)
      })
      await page.getByTestId('hm-link-preview-edit-button').click()
      const input = page.getByTestId('link-text-input')
      await expect(input).toHaveValue('First')
      await input.fill('')
      await input.pressSequentially('Edited')
      await expect(input).toBeFocused()
      const links = editorHelpers.getContentArea().locator('a')
      await expect(links).toHaveText(['Edited', 'Second'])
      const url = page.getByTestId('link-search-input')
      await url.fill('https://example.com/edited')
      await expect(links.first()).toHaveAttribute('href', 'https://example.com/edited')
      await expect(links.last()).toHaveAttribute('href', 'https://example.com')
      await url.press('Escape')
      await page.locator('.ProseMirror').first().focus()
      await page.keyboard.press('ControlOrMeta+z')
      await expect(links).toHaveText(['First', 'Second'])
      await expect(links.first()).toHaveAttribute('href', 'https://example.com')
    })

    test('outside dismissal keeps a selected destination on an existing link', async ({page, editorHelpers}) => {
      const link = editorHelpers.getContentArea().locator('a')
      await link.click()
      await page.keyboard.press('ControlOrMeta+k')
      await expect(page.getByTestId('link-text-input')).toBeFocused()
      const destination = page.getByTestId('link-search-input')
      await destination.fill('test')
      await expect(page.getByTestId('search-result-Test HM Doc')).toBeVisible()
      await destination.press('Enter')
      await expect(destination).toHaveValue(/Test HM Doc/)
      await expect(link).toHaveAttribute('data-hm-link', /^hm:\/\//)
      await page.getByTestId('editor-info').click()
      await expect(destination).toBeHidden()
      await expect(link).toHaveAttribute('data-hm-link', /^hm:\/\//)
    })

    test('selected link keeps formatting tools and exposes just Link and Button', async ({page, editorHelpers}) => {
      const link = editorHelpers.getContentArea().locator('a')
      await link.click()
      await link.selectText()
      const trigger = page.getByTestId('link-button')
      await expect(trigger).toHaveAttribute('aria-pressed', 'true')
      await trigger.click()
      await expect(page.getByTestId('formatting-toolbar')).toBeHidden()
      await page.getByRole('button', {name: /Show as/}).click()
      await expect(page.getByRole('menuitem')).toHaveCount(2)
      await page.getByRole('menuitem', {name: 'Button'}).click()
      const blocks = await editorHelpers.getBlocks()
      expect(blocks[0].content).toMatchObject([{text: 'Hello Link'}])
      expect(blocks[1]).toMatchObject({type: 'button', props: {url: 'https://example.com', name: 'Link'}})
    })

    test('unlink keeps the words and other links in the same paragraph', async ({page, editorHelpers}) => {
      await editorHelpers.selectText('Hello')
      await page.getByTestId('link-button').click()
      const destination = page.getByTestId('link-search-input')
      await destination.fill('https://example.com')
      await destination.press('Enter')
      const links = editorHelpers.getContentArea().locator('a')
      await expect(links).toHaveCount(2)
      await links.first().click()
      await page.getByRole('button', {name: 'Unlink'}).click()
      await expect(links).toHaveCount(1)
      await expect(links).toHaveText('Link')
      await expect(editorHelpers.getContentArea()).toContainText('Hello Link')
    })
  })

  test.describe('Styled links', () => {
    test.use({editorFixture: 'withStyledLinks'})

    test('a partial selection targets the whole link and keeps formatting on URL changes', async ({
      page,
      editorHelpers,
    }) => {
      const area = editorHelpers.getContentArea()
      await area.getByText('styled', {exact: true}).click()
      await page.keyboard.press('Shift+ArrowLeft')
      await expect(page.getByTestId('link-button')).toHaveAttribute('aria-pressed', 'true')
      await page.keyboard.press('ControlOrMeta+k')
      await expect(page.getByTestId('link-text-input')).toHaveValue('styled words')
      const destination = page.getByTestId('link-search-input')
      await destination.fill('https://new.example')
      await destination.press('Enter')
      await expect(area.locator('[data-hm-link="https://example.com"]')).toHaveText('First')
      await expect(area.locator('strong')).toHaveText('styled')
      await expect(area).toContainText('First and styled words remain.')
      expect((await editorHelpers.getBlocks())[0].content[2].href).toBe('https://new.example')
    })

    test('a card pins a block reference while keeping the sentence, styles and neighbor', async ({
      page,
      editorHelpers,
    }) => {
      const area = editorHelpers.getContentArea()
      await area.getByText('styled', {exact: true}).click()
      await page.getByRole('button', {name: /Show as/}).click()
      await page.getByRole('menuitem', {name: 'Card'}).click()
      await expect(area.locator('p').first()).toHaveText('First and styled words remain.')
      await expect(area.locator('strong').first()).toHaveText('styled')
      const blocks = await editorHelpers.getBlocks()
      expect(blocks[0].content[0].href).toBe('https://example.com')
      expect(blocks[1].props.url).toBe('hm://bafy-doc-uid/Notes?v=pinned#block123')
    })
  })

  test.describe('Seed link', () => {
    test.use({editorFixture: 'withHmLink'})
    for (const [label, view] of [
      ['Card', 'Card'],
      ['Content embed', 'Content'],
    ] as const) {
      test('move below as ' + label, async ({page, editorHelpers}) => {
        await editorHelpers.getContentArea().locator('a').click()
        await page.getByRole('button', {name: /Show as/}).click()
        await expect(page.getByRole('menuitem')).toHaveCount(5)
        await page.getByRole('menuitem', {name: label}).click()
        const blocks = await editorHelpers.getBlocks()
        expect(blocks[0].content).toMatchObject([{text: 'Hello Link'}])
        expect(blocks[1]).toMatchObject({
          type: 'embed',
          props: {view, url: expect.stringContaining('hm://bafy-doc-uid')},
        })
      })
    }

    test('Mention replaces just the linked text', async ({page, editorHelpers}) => {
      await editorHelpers.getContentArea().locator('a').click()
      await page.getByRole('button', {name: /Show as/}).click()
      await page.getByRole('menuitem', {name: /Mention/}).click()
      await expect(editorHelpers.getContentArea().locator('[data-inline-embed]')).toBeVisible()
      await expect(editorHelpers.getContentArea()).toContainText('Hello ')
    })
  })
})
