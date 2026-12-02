import {
  BlockHoverActionsPositioner,
  BlockNoteView,
  FormattingToolbarPositioner,
  FullBlockSelectionObserver,
  HyperlinkToolbarPositioner,
  ImageGalleryOverlay,
  LinkMenuPositioner,
  PredictionConeDebugOverlay,
  RangeSelectionPositioner,
  SideMenuPositioner,
  SlashMenuPositioner,
  SupernumbersController,
} from '@shm/editor/blocknote'
import type {SupernumbersData} from '@shm/editor/blocknote/core'
import '@shm/editor/blocknote/core/style.css'
import '@shm/editor/editor.css'
import {GifPickerPositioner} from '@shm/editor/gif-picker'
import {FragmentActionsContext, type FragmentActions} from '@shm/editor/fragment-actions-context'
import {HMFormattingToolbar} from '@shm/editor/hm-formatting-toolbar'
import {HypermediaLinkPreview} from '@shm/editor/hm-link-preview'
import {MentionMenuPositioner} from '@shm/editor/mention-menu-positioner'
import type {HyperMediaEditor} from '@shm/editor/types'
import {useSelectedAccountId} from '@/selected-account'
import {useUniversalAppContext} from '@shm/shared'
import {useMemo, useState} from 'react'
import {AddBlockAtEndButton} from './add-block-at-end-button'

export function HyperMediaEditorView({
  editor,
  comment,
  openUrl,
  blockCitations,
  hasPublishedVersion,
  onCopyBlockLink,
  onStartComment,
  onCopyFragmentLink,
  onComment,
  onSupernumberClick,
  onBlocksFullSelected,
  resolveImageUrl,
}: {
  editor: HyperMediaEditor
  comment?: boolean
  openUrl: (url: string, newWindow?: boolean) => void
  blockCitations?: SupernumbersData | null
  /** Whether this document has been published before. Controls visibility of Copy Link, Comment, Supernumber actions. */
  hasPublishedVersion?: boolean
  onCopyBlockLink?: (blockId: string) => void
  onStartComment?: (blockId: string) => void
  onCopyFragmentLink?: (blockId: string, rangeStart: number, rangeEnd: number) => void
  onComment?: (blockId: string, rangeStart: number, rangeEnd: number) => void
  onSupernumberClick?: (blockId: string) => void
  /** Called when the set of fully-selected blocks changes. */
  onBlocksFullSelected?: (blockIds: string[]) => void
  resolveImageUrl?: (url: string) => string
}) {
  const selectedAccountId = useSelectedAccountId()
  const {experiments} = useUniversalAppContext()

  // Debug toggle state — forces re-render when toggled so toolbar suppression updates
  const [editableOverride, setEditableOverride] = useState<boolean | null>(null)
  const editable = editableOverride ?? editor.isEditable

  // Memoize the fragment actions so the context value is stable.
  const fragmentActionsValue = useMemo<FragmentActions | null>(() => {
    if (!hasPublishedVersion || !onCopyFragmentLink || !onComment) return null
    return {onCopyFragmentLink, onComment}
  }, [hasPublishedVersion, onCopyFragmentLink, onComment])

  return (
    <FragmentActionsContext.Provider value={fragmentActionsValue}>
      <BlockNoteView editor={editor} className={comment ? 'hm-prose is-comment' : 'hm-prose draft-editor'}>
        {editable && (
          <>
            <FormattingToolbarPositioner editor={editor} formattingToolbar={HMFormattingToolbar} />
            <SlashMenuPositioner editor={editor} />
            <GifPickerPositioner editor={editor} />
            <LinkMenuPositioner editor={editor} />
          </>
        )}
        <HyperlinkToolbarPositioner
          // @ts-expect-error
          hyperlinkToolbar={HypermediaLinkPreview}
          editor={editor}
          // @ts-expect-error
          openUrl={openUrl}
        />
        <MentionMenuPositioner editor={editor} perspectiveAccountUid={selectedAccountId} />
        {editable && !comment ? <SideMenuPositioner editor={editor} placement="left" /> : null}
        {!editable && hasPublishedVersion && (
          <>
            <BlockHoverActionsPositioner
              editor={editor}
              onCopyBlockLink={onCopyBlockLink}
              onStartComment={onStartComment}
              getCommentCount={(blockId) => blockCitations?.[blockId]?.comments}
              getCitationCount={(blockId) => blockCitations?.[blockId]?.citations}
              onOpenCitations={onSupernumberClick}
            />
            <RangeSelectionPositioner editor={editor} onCopyFragmentLink={onCopyFragmentLink} onComment={onComment} />
          </>
        )}
        <FullBlockSelectionObserver editor={editor} onBlocksFullSelected={onBlocksFullSelected} />
        {experiments?.developerTools && experiments?.predictionConeDebug && (
          <PredictionConeDebugOverlay editor={editor} />
        )}
      </BlockNoteView>
      <ImageGalleryOverlay editor={editor} resolveImageUrl={resolveImageUrl} />
      {hasPublishedVersion && (
        <SupernumbersController editor={editor} data={blockCitations ?? null} onSupernumberClick={onSupernumberClick} />
      )}
      {editable && !comment ? <AddBlockAtEndButton editor={editor} /> : null}
      <EditorEditableToggle
        editor={editor}
        onToggle={(next) => {
          editor.isEditable = next
          setEditableOverride(next)
        }}
      />
    </FragmentActionsContext.Provider>
  )
}

/**
 * Debug toggle for editor editable state.
 * Only renders when developerTools + editorEditableDebug experiment flags are enabled.
 */
function EditorEditableToggle({editor, onToggle}: {editor: HyperMediaEditor; onToggle: (editable: boolean) => void}) {
  const experiments = useUniversalAppContext().experiments
  if (!experiments?.developerTools || !experiments?.editorEditableDebug) return null

  const editable = editor.isEditable
  return (
    <button
      onClick={() => onToggle(!editable)}
      className="fixed bottom-3 left-3 z-[9999] flex items-center gap-1.5 rounded-full border border-neutral-300 bg-neutral-900 px-3 py-1.5 font-mono text-xs text-neutral-100 shadow-lg transition-colors hover:bg-neutral-800 dark:border-neutral-600 dark:bg-neutral-800 dark:hover:bg-neutral-700"
      title="Toggle editor editable state (debug)"
    >
      <span className="inline-block size-2 rounded-full" style={{backgroundColor: editable ? '#22c55e' : '#ef4444'}} />
      {editable ? 'editable' : 'readOnly'}
    </button>
  )
}
