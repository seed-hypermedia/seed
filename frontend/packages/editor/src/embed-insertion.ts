import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmIdPathToEntityQueryPath} from '@shm/shared'
import {closeHistory, undo, undoDepth} from '@tiptap/pm/history'
import type {Node} from '@tiptap/pm/model'
import type {EditorView} from '@tiptap/pm/view'
import {type BlockNoteEditor, type BlockSpec, insertOrUpdateBlock, type PropSchema} from './blocknote/core'

const pendingInsertions = new WeakSet<Node>()

export function insertEmptyEmbed(editor: BlockNoteEditor<Record<string, BlockSpec<string, PropSchema>>>) {
  const {view} = editor._tiptapEditor
  // Isolate the insertion from typing and removal of the slash command.
  view.dispatch(closeHistory(view.state.tr))
  const depth = undoDepth(view.state)
  insertOrUpdateBlock(editor, {type: 'embed', props: {view: 'Card', defaultOpen: 'true'}})
  if (undoDepth(view.state) > depth) pendingInsertions.add(view.state.doc)
}

export function cancelEmptyEmbed(view: EditorView) {
  // Undo the split (or block conversion) and restore the original selection
  // only if the immutable document is still exactly the one we just inserted.
  return pendingInsertions.delete(view.state.doc) && undo(view.state, view.dispatch)
}

/** The same children query backs a new Query block and a document shown as a collection. */
export function childQueryIncludes(id?: UnpackedHypermediaId) {
  return JSON.stringify(
    id ? [{space: id.uid, path: hmIdPathToEntityQueryPath(id.path).slice(1), mode: 'Children'}] : [],
  )
}
