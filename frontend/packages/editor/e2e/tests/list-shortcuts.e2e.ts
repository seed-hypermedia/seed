import {expect, test} from './fixtures'

test.use({clipboardPermissions: false})

/** Puts a heading under another heading and the cursor at the start of the nested one. */
async function nestedHeadingAtStart(page: import('@playwright/test').Page) {
  const ids = await page.evaluate(() => {
    const ed = window.TEST_EDITOR.editor
    if (!ed) throw new Error('TEST_EDITOR.editor not found')
    const [parent] = ed.insertBlocks(
      [
        {
          type: 'heading',
          content: [{type: 'text', text: 'Heading 1', styles: {}}],
          children: [{type: 'heading', content: [{type: 'text', text: 'Heading 2', styles: {}}]}],
        },
      ],
      ed.topLevelBlocks[0]!.id,
      'after',
    )
    const childId = ed.getBlock(parent!.id)!.children[0]!.id
    ed.setTextCursorPosition(childId, 'start')
    ed.focus()
    return {parentId: parent!.id, childId}
  })
  await expect(page.getByText('Heading 2', {exact: true})).toBeVisible()
  return ids
}

function parentList(page: import('@playwright/test').Page, parentId: string) {
  return page.evaluate((id) => {
    const parent = window.TEST_EDITOR.editor!.getBlock(id)!
    return {
      childrenType: parent.props.childrenType,
      children: parent.children.map((c: any) => ({type: c.type, text: c.content?.[0]?.text})),
    }
  }, parentId)
}

test.describe('List shortcuts on a heading', () => {
  for (const [shortcut, listType] of [
    ['- ', 'Unordered'],
    ['1. ', 'Ordered'],
  ] as const) {
    test(`"${shortcut.trim()}" at the start of a nested heading makes it a ${listType} item`, async ({
      editorHelpers,
      page,
    }) => {
      const {parentId} = await nestedHeadingAtStart(page)

      await editorHelpers.typeText(shortcut)

      await expect
        .poll(() => parentList(page, parentId))
        .toEqual({
          childrenType: listType,
          children: [{type: 'heading', text: 'Heading 2'}],
        })
    })

    test(`"${shortcut.trim()}" at the start of a top-level heading lists it like a paragraph`, async ({
      editorHelpers,
      page,
    }) => {
      const results: Record<string, unknown> = {}
      for (const type of ['paragraph', 'heading'] as const) {
        const blockId = await topLevelBlockAtStart(page, type, `Top ${type}`)
        await editorHelpers.typeText(shortcut)
        await expect.poll(() => listAround(page, blockId)).toMatchObject({listType: listType, text: `Top ${type}`})
        results[type] = await listAround(page, blockId)
      }
      expect(results.heading).toEqual({...(results.paragraph as object), type: 'heading', text: 'Top heading'})
    })
  }
})

/** Replaces the document with one top-level block of the given type and puts the cursor at its start. */
async function topLevelBlockAtStart(
  page: import('@playwright/test').Page,
  type: 'paragraph' | 'heading',
  text: string,
) {
  const blockId = await page.evaluate(
    ({type, text}) => {
      const ed = window.TEST_EDITOR.editor
      if (!ed) throw new Error('TEST_EDITOR.editor not found')
      const [block] = ed
        .insertBlocks(
          [
            {type: 'paragraph', content: [{type: 'text', text: 'Intro', styles: {}}]},
            {type, content: [{type: 'text', text, styles: {}}]},
          ],
          ed.topLevelBlocks[0]!.id,
          'before',
        )
        .slice(1)
      ed.removeBlocks(ed.topLevelBlocks.filter((b: any) => b.id !== block!.id && b.content?.[0]?.text !== 'Intro'))
      ed.setTextCursorPosition(block!.id, 'start')
      ed.focus()
      return block!.id
    },
    {type, text},
  )
  await expect(page.getByText(text, {exact: true})).toBeVisible()
  return blockId
}

/** The block's type and text, and the list type of the group it sits in. */
function listAround(page: import('@playwright/test').Page, blockId: string) {
  return page.evaluate((id) => {
    const find = (blocks: any[], parent: any): any => {
      for (const block of blocks) {
        if (block.id === id) return {block, parent}
        const found = find(block.children ?? [], block)
        if (found) return found
      }
      return null
    }
    const found = find(window.TEST_EDITOR.editor!.topLevelBlocks, null)
    if (!found) return null
    return {
      type: found.block.type,
      text: found.block.content?.[0]?.text,
      listType: found.parent?.props.childrenType ?? 'root',
    }
  }, blockId)
}
