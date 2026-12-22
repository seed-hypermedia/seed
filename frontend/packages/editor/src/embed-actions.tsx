import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useContainingDocumentId, useRouteLink} from '@shm/shared'
import {useResource} from '@shm/shared/models/entity'
import {useEditorGate} from '@shm/shared/models/use-editor-gate'
import {Button} from '@shm/ui/button'
import {MoreHorizontal} from '@shm/ui/icons'
import {cn} from '@shm/ui/utils'
import {type DocumentCardMenuProps, useDocumentCardMenuItems} from '@shm/ui/newspaper'
import {type MenuItemType, OptionsDropdown} from '@shm/ui/options-dropdown'
import {ExternalLink as ExternalLinkIcon, GitFork, Settings2, Trash2} from 'lucide-react'
import {type RefObject, useRef, useState} from 'react'
import {EmbedSettings} from './embed-settings'
import {useBlockLinkItem} from './block-link-item'
import type {DisplayComponentProps} from './media-render'

type MenuProps = DisplayComponentProps & {
  label?: string
  anchor: RefObject<HTMLDivElement>
  // Omit for read-only blocks to show only the permitted document actions.
  onEdit?: () => void
  onRemoveMention?: () => void
}

export function removeEmbed(editor: DisplayComponentProps['editor'], id: string) {
  const block = editor.getBlock(id)
  if (block?.type !== 'embed' && block?.type !== 'query' && block?.type !== 'button') return
  if (block.children.length) editor.replaceBlocks([id], block.children)
  else editor.removeBlocks([id])
}

/** The editor extends the document menu with commands for this embed. */
export function SubdocumentMenu({docId, doc, relocationOrigin, ...props}: DocumentCardMenuProps & MenuProps) {
  const baseItems = useDocumentCardMenuItems(docId, doc, relocationOrigin)
  const openLink = useRouteLink({key: 'document', id: docId} as any)
  const documentItems: MenuItemType[] = [
    {
      key: 'open',
      label: 'Open document',
      icon: <ExternalLinkIcon className="size-4" />,
      onClick: (e) => {
        e?.stopPropagation()
        openLink.onClick?.(e as any)
      },
    },
    ...baseItems
      .filter(({key}) => ['versions', 'copy-link', 'move', 'republish', 'export', 'directory'].includes(key))
      .map((item) => (item.key === 'republish' ? {...item, icon: <GitFork className="size-4" />} : item)),
  ]
  return <ActionDropdown {...props} documentItems={documentItems} />
}

export function ActionDropdown({
  editor,
  block,
  anchor,
  onEdit,
  onRemoveMention,
  label = 'Subdocument options',
  documentItems = [],
  sourceUrl,
}: MenuProps & {documentItems?: MenuItemType[]; sourceUrl?: string}) {
  const gate = useEditorGate()
  const copyLink = useBlockLinkItem({editor, block}, sourceUrl)
  // A comment composer edits its own draft, independently of its parent document.
  const begin = () => {
    if (!editor.commentEditor && !onRemoveMention) gate.beginEditIfNeeded()
  }
  // Wait for the dropdown's focus scope to unmount before focusing the space selector.
  const editing = useRef(false)
  const onCloseAutoFocus = (event: Event) => {
    if (!editing.current || !onEdit) return
    event.preventDefault()
    editing.current = false
    begin()
    onEdit()
  }
  // The shared document actions enforce permissions. Removing an embed must
  // never invoke the document's delete action.
  const allItems = [...documentItems]
  if (onEdit) {
    allItems.unshift({
      key: 'edit-embed',
      label: onRemoveMention ? 'Edit mention' : block.type === 'button' ? 'Edit button' : 'Edit embed',
      icon: <Settings2 className="size-4 -scale-x-100" />,
      onClick: () => {
        editing.current = true
      },
    })
    allItems.push({
      key: 'remove',
      label: 'Remove',
      icon: <Trash2 className="size-4" />,
      variant: 'destructive',
      onClick: () => {
        if (onRemoveMention) return onRemoveMention()
        begin()
        removeEmbed(editor, block.id)
      },
    })
  }

  // Web links and self-referencing queries don't have a separate document menu.
  if (!allItems.length) {
    if (!copyLink) return null
    allItems.push(copyLink)
  }

  const card = block.props.view === 'Card'
  return (
    <div
      ref={anchor}
      data-embed-actions=""
      className={cn('flex w-fit', !onRemoveMention && 'bn-block-menu')}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <OptionsDropdown
        align="end"
        modal={block.type === 'embed' && block.props.view !== 'Collection'}
        ariaLabel={label}
        menuItems={allItems}
        onCloseAutoFocus={onCloseAutoFocus}
        contentClassName={cn(
          'w-[min(254px,calc(100vw-24px))] rounded-xl p-1.5 shadow-lg [&_[role=menuitem]]:min-h-10 [&_[role=menuitem]]:gap-2.5 [&_[role=menuitem]]:rounded-lg [&_[role=menuitem]]:px-3 [&_[role=menuitem]_svg]:text-current',
          onRemoveMention && 'link-preview-toolbar z-[10000]',
        )}
        button={
          card || block.type === 'button' ? undefined : (
            <Button
              variant="ghost"
              size="icon"
              className={cn('size-7', block.type === 'embed' && block.props.view !== 'Collection' && 'bg-background')}
              aria-label={label}
            >
              <MoreHorizontal className="size-3.5" />
            </Button>
          )
        }
      />
    </div>
  )
}

/** Buttons and collections can also point to a web address or the containing document.
 * Those menus only act on the block itself. */
export function BlockActions({
  editor,
  block,
  label,
  target,
  canEdit,
}: DisplayComponentProps & {label: string; target: UnpackedHypermediaId | null; canEdit: boolean}) {
  const anchor = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const container = useContainingDocumentId()
  const externalSource = target?.id === container?.id ? null : target
  const resource = useResource(externalSource)
  const doc = resource.data?.type === 'document' ? resource.data.document : null
  const props = {
    editor,
    block,
    label,
    anchor,
    onEdit: canEdit ? () => setOpen(true) : undefined,
  }
  return (
    <>
      {externalSource && doc ? (
        <SubdocumentMenu {...props} docId={externalSource} doc={doc} />
      ) : (
        <ActionDropdown {...props} sourceUrl={target?.id} />
      )}
      {open && canEdit && (
        <EmbedSettings
          editing
          editor={editor}
          block={block}
          anchor={anchor}
          onClose={(selection) => {
            setOpen(false)
            if (selection) editor.updateBlock(block.id, selection)
          }}
        />
      )}
    </>
  )
}
