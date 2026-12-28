import {describe, expect, it, vi} from 'vitest'
import {getSlashMenuItems} from './slash-menu-items'

describe('getSlashMenuItems', () => {
  it('omits both child creation commands when inline drafts are unavailable', () => {
    const items = getSlashMenuItems({
      docId: {id: 'hm://uid/private', uid: 'uid', path: ['private'], version: null, blockRef: null} as any,
    })

    expect(items.filter((item) => item.group === 'New').map((item) => item.name)).toEqual(['Embed'])
  })
  it('keeps the cursor in a newly inserted code block', () => {
    const currentBlock = {id: 'block-1', content: []}
    const tr = {scrollIntoView: vi.fn(() => 'scroll-tr')}
    const editor = {
      getTextCursorPosition: vi.fn(() => ({block: currentBlock})),
      updateBlock: vi.fn(),
      _tiptapEditor: {
        state: {tr},
        view: {dispatch: vi.fn()},
      },
    }

    const item = getSlashMenuItems().find((item) => item.name === 'Code Block')

    item!.execute(editor as any)

    expect(editor.updateBlock).toHaveBeenCalledWith(
      currentBlock,
      {
        type: 'code-block',
        props: {language: ''},
      },
      true,
    )
    expect(editor._tiptapEditor.view.dispatch).toHaveBeenCalledWith('scroll-tr')
  })

  it.each(['Document', 'Collection'])(
    'inserts a child %s as a draft card without stealing title focus',
    async (kind) => {
      const currentBlock = {id: 'block-1', content: [{type: 'text', text: '/'}]}
      const editor = {
        getTextCursorPosition: vi.fn(() => ({block: currentBlock})),
        updateBlock: vi.fn(),
        focus: vi.fn(),
        setTextCursorPosition: vi.fn(),
        _tiptapEditor: {
          commands: {
            command: vi.fn(),
          },
        },
      }
      const onCreateInlineDraft = vi.fn().mockResolvedValue({draftId: 'draft-1', draftPath: ['parent', '-draft-1']})

      const items = getSlashMenuItems({
        docId: {id: 'hm://uid/parent', uid: 'uid', path: ['parent'], version: null, blockRef: null} as any,
        onCreateInlineDraft,
      })
      expect(items.filter((item) => item.group === 'New').map((item) => [item.name, item.hint])).toEqual([
        ['Document', 'Create a new document here'],
        ['Collection', 'Create a new collection here'],
        ['Embed', 'Insert a Hypermedia Embed'],
      ])
      expect(items.some((item) => ['Card', 'Query', 'New document'].includes(item.name))).toBe(false)
      const item = items.find((item) => item.name === kind)

      await item!.execute(editor as any)

      expect(onCreateInlineDraft).toHaveBeenCalledOnce()
      const [parent, options] = onCreateInlineDraft.mock.calls[0]!
      expect(parent.id).toBe('hm://uid/parent')
      if (kind === 'Collection') {
        expect(options.initialContent).toHaveLength(1)
        expect(options.initialContent[0].block).toMatchObject({
          id: expect.any(String),
          type: 'Query',
          attributes: {style: 'Table', query: {includes: [{space: '', path: '', mode: 'Children'}]}},
        })
      } else {
        expect(options).toBeUndefined()
      }
      expect(editor.updateBlock).toHaveBeenCalledWith(currentBlock, {
        type: 'embed',
        props: {draftId: 'draft-1', url: '', view: 'Card'},
      })
      expect(editor.focus).not.toHaveBeenCalled()
      expect(editor.setTextCursorPosition).not.toHaveBeenCalled()
    },
  )
})
