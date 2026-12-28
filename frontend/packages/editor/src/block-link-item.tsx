import {copyUrlToClipboardWithFeedback} from '@shm/ui/copy-to-clipboard'
import type {MenuItemType} from '@shm/ui/options-dropdown'
import {Link2} from 'lucide-react'
import {useFragmentActions} from './fragment-actions-context'
import type {DisplayComponentProps} from './media-render'

/** A safe action for readers when there is no separate document menu. */
export function useBlockLinkItem({editor, block}: DisplayComponentProps, sourceUrl?: string): MenuItemType | null {
  const actions = useFragmentActions()
  // Nested viewers can inherit the outer document's callbacks, but their IDs belong to a different document.
  const copyBlock = editor.renderType === 'document' && actions?.onCopyBlockLink
  const media = block.type === 'image' || block.type === 'video'
  const url = block.props.url || sourceUrl
  if (copyBlock && (media || !url)) {
    return {
      key: 'copy-block-link',
      label: 'Copy block link',
      icon: <Link2 className="size-4" />,
      onClick: () => copyBlock(block.id),
    }
  }
  if (!url || /^(blob|data):/i.test(url)) return null
  return {
    key: 'copy-link',
    label: 'Copy link',
    icon: <Link2 className="size-4" />,
    onClick: () =>
      void copyUrlToClipboardWithFeedback(url, media ? 'Media' : block.type === 'button' ? 'Button' : 'Embed'),
  }
}
