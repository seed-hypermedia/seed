import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {useResource} from '@shm/shared/models/entity'
import {copyUrlToClipboardWithFeedback} from '@shm/ui/copy-to-clipboard'
import {ExternalLink, Link2} from 'lucide-react'
import {useRef} from 'react'
import type {HyperlinkToolbarProps} from './blocknote'
import {ActionDropdown, SubdocumentMenu} from './embed-actions'
import {useOpenEmbedSettings} from './embed-settings'
import {mentionAccountUid, MentionToken} from './mentions-plugin'
import {replaceMention} from './replace-mention'

/** Only a direct selection of an atomic mention uses this menu. Text links own a separate toolbar. */
export function MentionActions({
  editor,
  id,
  resetHyperlink,
  openUrl,
}: Pick<HyperlinkToolbarProps, 'editor' | 'id' | 'resetHyperlink'> & {
  openUrl: (url: string) => void
}) {
  const anchor = useRef<HTMLDivElement>(null)
  const open = useOpenEmbedSettings()
  const {state, view} = editor._tiptapEditor
  const {from, to, $from} = state.selection
  const node = $from.nodeAfter
  const url = node?.attrs.link
  const target = unpackHmId(url)
  const accountUid = mentionAccountUid(target, node?.attrs.mentionKind)
  const resource = useResource(accountUid ? null : target)
  const block = editor.getBlock(id)
  if (!editor.isEditable || !block || node?.type.name !== 'inline-embed' || to !== from + node.nodeSize) return null

  function remove() {
    if (
      view.isDestroyed ||
      !editor.isEditable ||
      view.state.selection.from !== from ||
      view.state.doc.nodeAt(from) !== node
    )
      return
    const tr = replaceMention(view.state, from)
    view.dispatch(tr)
    resetHyperlink()
    editor.focus()
  }
  const actions = {
    editor,
    block,
    anchor,
    label: 'Mention options',
    onEdit: () =>
      open({
        editor,
        block,
        anchor,
        editing: true,
        selectedMention: {url, accountUid, allowBlocks, from},
        onDismiss: resetHyperlink,
      }),
    onRemoveMention: remove,
  }
  const allowBlocks =
    $from.depth > 0 &&
    $from.node(-1).type.name === 'blockNode' &&
    ['paragraph', 'heading'].includes($from.parent.type.name)
  return (
    <div
      className="link-preview-toolbar bg-popover text-popover-foreground flex max-w-[min(320px,calc(100vw-24px))] items-center gap-2 rounded-xl border p-2 font-sans text-sm shadow-lg"
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="hover:bg-muted focus-visible:ring-ring min-w-0 truncate rounded-md px-2 py-1 text-left focus-visible:ring-2"
        onClick={() => openUrl(url)}
      >
        <MentionToken value={url} mentionKind={node.attrs.mentionKind} />
      </button>
      {target && !accountUid ? (
        <SubdocumentMenu
          {...actions}
          docId={target}
          doc={resource.data?.type === 'document' ? resource.data.document : null}
        />
      ) : (
        <ActionDropdown
          {...actions}
          documentItems={[
            {
              key: 'open',
              label: 'Open profile',
              icon: <ExternalLink className="size-4" />,
              onClick: () => openUrl(url),
            },
            {
              key: 'copy-link',
              label: 'Copy link',
              icon: <Link2 className="size-4" />,
              onClick: () => void copyUrlToClipboardWithFeedback(url, 'Profile'),
            },
          ]}
        />
      )}
    </div>
  )
}
