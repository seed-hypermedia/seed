import {TextSelection} from '@tiptap/pm/state'
import type {EditorView} from '@tiptap/pm/view'

/** Read a native text selection before the browser delivers its selectionchange event. */
export function domTextSelection(view: EditorView, within: HTMLElement = view.dom) {
  const selection = view.dom.ownerDocument.getSelection()
  if (!selection?.anchorNode || !selection.focusNode) return null
  if (!within.contains(selection.anchorNode) || !within.contains(selection.focusNode)) return null
  const anchor = view.posAtDOM(selection.anchorNode, selection.anchorOffset)
  const head = view.posAtDOM(selection.focusNode, selection.focusOffset)
  const {doc} = view.state
  if (!doc.resolve(anchor).parent.inlineContent || !doc.resolve(head).parent.inlineContent) return null
  return TextSelection.create(doc, anchor, head)
}
