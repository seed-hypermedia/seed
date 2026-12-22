import type {DisplayComponentProps} from './media-render'

// Set to true to show block menus on hover, selection or keyboard focus only.
export const SHOW_BLOCK_MENUS_ON_HOVER = false

/** A nested viewer can inherit its parent document's gate. Comment composers edit their own drafts. */
export function canEditBlock(editor: DisplayComponentProps['editor'], canEditDocument: boolean) {
  if (editor.renderType === 'viewer' || editor.renderType === 'embed') return false
  return editor.commentEditor ? editor.isEditable : editor.renderType === 'document' && canEditDocument
}
