// @vitest-environment jsdom

import {NodeSelection, TextSelection} from 'prosemirror-state'
import {describe, expect, it} from 'vitest'
import {BlockNoteEditor} from '../BlockNoteEditor'
import type {PartialBlock} from '../extensions/Blocks/api/blockTypes'
import {getBlockInfoWithManualOffset} from '../extensions/Blocks/helpers/getBlockInfoFromPos'
import {isHeadingTextDrag, prepareHeadingTextDrag} from '../extensions/SideMenu/pragmatic-dnd-bridge'

type PartialAnyBlock = PartialBlock<any>

function createEditor(initialContent: PartialAnyBlock[]) {
  return new BlockNoteEditor({
    initialContent,
  })
}

function getBlockInfo(editor: BlockNoteEditor<any>, blockId: string) {
  let result: ReturnType<typeof getBlockInfoWithManualOffset> | null = null

  editor._tiptapEditor.state.doc.descendants((node, pos) => {
    if (result) return false

    if (node.type.name === 'blockNode' && node.attrs.id === blockId) {
      result = getBlockInfoWithManualOffset(node, pos)
      return false
    }

    return true
  })

  if (!result) {
    throw new Error(`Block "${blockId}" not found`)
  }

  return result
}

function setTextSelection(editor: BlockNoteEditor<any>, from: number, to = from) {
  const {state, view} = editor._tiptapEditor
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)))
}

function blockElement(editor: BlockNoteEditor<any>, blockId: string) {
  const element = editor._tiptapEditor.view.dom.querySelector(`[data-id="${blockId}"]`)

  if (!(element instanceof HTMLElement)) {
    throw new Error(`Block "${blockId}" element not found`)
  }

  return element
}

describe('heading section selection', () => {
  it('uses text drag semantics for a TextSelection inside heading text', () => {
    const editor = createEditor([
      {
        id: 'section',
        type: 'heading',
        content: 'Heading',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const heading = getBlockInfo(editor, 'section')

    setTextSelection(editor, heading.blockContent.beforePos + 1, heading.blockContent.afterPos - 1)

    expect(isHeadingTextDrag(editor, 'section')).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('creates a text-only payload without heading children', () => {
    const editor = createEditor([
      {
        id: 'section',
        type: 'heading',
        content: 'Heading',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const heading = getBlockInfo(editor, 'section')
    const transferred = new Map<string, string>()
    const dataTransfer = {
      clearData: () => transferred.clear(),
      setData: (type: string, value: string) => transferred.set(type, value),
      effectAllowed: 'none',
    } as DataTransfer

    setTextSelection(editor, heading.blockContent.beforePos + 1, heading.blockContent.afterPos - 1)

    expect(prepareHeadingTextDrag(editor, 'section', dataTransfer)).toBe(true)
    expect(transferred.get('text/plain')).toBe('Heading')
    expect(transferred.get('text/plain')).not.toContain('Child text')

    editor._tiptapEditor.destroy()
  })

  it('keeps block drag semantics for a heading NodeSelection', () => {
    const editor = createEditor([
      {
        id: 'section',
        type: 'heading',
        content: 'Heading',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const heading = getBlockInfo(editor, 'section')
    const {state, view} = editor._tiptapEditor

    view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, heading.blockContent.beforePos)))

    expect(isHeadingTextDrag(editor, 'section')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('keeps heading-to-child text selections out of full-block selection', () => {
    const editor = createEditor([
      {
        id: 'section',
        type: 'heading',
        content: 'Heading',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const heading = getBlockInfo(editor, 'section')
    const child = getBlockInfo(editor, 'child')

    setTextSelection(editor, heading.blockContent.beforePos + 2, child.blockContent.afterPos - 1)

    expect(blockElement(editor, 'section').classList.contains('bn-full-block-selected')).toBe(false)
    expect(blockElement(editor, 'child').classList.contains('bn-full-block-selected')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('marks fully covered heading blocks for side-menu dragging', () => {
    const editor = createEditor([{id: 'section', type: 'heading', content: 'Heading'}])
    const heading = getBlockInfo(editor, 'section')

    setTextSelection(editor, heading.blockContent.beforePos + 1, heading.blockContent.afterPos - 1)

    expect(blockElement(editor, 'section').classList.contains('bn-full-block-selected')).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('shows the side menu for fully covered heading blocks', () => {
    const editor = createEditor([{id: 'section', type: 'heading', content: 'Heading'}])
    const heading = getBlockInfo(editor, 'section')
    // The side menu derives directly from the FullBlockSelection plugin state.
    let latestBlockIds: string[] | undefined
    const unsubscribe = editor.fullBlockSelection!.onUpdate(({blockIds}) => {
      latestBlockIds = blockIds
    })

    setTextSelection(editor, heading.blockContent.beforePos + 1, heading.blockContent.afterPos - 1)

    expect(latestBlockIds).toEqual(['section'])

    unsubscribe()
    editor._tiptapEditor.destroy()
  })

  it('marks fully covered non-heading child blocks for side-menu dragging', () => {
    const editor = createEditor([
      {
        id: 'parent',
        type: 'paragraph',
        content: 'Parent',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const parent = getBlockInfo(editor, 'parent')
    const child = getBlockInfo(editor, 'child')

    setTextSelection(editor, parent.blockContent.beforePos + 3, child.blockContent.afterPos - 1)

    expect(blockElement(editor, 'parent').classList.contains('bn-full-block-selected')).toBe(false)
    expect(blockElement(editor, 'child').classList.contains('bn-full-block-selected')).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('shows the side menu for fully covered non-heading child blocks', () => {
    const editor = createEditor([
      {
        id: 'parent',
        type: 'paragraph',
        content: 'Parent',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const child = getBlockInfo(editor, 'child')
    // The side menu derives directly from the FullBlockSelection plugin state.
    let latestBlockIds: string[] | undefined
    const unsubscribe = editor.fullBlockSelection!.onUpdate(({blockIds}) => {
      latestBlockIds = blockIds
    })

    setTextSelection(editor, child.blockContent.beforePos + 1, child.blockContent.afterPos - 1)

    expect(latestBlockIds).toEqual(['child'])

    unsubscribe()
    editor._tiptapEditor.destroy()
  })

  it('hides the heading section background while text is selected', () => {
    const editor = createEditor([
      {
        id: 'section',
        type: 'heading',
        content: 'Heading',
        children: [{id: 'child', type: 'paragraph', content: 'Child text'}],
      },
    ])
    const child = getBlockInfo(editor, 'child')
    const sectionElement = blockElement(editor, 'section')

    setTextSelection(editor, child.blockContent.beforePos + 2)
    expect(sectionElement.classList.contains('selection-in-section')).toBe(true)

    setTextSelection(editor, child.blockContent.beforePos + 2, child.blockContent.beforePos + 6)
    expect(sectionElement.classList.contains('selection-in-section')).toBe(false)

    editor._tiptapEditor.destroy()
  })

  it('shows the heading section background only while the editor is editable', () => {
    const editor = createEditor([{id: 'section', type: 'heading', content: 'Heading'}])
    const isHighlighted = () => blockElement(editor, 'section').classList.contains('selection-in-section')
    setTextSelection(editor, getBlockInfo(editor, 'section').blockContent.beforePos + 1)
    expect(isHighlighted()).toBe(true)

    editor.isEditable = false
    expect(isHighlighted()).toBe(false)

    editor.isEditable = true
    expect(isHighlighted()).toBe(true)

    editor._tiptapEditor.destroy()
  })
})
