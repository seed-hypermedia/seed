import {getDocumentTitle, useOpenUrl} from '@shm/shared'
import {useResource} from '@shm/shared/models/entity'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {useEditorGate} from '@shm/shared/models/use-editor-gate'
import {Button} from '@shm/ui/button'
import {SizableText} from '@shm/ui/text'
import {cn} from '@shm/ui/utils'
import {readBlockSize} from './block-size'
import {canEditBlock} from './block-menu'
import {BlockActions} from './embed-actions'
import type {BlockNoteEditor} from './blocknote/core/BlockNoteEditor'
import type {Block} from './blocknote/core/extensions/Blocks/api/blockTypes'
import {BlockSelectionWrapper} from './block-selection-wrapper'
import {selectBlockNodeById} from './block-utils'
import type {HMBlockSchema} from './schema'

type ButtonAlignment = 'flex-start' | 'center' | 'flex-end'

function LiveButtonTitle({url}: {url: string}) {
  const id = unpackHmId(url)
  const resource = useResource(id)
  return resource.data?.type === 'document' ? getDocumentTitle(resource.data.document, url) : id?.path?.at(-1) || url
}

// Pick the higher-contrast foreground from black and white using relative luminance.
function buttonTextColor(hex: string) {
  const linear = (start: number) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5) > 0.179 ? '#000' : '#fff'
}

/**
 * React view for the button block. Exported separately from
 * `createReactBlockSpec` so it can be unit-tested without pulling in the
 * (circular) full block-schema graph.
 *
 * In read-only mode (or when the user has edit permission but isn't currently
 * editing) clicking the button navigates to `block.props.url` via `useOpenUrl`.
 * In edit mode the click is a no-op so the block can be selected/focused.
 */
export function ButtonBlockView({
  block,
  editor,
}: {
  block: Block<HMBlockSchema>
  editor: BlockNoteEditor<HMBlockSchema>
}) {
  const alignment = (block.props.alignment as ButtonAlignment) || 'flex-start'
  const openUrl = useOpenUrl()
  const {canEdit, isEditing} = useEditorGate()

  // Navigate when the document is being viewed (read-only). In edit mode the
  // click should select/focus the block instead, mirroring `embed-block.tsx`.
  const navigateOnClick = editor.commentEditor ? !editor.isEditable : !canEdit || !isEditing
  const canEditButton = canEditBlock(editor, canEdit)
  const url = block.props.url
  const showActions = canEditButton || !!url
  const size = readBlockSize(block.props.size)
  const color = block.props.color
  // In read/view mode navigate to the URL. In edit mode the <button> face
  // swallows the mousedown before ProseMirror (tiptap NodeView.stopEvent), so
  // the block would never node-select on click; select it explicitly here.
  const handleClick = navigateOnClick
    ? url
      ? () => openUrl(url)
      : undefined
    : () => selectBlockNodeById(editor, block.id)

  return (
    <BlockSelectionWrapper
      editor={editor}
      block={block}
      selectOnMouseDown
      className={cn(
        'flex w-full items-center gap-2 select-none',
        // Balance the size-8 menu and gap so the button stays centered in the full row.
        showActions && alignment === 'center' && 'pl-10',
      )}
    >
      <div
        className={cn(
          'flex min-w-0 flex-1',
          alignment === 'center' ? 'justify-center' : alignment === 'flex-end' ? 'justify-end' : 'justify-start',
        )}
      >
        <Button
          variant="brand"
          size={size === 'S' ? 'sm' : 'lg'}
          className={cn(
            'w-auto max-w-full justify-center border-none border-transparent text-center select-none',
            size === 'L' && 'h-12 px-8',
          )}
          style={color ? {backgroundColor: color} : undefined}
          onClick={handleClick}
        >
          <SizableText
            size={size === 'S' ? 'sm' : size === 'L' ? 'xl' : 'lg'}
            style={color ? {color: buttonTextColor(color)} : undefined}
            className="truncate text-center font-sans font-bold text-white"
          >
            {block.props.name || (url?.startsWith('hm://') ? <LiveButtonTitle url={url} /> : 'Button Text')}
          </SizableText>
        </Button>
      </div>
      {showActions && (
        <BlockActions
          canEdit={canEditButton}
          editor={editor}
          block={block}
          label="Button options"
          target={url ? unpackHmId(url) : null}
        />
      )}
    </BlockSelectionWrapper>
  )
}
