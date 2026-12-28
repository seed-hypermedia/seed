import {TextSelection} from 'prosemirror-state'
import {describe, expect, it} from 'vitest'
import {BlockNoteEditor} from '../BlockNoteEditor'
import type {PartialBlock} from '../extensions/Blocks/api/blockTypes'
import blockStyles from '../extensions/Blocks/nodes/Block.module.css'

type PartialAnyBlock = PartialBlock<any>

function createEditor(initialContent: PartialAnyBlock[], renderType: 'document' | 'comment' = 'document') {
  return new BlockNoteEditor({
    initialContent,
    renderType,
  })
}

function getBlockContentStartPos(editor: BlockNoteEditor<any>, blockId: string) {
  let target: number | null = null

  editor._tiptapEditor.state.doc.descendants((node, pos) => {
    if (target !== null) {
      return false
    }

    if (node.type.name === 'blockNode' && node.attrs.id === blockId) {
      target = pos + 1 /* enter blockNode */ + 1 /* enter blockContent */
      return false
    }

    return true
  })

  if (target === null) {
    throw new Error(`Block "${blockId}" not found`)
  }

  return target
}

function placeCursorInBlock(editor: BlockNoteEditor<any>, blockId: string, offset = 0) {
  const start = getBlockContentStartPos(editor, blockId)
  const tr = editor._tiptapEditor.state.tr.setSelection(
    TextSelection.create(editor._tiptapEditor.state.doc, start + offset),
  )
  editor._tiptapEditor.view.dispatch(tr)
}

function getBlockContentElement(editor: BlockNoteEditor<any>, blockId: string) {
  const element = editor._tiptapEditor.view.dom.querySelector(`[data-id="${blockId}"] > [data-content-type]`)

  if (!(element instanceof HTMLElement)) {
    throw new Error(`Block content for "${blockId}" not found`)
  }

  return element
}

function hasFirstBlockPlaceholder(editor: BlockNoteEditor<any>, blockId: string) {
  return getBlockContentElement(editor, blockId).classList.contains(blockStyles.isFirstEmptyBlock)
}

function insertText(editor: BlockNoteEditor<any>, text: string) {
  const {from, to} = editor._tiptapEditor.state.selection
  editor._tiptapEditor.view.dispatch(editor._tiptapEditor.state.tr.insertText(text, from, to))
}

function deleteTextFromBlock(editor: BlockNoteEditor<any>, blockId: string, length: number) {
  const start = getBlockContentStartPos(editor, blockId)
  const tr = editor._tiptapEditor.state.tr
    .setSelection(TextSelection.create(editor._tiptapEditor.state.doc, start, start + length))
    .deleteSelection()
  editor._tiptapEditor.view.dispatch(tr)
}

