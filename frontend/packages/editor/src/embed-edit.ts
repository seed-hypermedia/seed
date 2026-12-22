import {closeHistory} from '@tiptap/pm/history'
import type {EditorView} from '@tiptap/pm/view'
import type {PartialBlock} from './blocknote/core'
import {blockToNode} from './blocknote/core/api/nodeConversions/nodeConversions'
import {getNodeById} from './blocknote/core/api/util/nodeUtil'
import {replaceMention} from './replace-mention'
import type {HMBlockSchema} from './schema'

/** One popover is one undo step. Apply each valid change to the live document
 * without letting the history timeout split a long edit into multiple steps. */
export function startEmbedEdit(view: EditorView, id: string, inserting: boolean, mentionFrom?: number) {
  const initial = view.state
  const {node, posBeforeNode: start} = getNodeById(id, initial.doc)
  const original = node.firstChild!
  const time = Date.now()
  let current = initial.doc
  let changed = false
  let contentPos = start + 1
  let split = false

  return {
    get current() {
      return view.state.doc === current
    },
    apply(value: PartialBlock<HMBlockSchema>) {
      if (view.isDestroyed || view.state.doc !== current || !view.editable) return
      const tr = view.state.tr.setMeta('preventAutolink', true).setTime(time)
      if (mentionFrom !== undefined && (!split || value.type === 'paragraph')) {
        // Always derive the split (or the return to inline) from the exact
        // original occurrence, including the text and marks on either side.
        const result = replaceMention(initial, mentionFrom, value).doc
        const end = start + node.nodeSize
        const replacement = result.slice(start, end + result.content.size - initial.doc.content.size)
        tr.replace(start, end + current.content.size - initial.doc.content.size, replacement)
        split = value.type !== 'paragraph'
        if (split) {
          replacement.content.forEach((part, offset) => {
            if (part.firstChild?.type.name === value.type) contentPos = start + offset + 1
          })
        }
      } else {
        // Preserve the outer block's identity and children. Legacy query edits
        // are patches relative to the original, even after switching views.
        const content = blockToNode<HMBlockSchema>(
          {
            ...value,
            id,
            props: {...(value.type === original.type.name ? original.attrs : {}), ...value.props},
          },
          initial.schema,
        ).firstChild!
        const previous = current.nodeAt(contentPos)!
        if (previous.eq(content)) return
        tr.replaceWith(contentPos, contentPos + previous.nodeSize, content)
      }
      if (tr.doc.eq(current)) return
      if (inserting) tr.setMeta('addToHistory', false)
      else if (!changed) closeHistory(tr)
      view.dispatch(tr)
      current = view.state.doc
      changed = true
    },
  }
}
