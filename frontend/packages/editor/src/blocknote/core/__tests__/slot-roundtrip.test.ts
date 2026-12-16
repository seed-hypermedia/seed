// @vitest-environment jsdom
import {blocksToMarkdown} from '@seed-hypermedia/client/blocks-to-markdown'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import type {HMBlockNode, HMDocument} from '@seed-hypermedia/client/hm-types'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {markdownBlockNodesToHMBlockNodes, parseMarkdown} from '@seed-hypermedia/client/markdown-to-blocks'
import {TextSelection} from 'prosemirror-state'
import {describe, expect, it} from 'vitest'
// BlockNoteEditor must load before the HM schema, which depends on it through a cycle.
import {BlockNoteEditor} from '../BlockNoteEditor'
import {hmBlockSchema} from '../../../schema'

/**
 * A document written as Markdown (agents, CLI, SDK) must survive the editor:
 * open it, make an edit somewhere else, publish, and every block the user did
 * not touch is stored exactly as it was. Lists that need an invisible Slot,
 * at the root or under a heading, are the shapes that used to be rewritten.
 */

const EDITED_ID = 'edited-block'

function doc(content: HMBlockNode[]): HMDocument {
  return {account: 'test', path: '', version: 'v1', metadata: {}, authors: [], content, genesis: 'g1'} as any
}

function fromMarkdown(markdown: string): HMBlockNode[] {
  return markdownBlockNodesToHMBlockNodes(parseMarkdown(markdown).tree)
}

/** What gets compared: everything the protocol stores for a block tree. */
type Shape = {id: string; type: string; text: string; attributes: Record<string, unknown>; children: Shape[]}
function shape(nodes: HMBlockNode[] | undefined): Shape[] {
  return (nodes ?? []).map((node) => {
    const block = node.block as any
    const attributes: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(block.attributes ?? {})) {
      // Group is the default children type; absent and Group are the same thing.
      if (key === 'childrenType' && (value === 'Group' || value == null)) continue
      if (value === undefined || value === null || value === '') continue
      attributes[key] = value
    }
    return {id: block.id, type: block.type, text: block.text ?? '', attributes, children: shape(node.children)}
  })
}

function openInEditor(blocks: HMBlockNode[]) {
  const initialContent = [
    ...hmBlocksToEditorContent(blocks, {childrenType: 'Group'}),
    {id: EDITED_ID, type: 'paragraph', content: ''},
  ]
  return new BlockNoteEditor({initialContent: initialContent as any, blockSchema: hmBlockSchema})
}

/** Type into the last root block, the way a user edit reaches the normalization plugins. */
function typeAtEnd(editor: BlockNoteEditor<any>) {
  const {state, view} = editor._tiptapEditor
  let pos = -1
  state.doc.descendants((node, at) => {
    if (node.type.name === 'blockNode' && node.attrs.id === EDITED_ID) pos = at
    return pos < 0
  })
  if (pos < 0) throw new Error('edited block not found')
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos + 2)))
  view.dispatch(editor._tiptapEditor.state.tr.insertText('typed'))
}

/** The document as it would be stored, without the block typed into and the editor's trailing empty line. */
function publishedBlocks(editor: BlockNoteEditor<any>): HMBlockNode[] {
  const nodes = editorBlocksToHMBlockNodes(editor.topLevelBlocks as any)
  const edited = nodes.findIndex((node) => node.block.id === EDITED_ID)
  expect(edited).toBeGreaterThanOrEqual(0)
  expect((nodes[edited]!.block as any).text).toBe('typed')
  for (const trailing of nodes.slice(edited + 1)) {
    expect((trailing.block as any).text).toBe('')
    expect(trailing.children ?? []).toEqual([])
  }
  return nodes.slice(0, edited)
}

function countSlots(nodes: Shape[]): number {
  return nodes.reduce((n, node) => n + (node.type === 'Slot' ? 1 : 0) + countSlots(node.children), 0)
}

const CASES: Array<{name: string; markdown: string; slots: number}> = [
  {name: 'heading, list, trailing paragraph', markdown: '# H\n\n- a\n- b\n\nAfter para.\n', slots: 1},
  {name: 'list at the start of the document', markdown: '- one\n- two\n\nAfter.\n', slots: 1},
  {name: 'list after a code block', markdown: 'Intro\n\n```js\ncode\n```\n\n- one\n- two\n', slots: 1},
  {name: 'two different lists in a row', markdown: 'Intro:\n\n- one\n\n1. first\n2. second\n', slots: 1},
  {
    name: 'nested headings each with a list and a tail',
    markdown: '# A\n\n- a1\n- a2\n\nTail A.\n\n## B\n\n1. b1\n2. b2\n\nTail B.\n\n## C\n\n> quoted\n\nTail C.\n',
    slots: 3,
  },
  {
    name: 'list under a heading after a code block',
    markdown: '# H\n\n```js\ncode\n```\n\n- one\n- two\n\nTail.\n',
    slots: 1,
  },
  {
    name: 'nested lists inside a slot under a heading',
    markdown: '# H\n\n- a\n  - a.1\n  - a.2\n- b\n\nTail.\n',
    slots: 1,
  },
  {name: 'heading whose only children are a list', markdown: '# H\n\n- a\n- b\n', slots: 0},
  {name: 'list under a text paragraph', markdown: 'Intro:\n\n- one\n- two\n', slots: 0},
]

