// @vitest-environment jsdom
import {afterEach, describe, expect, it} from 'vitest'
import {BlockNoteEditor} from './blocknote/core/BlockNoteEditor'
import {BlockRangeSelection} from './blocknote/core/extensions/FullBlockSelection/BlockRangeSelection'
import {getSelectedFullBlocks} from './turn-into-doc'

const paragraph = (id: string, children: unknown[] = []) => ({id, type: 'paragraph', content: id, children})

let editor: BlockNoteEditor<any>

afterEach(() => editor._tiptapEditor.destroy())

/** Selects in reading order from the start of one block's content to the end of another's, as shift-click does. */
function selectRange(fromId: string, toId: string) {
  const {state, view} = editor._tiptapEditor
  const edges = new Map<string, {start: number; end: number}>()
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'blockNode') {
      edges.set(node.attrs.id, {start: pos + 1, end: pos + 1 + node.firstChild!.nodeSize})
    }
  })
  view.dispatch(
    state.tr.setSelection(BlockRangeSelection.create(state.doc, edges.get(fromId)!.start, edges.get(toId)!.end)),
  )
}

/** Block ids with their nested blocks in brackets. */
const describeBlocks = (blocks: {id: string; children: any[]}[]): string =>
  blocks.map((block) => block.id + (block.children.length ? `[${describeBlocks(block.children)}]` : '')).join(' ')

describe('getSelectedFullBlocks', () => {
  it('takes a nested block in the range once, with its parent', () => {
    editor = new BlockNoteEditor({
      initialContent: [paragraph('a'), paragraph('b', [paragraph('b1'), paragraph('b2')]), paragraph('after')] as any,
    })
    selectRange('a', 'b1')

    expect(describeBlocks(getSelectedFullBlocks(editor)!)).toBe('a b[b1 b2]')
  })

  it('takes blocks nested deeper than one level once', () => {
    editor = new BlockNoteEditor({
      initialContent: [paragraph('a', [paragraph('a1', [paragraph('a1x')])]), paragraph('after')] as any,
    })
    selectRange('a', 'a1x')

    expect(describeBlocks(getSelectedFullBlocks(editor)!)).toBe('a[a1[a1x]]')
  })

  it('takes nested blocks on their own when their parent is out of the range', () => {
    editor = new BlockNoteEditor({
      initialContent: [paragraph('b', [paragraph('b1'), paragraph('b2')]), paragraph('after')] as any,
    })
    selectRange('b1', 'b2')

    expect(describeBlocks(getSelectedFullBlocks(editor)!)).toBe('b1 b2')
  })
})
