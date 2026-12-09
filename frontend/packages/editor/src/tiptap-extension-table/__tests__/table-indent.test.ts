// @vitest-environment jsdom
import {CellSelection} from '@tiptap/pm/tables'
import {describe, expect, it} from 'vitest'
import {BlockNoteEditor} from '../../blocknote/core/BlockNoteEditor'
import type {PartialBlock} from '../../blocknote/core/extensions/Blocks/api/blockTypes'
import {hmBlockSchema} from '../../schema'

const cell = (id: string, columnId: string, text: string) => ({
  id,
  type: 'paragraph' as const,
  props: {columnId},
  content: [{type: 'text' as const, text, styles: {}}],
  children: [],
})

const table = {
  id: 'table',
  type: 'table',
  props: {},
  content: [],
  children: [
    {id: 'col-0', type: 'tableColumn', props: {}, content: [], children: []},
    {id: 'col-1', type: 'tableColumn', props: {}, content: [], children: []},
    {
      id: 'row-0',
      type: 'tableRow',
      props: {},
      content: [],
      children: [cell('c0', 'col-0', 'A'), cell('c1', 'col-1', 'B')],
    },
  ],
} as PartialBlock<any>

const paragraph = (id: string, text: string, extra: Partial<PartialBlock<any>> = {}) =>
  ({id, type: 'paragraph', props: {}, content: [{type: 'text', text, styles: {}}], children: [], ...extra}) as any

function createEditor(initialContent: PartialBlock<any>[]) {
  return new BlockNoteEditor({initialContent, blockSchema: hmBlockSchema})
}

/** Places a collapsed cursor at offset inside the paragraph of the cell with cellId. */
function placeCursorInCell(editor: BlockNoteEditor<any>, cellId: string, offset = 0) {
  let pos = -1
  editor._tiptapEditor.state.doc.descendants((node, nodePos) => {
    if (pos >= 0) return false
    if (node.type.name === 'tableCell' && node.attrs.id === cellId) pos = nodePos + 2 + offset
    return pos < 0
  })
  editor._tiptapEditor.commands.setTextSelection(pos)
}

/** Selects the cells from anchorId to headId as a CellSelection. */
function selectCells(editor: BlockNoteEditor<any>, anchorId: string, headId: string) {
  const cellPos: Record<string, number> = {}
  const {doc} = editor._tiptapEditor.state
  doc.descendants((node, nodePos) => {
    if (node.type.name === 'tableCell') cellPos[node.attrs.id] = nodePos
    return true
  })
  const view = editor._tiptapEditor.view
  view.dispatch(view.state.tr.setSelection(CellSelection.create(doc, cellPos[anchorId]!, cellPos[headId]!)))
}

function pressTab(editor: BlockNoteEditor<any>, shiftKey = false) {
  const view = editor._tiptapEditor.view
  const event = new KeyboardEvent('keydown', {key: 'Tab', shiftKey, bubbles: true, cancelable: true})
  view.someProp('handleKeyDown', (handler) => handler(view, event))
}

