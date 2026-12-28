import {getMarkRange, isTextSelection} from '@tiptap/core'
import type {Mark, Node} from '@tiptap/pm/model'
import {EditorState, TextSelection, type Transaction} from '@tiptap/pm/state'
import {getBlockInfoFromPos} from '../Blocks/helpers/getBlockInfoFromPos'

export type InlineLink = {
  from: number
  to: number
  text: string
  url: string
  mode: 'actions' | 'edit'
  editTime?: number
}

/** A partial selection within one link edits the whole mark, including differently styled spans. */
export function linkAtSelection({selection, schema, doc}: Pick<EditorState, 'selection' | 'schema' | 'doc'>) {
  const {$from, from, to} = selection
  if (!isTextSelection(selection)) return null
  const mark = schema.marks.link?.isInSet($from.nodeAfter?.marks ?? [])
  if (!mark?.attrs.href) return null
  // At a boundary Tiptap's getMarkRange looks left. Probe one character into the link.
  const range = getMarkRange(doc.resolve(from + 1), mark.type, mark.attrs)
  if (!range || to > range.to) return null
  return {...range, url: mark.attrs.href as string}
}

export function inlineLinkForSelection(
  state: EditorState,
  edit = false,
  selection = state.selection,
): InlineLink | null {
  const {doc, schema} = state
  const link = linkAtSelection({doc, schema, selection})
  if (!link && (selection.empty || !isTextSelection(selection))) return null
  const {from, to} = link ?? selection
  const text = doc.textBetween(from, to, '\n')
  if (!text) return null
  return {from, to, text, url: link?.url ?? '', mode: edit || !link ? 'edit' : 'actions'}
}

// Replace the exact range so even URL-only edits produce adjacent step maps
// for Undo. Preserve all formatting runs when the label stays the same.
export function replaceLinkRange(tr: Transaction, {from, to}: {from: number; to: number}, mark: Mark, text: string) {
  const {doc} = tr
  const marks = doc.nodeAt(from)?.marks ?? []
  if (text !== doc.textBetween(from, to, '\n')) {
    tr.replaceWith(from, to, doc.type.schema.text(text, mark.addToSet(marks)))
  } else if (!mark.isInSet(marks)) {
    const runs: Node[] = []
    doc.slice(from, to).content.forEach((node) => runs.push(node.mark(mark.addToSet(node.marks))))
    tr.replaceWith(from, to, runs)
  }
}

export function saveInlineLink(state: EditorState, link: InlineLink, url: string, text: string) {
  const {from, to} = link
  const tr = state.tr.setMeta('preventAutolink', true)
  // Updating only the destination must preserve formatting, line breaks and block boundaries.
  const end = text === link.text ? to : from + text.length
  const attrs = link.url ? state.schema.marks.link?.isInSet(state.doc.nodeAt(from)?.marks ?? [])?.attrs : undefined
  const mark = state.schema.mark('link', {...attrs, href: url})
  if (link.url) {
    replaceLinkRange(tr, link, mark, text)
  } else {
    if (text !== link.text) tr.insertText(text, from, to)
    tr.addMark(from, end, mark)
  }
  return tr.setSelection(TextSelection.create(tr.doc, end))
}

export function unlink(state: EditorState, {from, to}: InlineLink) {
  return state.tr.removeMark(from, to, state.schema.marks.link).setMeta('preventAutolink', true)
}

export function convertInlineLink(state: EditorState, link: InlineLink, node: Node) {
  const {from, to} = link
  if (node.isInline) return state.tr.replaceWith(from, to, node).setMeta('preventAutolink', true)

  const {block, blockContent, blockContentType} = getBlockInfoFromPos(state, from)
  // A link covering the entire caption must not replace the media it describes.
  const standalone =
    blockContentType === 'paragraph' && from === blockContent.beforePos + 1 && to === blockContent.afterPos - 1
  if (standalone) {
    // Replace only the content so the block keeps its id and any nested children.
    return state.tr.replaceWith(blockContent.beforePos, blockContent.afterPos, node)
  }
  const sibling = state.schema.node('blockNode', null, node)
  return unlink(state, link).insert(block.afterPos, sibling)
}