describe('Markdown documents survive an edit in the editor', () => {
  for (const {name, markdown, slots} of CASES) {
    it(name, () => {
      const stored = fromMarkdown(markdown)
      expect(countSlots(shape(stored))).toBe(slots)
      // No list is carried by an empty paragraph.
      const emptyContainers = JSON.stringify(shape(stored)).match(
        /"type":"Paragraph","text":"","attributes":\{"childrenType"/g,
      )
      expect(emptyContainers).toBeNull()

      const editor = openInEditor(stored)
      typeAtEnd(editor)
      const published = publishedBlocks(editor)

      expect(shape(published)).toEqual(shape(stored))

      // And the Markdown the next agent reads is the Markdown that was written.
      const exported = blocksToMarkdown(doc(stored))
      expect(blocksToMarkdown(doc(published))).toBe(exported)
      expect(shape(fromMarkdown(exported))).toEqual(shape(stored))
    })
  }

  it('keeps an explicit Slot after a text sibling under a heading', () => {
    const stored: HMBlockNode[] = [
      {
        block: {type: 'Heading', id: 'h', text: 'H', annotations: [], attributes: {childrenType: 'Group'}} as any,
        children: [
          {block: {type: 'Paragraph', id: 'p', text: 'Intro', annotations: [], attributes: {}} as any, children: []},
          {
            block: {type: 'Slot', id: 's', attributes: {childrenType: 'Ordered'}} as any,
            children: [
              {block: {type: 'Paragraph', id: 'i', text: 'one', annotations: [], attributes: {}} as any, children: []},
            ],
          },
        ],
      },
    ]
    const editor = openInEditor(stored)
    typeAtEnd(editor)
    expect(shape(publishedBlocks(editor))).toEqual(shape(stored))
    const exported = blocksToMarkdown(doc(stored))
    expect(shape(fromMarkdown(exported))).toEqual(shape(stored))
  })
})

describe('list keys inside a Slot under a heading', () => {
  type Tree = {id: string; type: string; childrenType?: string; children: Tree[]}
  function tree(editor: BlockNoteEditor<any>): Tree[] {
    const walk = (group: any): Tree[] => {
      const out: Tree[] = []
      group.forEach((child: any) => {
        const node: Tree = {id: child.attrs.id, type: child.firstChild.type.name, children: []}
        if (child.childCount > 1) {
          node.childrenType = child.lastChild.attrs.listType
          node.children = walk(child.lastChild)
        }
        out.push(node)
      })
      return out
    }
    return walk(editor._tiptapEditor.state.doc.firstChild)
  }
  function cursorAtStart(editor: BlockNoteEditor<any>, id: string) {
    const {state, view} = editor._tiptapEditor
    let pos = -1
    state.doc.descendants((node, at) => {
      if (node.type.name === 'blockNode' && node.attrs.id === id) pos = at
      return pos < 0
    })
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos + 2)))
  }
  function press(editor: BlockNoteEditor<any>, key: string, shiftKey = false) {
    const {view} = editor._tiptapEditor
    const event = new KeyboardEvent('keydown', {key, shiftKey, bubbles: true, cancelable: true})
    return view.someProp('handleKeyDown', (handler) => handler(view, event))
  }
  const underHeading = () =>
    new BlockNoteEditor({
      blockSchema: hmBlockSchema,
      initialContent: [
        {
          id: 'h',
          type: 'heading',
          content: 'H',
          children: [
            {
              id: 's',
              type: 'slot',
              props: {childrenType: 'Unordered'},
              children: [
                {id: 'i1', type: 'paragraph', content: 'one'},
                {id: 'i2', type: 'paragraph', content: 'two'},
                {id: 'i3', type: 'paragraph', content: 'three'},
              ],
            },
            {id: 'tail', type: 'paragraph', content: 'tail'},
          ],
        },
      ] as any,
    })

  it('Backspace at the start of a middle item lifts it out and splits the Slot', () => {
    const editor = underHeading()
    cursorAtStart(editor, 'i2')
    press(editor, 'Backspace')
    const h = tree(editor)[0]!
    expect(h.children.map((c) => [c.type, c.children.map((i) => i.id)])).toEqual([
      ['slot', ['i1']],
      ['paragraph', []],
      ['slot', ['i3']],
      ['paragraph', []],
    ])
    expect(h.children[1]!.id).toBe('i2')
    expect(h.children[3]!.id).toBe('tail')
  })

  it('Shift-Tab on the first item makes it a plain block before the list', () => {
    const editor = underHeading()
    cursorAtStart(editor, 'i1')
    press(editor, 'Tab', true)
    const h = tree(editor)[0]!
    expect(h.children.map((c) => c.id).slice(0, 2)).toEqual(['i1', 's'])
    expect(h.children[0]!.type).toBe('paragraph')
    expect(h.children[1]!.children.map((i) => i.id)).toEqual(['i2', 'i3'])
  })
})