/** Presses Shift-Tab and waits for the lift, which the block-level handler applies on the next tick. */
async function pressShiftTab(editor: BlockNoteEditor<any>) {
  pressTab(editor, true)
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function selectedCellIds(editor: BlockNoteEditor<any>) {
  const selection = editor._tiptapEditor.state.selection
  expect(selection).toBeInstanceOf(CellSelection)
  const ids: string[] = []
  ;(selection as CellSelection).forEachCell((node) => ids.push(node.attrs.id))
  return ids
}

const nestedTableDoc = () => [
  paragraph('list', 'List', {
    props: {childrenType: 'Ordered'},
    children: [
      paragraph('item', 'Item', {props: {childrenType: 'Group'}, children: [table]}),
      paragraph('next', 'Next'),
    ],
  }),
]

function cursorText(editor: BlockNoteEditor<any>) {
  return editor._tiptapEditor.state.selection.$from.parent.textContent
}

describe('Tab on a table', () => {
  it('nests the table as an unnumbered child of the list item above when the cursor is at the start of the first cell', () => {
    const editor = createEditor([
      paragraph('list', 'List', {props: {childrenType: 'Ordered'}, children: [paragraph('item', 'Item'), table]}),
    ])
    placeCursorInCell(editor, 'c0')

    pressTab(editor)

    const [list] = editor.topLevelBlocks as any[]
    expect(list.children.map((b: any) => b.id)).toEqual(['item'])
    const [item] = list.children
    expect(item.props.childrenType).toBe('Group')
    expect(item.children.map((b: any) => b.type)).toEqual(['table'])
    expect(cursorText(editor)).toBe('A')
  })

  it('moves to the next cell when the cursor is not at the start of the first cell', () => {
    const editor = createEditor([paragraph('above', 'Above'), table])
    placeCursorInCell(editor, 'c0', 1)

    pressTab(editor)

    expect(editor.topLevelBlocks.map((b: any) => b.id)).toEqual(['above', 'table'])
    expect(cursorText(editor)).toBe('B')
  })

  it.each([
    ['all cells', 'c0', 'c1'],
    ['a single cell that is not the first', 'c1', 'c1'],
  ])('nests the table with %s selected and keeps the cells selected', (_label, anchorId, headId) => {
    const editor = createEditor([
      paragraph('list', 'List', {props: {childrenType: 'Ordered'}, children: [paragraph('item', 'Item'), table]}),
    ])
    selectCells(editor, anchorId, headId)

    pressTab(editor)

    const [list] = editor.topLevelBlocks as any[]
    expect(list.children.map((b: any) => b.id)).toEqual(['item'])
    const [item] = list.children
    expect(item.props.childrenType).toBe('Group')
    expect(item.children.map((b: any) => b.type)).toEqual(['table'])
    const selection = editor._tiptapEditor.state.selection
    expect(selection).toBeInstanceOf(CellSelection)
    const selectedIds: string[] = []
    ;(selection as CellSelection).forEachCell((node) => selectedIds.push(node.attrs.id))
    expect(selectedIds).toEqual(anchorId === headId ? [anchorId] : [anchorId, headId])
  })

  it('does not nest the table with cells selected when there is no block above to nest under', () => {
    const editor = createEditor([table])
    selectCells(editor, 'c0', 'c1')

    pressTab(editor)

    expect(editor.topLevelBlocks[0]!.type).toBe('table')
  })

  it.each([
    ['all cells', 'c0', 'c1'],
    ['a single cell that is not the first', 'c1', 'c1'],
  ])(
    'Shift-Tab with %s selected lifts the table out of the block above and keeps the cells selected',
    async (_label, anchorId, headId) => {
      const editor = createEditor(nestedTableDoc())
      selectCells(editor, anchorId, headId)

      await pressShiftTab(editor)

      const [list] = editor.topLevelBlocks as any[]
      expect(list.children.map((b: any) => b.id)).toEqual(['item', 'table', 'next'])
      expect(list.children[0].children).toEqual([])
      expect(selectedCellIds(editor)).toEqual(anchorId === headId ? [anchorId] : [anchorId, headId])
    },
  )

  it('Shift-Tab with a collapsed cursor in a later cell still moves to the previous cell', async () => {
    const editor = createEditor(nestedTableDoc())
    placeCursorInCell(editor, 'c1')

    await pressShiftTab(editor)

    const [list] = editor.topLevelBlocks as any[]
    expect(list.children[0].children.map((b: any) => b.id)).toEqual(['table'])
    expect(cursorText(editor)).toBe('A')
  })

  it('moves to the next cell when there is no block above to nest under', () => {
    const editor = createEditor([table])
    placeCursorInCell(editor, 'c0')

    pressTab(editor)

    expect(editor.topLevelBlocks[0]!.type).toBe('table')
    expect(cursorText(editor)).toBe('B')
  })
})