describe('first-block placeholder behavior', () => {
  it('shows the placeholder only on the first empty block when the second block is focused', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph'},
      {id: 'b2', type: 'paragraph'},
    ])
    placeCursorInBlock(editor, 'b2')

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(true)
    expect(hasFirstBlockPlaceholder(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('keeps the placeholder on the first block when later blocks have content', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph'},
      {id: 'b2', type: 'paragraph', content: 'second block'},
    ])
    placeCursorInBlock(editor, 'b2', 'second block'.length)

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(true)
    expect(hasFirstBlockPlaceholder(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('shows no placeholder when the first block has content and a later block is empty', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph', content: 'first block'},
      {id: 'b2', type: 'paragraph'},
    ])
    placeCursorInBlock(editor, 'b2')

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(false)
    expect(hasFirstBlockPlaceholder(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('reapplies the placeholder when the first block is cleared back to empty', () => {
    const editor = createEditor([{id: 'b1', type: 'paragraph'}])
    placeCursorInBlock(editor, 'b1')
    insertText(editor, 'hello')

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(false)

    deleteTextFromBlock(editor, 'b1', 'hello'.length)

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('keeps the same first-block-only behavior in comment editors', () => {
    const editor = createEditor(
      [
        {id: 'b1', type: 'paragraph'},
        {id: 'b2', type: 'paragraph'},
      ],
      'comment',
    )
    placeCursorInBlock(editor, 'b2')

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(true)
    expect(hasFirstBlockPlaceholder(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })
})

describe('empty grid cell placeholder', () => {
  function hasGridCellPlaceholder(editor: BlockNoteEditor<any>, blockId: string) {
    return getBlockContentElement(editor, blockId).classList.contains(blockStyles.isEmptyGridCell)
  }

  it('marks empty grid cells, but not filled cells or empty blocks outside the grid', () => {
    const editor = createEditor([
      {
        id: 'grid',
        type: 'paragraph',
        content: 'Grid',
        props: {childrenType: 'Grid', columnCount: '3'},
        children: [
          {id: 'filled', type: 'paragraph', content: 'Text'},
          {id: 'empty', type: 'paragraph'},
        ],
      },
      {id: 'outside', type: 'paragraph'},
    ])

    expect(hasGridCellPlaceholder(editor, 'empty')).toBe(true)
    expect(hasGridCellPlaceholder(editor, 'filled')).toBe(false)
    expect(hasGridCellPlaceholder(editor, 'outside')).toBe(false)

    placeCursorInBlock(editor, 'empty')
    insertText(editor, 'x')
    expect(hasGridCellPlaceholder(editor, 'empty')).toBe(false)

    editor._tiptapEditor.destroy()
  })
})

describe('current empty block tip', () => {
  function hasCurrentBlockTip(editor: BlockNoteEditor<any>, blockId: string) {
    return getBlockContentElement(editor, blockId).classList.contains(blockStyles.isCurrentEmptyBlock)
  }

  it('marks the focused empty paragraph, not the first empty block', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph'},
      {id: 'b2', type: 'paragraph'},
    ])
    placeCursorInBlock(editor, 'b2')

    expect(hasCurrentBlockTip(editor, 'b2')).toBe(true)
    expect(hasCurrentBlockTip(editor, 'b1')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('removes the tip from the previously focused block when the cursor moves to a block with content', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph', content: 'first'},
      {id: 'b2', type: 'paragraph'},
    ])
    placeCursorInBlock(editor, 'b2')
    expect(hasCurrentBlockTip(editor, 'b2')).toBe(true)

    placeCursorInBlock(editor, 'b1', 'first'.length)
    expect(hasCurrentBlockTip(editor, 'b2')).toBe(false)
    expect(hasCurrentBlockTip(editor, 'b1')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('removes the tip when the focused empty block gets content', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph', content: 'first'},
      {id: 'b2', type: 'paragraph'},
    ])
    placeCursorInBlock(editor, 'b2')
    expect(hasCurrentBlockTip(editor, 'b2')).toBe(true)

    insertText(editor, 'x')
    expect(hasCurrentBlockTip(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('does not mark the first empty block when it is the focused one', () => {
    const editor = createEditor([{id: 'b1', type: 'paragraph'}])
    placeCursorInBlock(editor, 'b1')

    expect(hasFirstBlockPlaceholder(editor, 'b1')).toBe(true)
    expect(hasCurrentBlockTip(editor, 'b1')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('does not mark an empty heading block', () => {
    const editor = createEditor([
      {id: 'b1', type: 'paragraph', content: 'first'},
      {id: 'b2', type: 'heading'},
    ])
    placeCursorInBlock(editor, 'b2')

    expect(hasCurrentBlockTip(editor, 'b2')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('does not mark an empty grid cell (it gets the grid-cell placeholder instead)', () => {
    const editor = createEditor([
      {
        id: 'grid',
        type: 'paragraph',
        content: 'Grid',
        props: {childrenType: 'Grid', columnCount: '3'},
        children: [
          {id: 'filled', type: 'paragraph', content: 'Text'},
          {id: 'empty', type: 'paragraph'},
        ],
      },
    ])
    placeCursorInBlock(editor, 'empty')

    expect(getBlockContentElement(editor, 'empty').classList.contains(blockStyles.isEmptyGridCell)).toBe(true)
    expect(hasCurrentBlockTip(editor, 'empty')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('marks a nested child empty paragraph', () => {
    const editor = createEditor([
      {
        id: 'parent',
        type: 'paragraph',
        content: 'parent',
        children: [{id: 'child', type: 'paragraph'}],
      },
    ])
    placeCursorInBlock(editor, 'child')

    expect(hasCurrentBlockTip(editor, 'child')).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('marks the focused empty paragraph in comment editors too (the CSS var gates the visible text)', () => {
    const editor = createEditor(
      [
        {id: 'b1', type: 'paragraph', content: 'first'},
        {id: 'b2', type: 'paragraph'},
      ],
      'comment',
    )
    placeCursorInBlock(editor, 'b2')

    expect(hasCurrentBlockTip(editor, 'b2')).toBe(true)

    editor._tiptapEditor.destroy()
  })
})
