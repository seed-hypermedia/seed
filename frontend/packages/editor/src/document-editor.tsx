import '@/blocknote/core/style.css'
import '@/editor.css'

import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {hypermediaUrlToHref, RenderResourceProvider, useOpenUrl, useUniversalAppContext} from '@shm/shared'
import type {DocumentContentProps} from '@shm/shared/document-content-props'
import {useIsHomeDraftOverride} from '@shm/shared/home-draft-context'
import type {EditCursorPosition} from '@shm/shared/models/document-machine'
import {useEditorHandlersRef} from '@shm/shared/models/editor-handlers-context'
import {
  selectCanEdit,
  selectIsEditing,
  useDocumentMachineRef,
  useDocumentSelector,
} from '@shm/shared/models/use-document-machine'
import {collectChildDraftIds} from '@shm/shared/utils/child-draft-refs'
import {getRemovedChildReferenceTargets, hmLinkTargetsDocument} from '@shm/shared/utils/document-card-cleanup'
import {useImageUrl} from '@shm/ui/get-file-url'
import {Extension} from '@tiptap/core'
import {Plugin, PluginKey, NodeSelection as PMNodeSelection, TextSelection} from 'prosemirror-state'
import {useCallback, useEffect, useMemo, useRef, useState, type CSSProperties} from 'react'
import {
  BlockHoverActionsPositioner,
  BlockNoteEditor,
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
  useBlockNote,
  type FormattingToolbarProps,
} from './blocknote'
import {
  citationFragmentHighlightPluginKey,
  createCitationFragmentHighlightPlugin,
} from './blocknote/core/extensions/CitationFragmentHighlight/CitationFragmentHighlightPlugin'
import {insertOrUpdateBlock} from './blocknote/core/extensions/SlashMenu/defaultSlashMenuItems'
import {useDraftActions} from './draft-actions-context'
import {FragmentActionsContext, type FragmentActions} from './fragment-actions-context'
import {HMFormattingToolbar} from './hm-formatting-toolbar'
import {HypermediaLinkPreview} from './hm-link-preview'
import {createHypermediaDocLinkPlugin} from './hypermedia-link-plugin'
import {InlineAddBlockButton} from './inline-add-block-button'
import {MentionMenuPositioner} from './mention-menu-positioner'
import {PublishRequiredDialog} from './publish-required-dialog'
import {replaceEditorContent} from './replace-editor-content'
import {hmBlockSchema, HMBlockSchema} from './schema'
import {getSlashMenuItems} from './slash-menu-items'
import {useBlockBorderDebug} from './use-block-border-debug'
import {useBlockHighlight} from './use-block-highlight'
import {isMobileDevice} from './use-mobile'
import {useReadOnlyClickToEdit} from './use-readonly-click-to-edit'
import {selectAllEditorContent} from './utils'

export type {DocumentContentProps}

/** Return whether editor blocks changed compared to the previous serialized snapshot. */
export function getEditorBlocksChange(previousKey: string | null, blocks: unknown[]) {
  const nextKey = JSON.stringify(blocks)
  return {changed: previousKey !== null && previousKey !== nextKey, nextKey}
}

/** Block types (data-content-type values) that trigger edit mode on click. */
const TEXT_BLOCK_TYPES = new Set(['paragraph', 'heading', 'code-block'])

/** Returns a stable key for a document text selection, including collapsed selections. */
export function getDocumentSelectionObserverKey(selection: {from: number; to: number}): string {
  return `${selection.from}:${selection.to}`
}

/**
 * Returns whether a block action must be blocked until publish. Draft-only
 * blocks are not stable references, but blocks already present in the
 * published document remain referenceable even while editing a draft.
 */
export function shouldRequirePublishForBlockAction({
  blockId,
  isUnpublishedDraft,
  isBlockInPublishedVersion,
}: {
  blockId: string
  isUnpublishedDraft?: boolean
  isBlockInPublishedVersion?: (blockId: string) => boolean
}): boolean {
  if (isBlockInPublishedVersion) return !isBlockInPublishedVersion(blockId)
  return !!isUnpublishedDraft
}

function setEditorRootChildrenType(
  editor: BlockNoteEditor<HMBlockSchema>,
  childrenType: DocumentContentProps['rootChildrenType'],
) {
  const view = editor._tiptapEditor?.view
  const rootGroup = view?.state.doc.firstChild
  if (!view || rootGroup?.type.name !== 'blockChildren') return

  const listType = childrenType || 'Group'
  if (rootGroup.attrs.listType === listType) return

  view.dispatch(
    view.state.tr.setNodeMarkup(0, null, {
      ...rootGroup.attrs,
      listType,
    }),
  )
}

function removeDeletedDocumentEmbedsFromEditorBlocks(
  blocks: any[],
  input: {deletedDocumentId: string; removedBlockIds?: string[]},
) {
  const removed = new Set(input.removedBlockIds ?? [])
  const actualRemovedBlockIds: string[] = []

  const expandBlock = (block: any): any[] => {
    const children = Array.isArray(block?.children) ? block.children : []
    const url = block?.props?.url
    const matchesUrl =
      block?.type === 'embed' && typeof url === 'string' && hmLinkTargetsDocument(url, input.deletedDocumentId)
    const matchesRemovedId = !!block?.id && removed.has(block.id)
    if (matchesUrl || matchesRemovedId) {
      if (block?.id) actualRemovedBlockIds.push(block.id)
      return children.flatMap(expandBlock)
    }
    return [{...block, children: children.flatMap(expandBlock)}]
  }

  return {
    content: blocks.flatMap(expandBlock),
    removedBlockIds: actualRemovedBlockIds,
  }
}

// Home is where members land, so its empty editor names the kinds of content it can hold.
const HOME_EDITOR_PLACEHOLDER = 'Write, or press + / type / to add images, videos, a document or an embed'
// Tip shown next to the inline + insert button on a focused empty block (see Block.module.css).
const INSERT_TIP = 'Write, press + or type / to insert, @ to mention, or paste a link'
const homeEditorStyle = {
  '--hm-editor-placeholder': JSON.stringify(HOME_EDITOR_PLACEHOLDER),
  '--hm-editor-insert-tip': JSON.stringify(HOME_EDITOR_PLACEHOLDER),
} as CSSProperties
const documentEditorStyle = {
  '--hm-editor-placeholder': JSON.stringify(INSERT_TIP),
  '--hm-editor-insert-tip': JSON.stringify(INSERT_TIP),
} as CSSProperties

export function DocumentEditor({
  blocks,
  resourceId,
  focusBlockId,
  focusBlockRange,
  rootChildrenType,
  citationFragmentHighlights,
  onCitationFragmentClick,
  blockCitations,
  onBlockCitationClick,
  onBlockCommentClick,
  onBlockSelect,
  onTextSelection,
  onEditorReady,
  onBlocksFullSelected,
  draftCursorPosition,
  perspectiveAccountUid,
  linkExtensionOptions,
  importWebFile,
  handleFileAttachment,
  isUnpublishedDraft,
  isBlockInPublishedVersion,
}: DocumentContentProps) {
  const [publishRequiredDialog, setPublishRequiredDialog] = useState<
    {open: false} | {open: true; intent: 'copy-link' | 'comment'}
  >({open: false})
  const openUrl = useOpenUrl()
  const {hmUrlHref, openRouteNewWindow, origin, originHomeId, experiments} = useUniversalAppContext()
  const getImageUrl = useImageUrl()
  const onCreateInlineDraft = useDraftActions()?.onCreateInlineDraft
  const actorRef = useDocumentMachineRef()
  const actingAccountUid = useDocumentSelector(
    (snapshot) => snapshot.context.signingAccountId ?? snapshot.context.publishAccountUid,
  )
  const canEdit = useDocumentSelector(selectCanEdit)
  const isEditing = useDocumentSelector(selectIsEditing)
  const renderHref = useCallback(
    (url: string) =>
      hypermediaUrlToHref(url, {
        hmUrlHref,
        origin,
        originHomeId,
      }) || url,
    [hmUrlHref, origin, originHomeId],
  )

  const canEditRef = useRef(canEdit)
  canEditRef.current = canEdit
  const citationFragmentClickRef = useRef(onCitationFragmentClick)
  citationFragmentClickRef.current = onCitationFragmentClick

  const onEditStart = useCallback(
    (cursorPosition?: EditCursorPosition | null) => {
      // console.log('[DocEditor] sending edit.start', {state: actorRef.getSnapshot().value})
      actorRef.send({type: 'edit.start', cursorPosition})
    },
    [actorRef],
  )

  const onTextSelectionRef = useRef(onTextSelection)
  onTextSelectionRef.current = onTextSelection

  // Suppress change events during programmatic content replacement
  // (e.g. when loading draft content on edit-mode entry).
  const suppressChangeRef = useRef(false)
  const lastEditorContentKeyRef = useRef<string | null>(null)

  // Ref to the BlockNote editor for use inside option callbacks that are
  // created before the editor instance exists (e.g. the paste handler's
  // block-fragment landing callback).
  const docEditorRef = useRef<BlockNoteEditor<HMBlockSchema> | null>(null)

  const sessionActive = useDocumentSelector((snapshot) => snapshot.matches('editing') || snapshot.matches('publishing'))
  const initialContent = useDocumentEditorInitialContent(blocks, sessionActive)

  const editor = useBlockNote<HMBlockSchema>(
    {
      editable: false,
      // This editor toggles editability at runtime while `canEdit` may
      // arrive asynchronously (capability.changed) after creation.
      // BlockNoteEditor only registers enableInputRules/enablePasteRules
      // when `editable || willBeEditable`, and later toggling `isEditable`
      // does not re-register them — so markdown shortcuts would silently
      // no-op until the editor is recreated. Pass `willBeEditable: true`
      // so rules are always registered (they stay inert while read-only).
      willBeEditable: true,
      renderType: 'document',
      blockSchema: hmBlockSchema,
      importWebFile: importWebFile as any,
      handleFileAttachment: handleFileAttachment as any,
      getSlashMenuItems: () => getSlashMenuItems({docId: resourceId, onCreateInlineDraft}),
      onEditorContentChange(editor) {
        if (suppressChangeRef.current) return
        const {changed, nextKey} = getEditorBlocksChange(lastEditorContentKeyRef.current, editor.topLevelBlocks)
        const previousKey = lastEditorContentKeyRef.current
        lastEditorContentKeyRef.current = nextKey
        if (!changed) return
        if (previousKey) {
          const removed = getRemovedChildReferenceTargets(
            actorRef.getSnapshot().context.documentId,
            editorBlocksToHMBlockNodes(JSON.parse(previousKey)),
            editorBlocksToHMBlockNodes(editor.topLevelBlocks as any),
          )
          if (removed.length) actorRef.send({type: 'childReferences.removed', documentIds: removed})
        }
        actorRef.send({type: 'childDraftRefs.changed', draftIds: collectChildDraftIds(editor.topLevelBlocks)})
        actorRef.send({type: 'change'})
      },
      initialContent,
      rootChildrenType: rootChildrenType || 'Group',
      // Caller-provided options (universalClient, domainResolver, gwUrl,
      // checkWebUrl, queryClient, etc.) are required by pasteHandler to
      // (a) convert pasted web URLs to hm:// and (b) apply a link mark to
      // the current selection on paste.
      linkExtensionOptions: {
        ...linkExtensionOptions,
        openUrl: linkExtensionOptions?.openUrl ?? openUrl,
        renderHref: linkExtensionOptions?.renderHref ?? renderHref,
        handleModifiedClicks: linkExtensionOptions?.handleModifiedClicks ?? !!openRouteNewWindow,
        onPasteHypermediaBlockFragment:
          linkExtensionOptions?.onPasteHypermediaBlockFragment ??
          ((resolvedHmUrl: string) => {
            const ed = docEditorRef.current
            if (!ed) return false
            insertOrUpdateBlock(
              ed,
              {
                type: 'embed',
                props: {url: resolvedHmUrl, view: 'Content'},
              } as any,
              true,
            )
            return true
          }),
      },
      _tiptapOptions: {
        extensions: [
          Extension.create({
            name: 'hypermedia-link',
            addProseMirrorPlugins() {
              return [createHypermediaDocLinkPlugin({domainResolver: linkExtensionOptions?.domainResolver}).plugin]
            },
          }),
          Extension.create({
            name: 'citation-fragment-highlight',
            addProseMirrorPlugins() {
              return [createCitationFragmentHighlightPlugin(citationFragmentClickRef)]
            },
          }),
          Extension.create({
            name: 'document-select-all',
            priority: 1000,
            addProseMirrorPlugins() {
              return [
                new Plugin({
                  props: {
                    handleDOMEvents: {
                      keydown: (view, event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === 'a') {
                          event.preventDefault()
                          event.stopPropagation()
                          return selectAllEditorContent({view})
                        }
                        return false
                      },
                    },
                  },
                }),
              ]
            },
          }),
          Extension.create({
            name: 'document-text-selection-observer',
            priority: 0,
            addProseMirrorPlugins() {
              const pluginKey = new PluginKey('documentTextSelectionObserver')
              let lastSelectionKey: string | null = null

              return [
                new Plugin({
                  key: pluginKey,
                  view: () => ({
                    update(view, prevState) {
                      const selection = view.state.selection
                      if (selection.eq(prevState.selection)) return

                      if (!(selection instanceof TextSelection)) {
                        lastSelectionKey = null
                        return
                      }

                      const selectionKey = getDocumentSelectionObserverKey(selection)
                      if (selectionKey === lastSelectionKey) return
                      lastSelectionKey = selectionKey
                      onTextSelectionRef.current?.()
                    },
                  }),
                }),
              ]
            },
          }),
          Extension.create({
            name: 'document-escape-editing',
            priority: 0,
            addKeyboardShortcuts() {
              return {
                Escape: () => {
                  actorRef.send({type: 'edit.cancel'})
                  return true
                },
              }
            },
          }),
          Extension.create({
            name: 'document-open-link-toolbar',
            priority: 1000,
            addKeyboardShortcuts() {
              return {
                'Mod-k': ({editor}) => {
                  // The shared hyperlink plugin handles desktop documents and comments.
                  if (!isMobileDevice() || !editor.isEditable) return false
                  const view = editor.view
                  const linkType = view.state.schema.marks.link
                  if (!linkType) return false
                  // Nudge the selection so HyperlinkToolbarPlugin re-runs
                  // updateFromSelection and shows the toolbar. If there's no
                  // link mark yet, toggle one on the current selection with
                  // an empty href so the form opens for editing.
                  const {from, to, empty} = view.state.selection
                  const hasLinkMark = view.state.doc.rangeHasMark(from, to, linkType)
                  if (!hasLinkMark && !empty) {
                    editor.commands.toggleLink({href: ''})
                  }
                  // Re-dispatch the current selection to trigger the
                  // hyperlink toolbar plugin's update cycle.
                  view.dispatch(view.state.tr.setSelection(view.state.selection))
                  return true
                },
              }
            },
          }),
          // Tracks which BlockNote block ids the local user has touched since
          // entering editing. The ids feed `rebase.blockTouched` so that the
          // rebase classifier can tell apart locally-edited blocks from
          // incoming remote edits.
          Extension.create({
            name: 'document-rebase-track-touches',
            priority: 0,
            addProseMirrorPlugins() {
              const pluginKey = new PluginKey('documentRebaseTrackTouches')
              let scheduled = false
              let pending = new Set<string>()
              const flush = () => {
                scheduled = false
                if (!pending.size) return
                const ids = Array.from(pending)
                pending = new Set()
                // console.log('[Rebase track] emit blockTouched', ids)
                actorRef.send({type: 'rebase.blockTouched', blockIds: ids})
              }
              return [
                new Plugin({
                  key: pluginKey,
                  appendTransaction: (transactions, _oldState, newState) => {
                    let docChanged = false
                    for (const tr of transactions) if (tr.docChanged) docChanged = true
                    if (!docChanged) return null
                    if (suppressChangeRef.current) {
                      // console.log('[Rebase track] skip: suppressChangeRef set')
                      return null
                    }
                    // console.log('[Rebase track] appendTransaction docChanged, walking blocks')
                    // Walk the new doc, collecting BlockNote block ids whose
                    // positions map back to any changed range.
                    newState.doc.descendants((node, pos) => {
                      if (node.type.name !== 'blockNode') return true
                      const rawId = node.attrs?.id
                      if (typeof rawId !== 'string') return true
                      const from = pos
                      const to = pos + node.nodeSize
                      for (const tr of transactions) {
                        if (!tr.docChanged) continue
                        for (const step of tr.steps) {
                          const stepMap = step.getMap()
                          let intersects = false
                          stepMap.forEach((oldStart, oldEnd, newStart, newEnd) => {
                            if (newStart <= to && newEnd >= from) intersects = true
                          })
                          if (intersects) {
                            pending.add(rawId)
                            break
                          }
                        }
                      }
                      return true
                    })
                    if (pending.size && !scheduled) {
                      scheduled = true
                      // rAF-batch so we send at most once per frame.
                      if (typeof requestAnimationFrame !== 'undefined') {
                        requestAnimationFrame(flush)
                      } else {
                        setTimeout(flush, 0)
                      }
                    }
                    return null
                  },
                }),
              ]
            },
          }),
        ],
      },
    },
    [initialContent],
  )

  // Keep the editor ref current so the paste-handler block-fragment landing
  // callback can resolve to the same editor instance.
  docEditorRef.current = editor

  // Latest values for handlers — read lazily so the machine always sees fresh
  // content without re-registering handlers.
  const initialContentRef = useRef(initialContent)
  initialContentRef.current = initialContent
  const draftCursorPositionRef = useRef(draftCursorPosition)
  draftCursorPositionRef.current = draftCursorPosition
  const onEditorReadyRef = useRef(onEditorReady)
  onEditorReadyRef.current = onEditorReady
  const handlersRef = useEditorHandlersRef()

  useEffect(() => {
    suppressChangeRef.current = true
    try {
      setEditorRootChildrenType(editor, rootChildrenType)
    } finally {
      suppressChangeRef.current = false
    }
  }, [editor, rootChildrenType])

  // Single effect that wires up the editor-to-machine bridge on mount:
  // - Registers the `_onRootChildrenTypeChange` callback forwarded to the machine
  // - Exposes `suppressChangeRef` on the editor for useAutoRebase
  // - Notifies parent via `onEditorReady`
  // - Registers imperative handlers the machine calls when entering/exiting `editing`
  useEffect(() => {
    ;(editor as any)._suppressChangeRef = suppressChangeRef

    onEditorReadyRef.current?.(editor)

    handlersRef.current = {
      setEditable: (editable) => {
        if (editor.isEditable !== editable) {
          editor.isEditable = editable
        }
      },
      applyInitialContent: () => {
        suppressChangeRef.current = true
        try {
          editor.replaceBlocks(editor.topLevelBlocks, initialContentRef.current)
        } finally {
          suppressChangeRef.current = false
        }
        lastEditorContentKeyRef.current = JSON.stringify(editor.topLevelBlocks)
        // When the document starts with a non-text block, ProseMirror's
        // mandatory initial selection is a NodeSelection on it — which would
        // show the block as user-selected the moment editing starts. Demote
        // it to a cursor in the first text block (selection chrome derives
        // from NodeSelections; a caret shows none). If the draft has NO text
        // block at all (e.g. a single card), append an empty trailing
        // paragraph to host the cursor — it also gives the user somewhere to
        // type.
        const view = editor._tiptapEditor?.view
        if (view && view.state.selection instanceof PMNodeSelection && !view.hasFocus()) {
          const textSelection = TextSelection.findFrom(view.state.doc.resolve(0), 1, true)
          if (textSelection) {
            view.dispatch(view.state.tr.setSelection(textSelection))
          } else {
            const lastBlock = editor.topLevelBlocks.at(-1)
            if (lastBlock) {
              suppressChangeRef.current = true
              try {
                editor.insertBlocks([{type: 'paragraph', content: ''}], lastBlock.id, 'after')
              } finally {
                suppressChangeRef.current = false
              }
              const insertedBlock = editor.topLevelBlocks.at(-1)
              if (insertedBlock) editor.setTextCursorPosition(insertedBlock, 'start')
              lastEditorContentKeyRef.current = JSON.stringify(editor.topLevelBlocks)
            }
          }
        }
        actorRef.send({type: 'editor.baselineUpdate', blocks: editor.topLevelBlocks as any})
        actorRef.send({type: 'childDraftRefs.changed', draftIds: collectChildDraftIds(editor.topLevelBlocks)})
      },
      focus: () => editor._tiptapEditor?.view.focus(),
      getCurrentBlocks: () => editor.topLevelBlocks as any,
      replaceCurrentContent: (blocks) => {
        suppressChangeRef.current = true
        try {
          replaceEditorContent(editor, blocks as any)
        } finally {
          suppressChangeRef.current = false
        }
        lastEditorContentKeyRef.current = JSON.stringify(editor.topLevelBlocks)
        actorRef.send({type: 'editor.baselineUpdate', blocks: editor.topLevelBlocks as any})
        actorRef.send({type: 'childDraftRefs.changed', draftIds: collectChildDraftIds(editor.topLevelBlocks)})
      },
      applyDocumentCardCleanup: (input) => {
        const {content, removedBlockIds} = removeDeletedDocumentEmbedsFromEditorBlocks(editor.topLevelBlocks, input)
        if (!removedBlockIds.length) return

        suppressChangeRef.current = true
        try {
          replaceEditorContent(editor, content)
        } finally {
          suppressChangeRef.current = false
        }
        lastEditorContentKeyRef.current = JSON.stringify(editor.topLevelBlocks)
        actorRef.send({type: 'editor.baselineUpdate', blocks: editor.topLevelBlocks as any})
        actorRef.send({type: 'childDraftRefs.changed', draftIds: collectChildDraftIds(editor.topLevelBlocks)})
      },
      placeCursor: (position) => {
        const view = editor._tiptapEditor?.view
        if (!view) {
          return
        }

        let pos: number | null
        if (position === 'end') {
          const lastBlock = editor.topLevelBlocks.at(-1)
          if (lastBlock) {
            if (TEXT_BLOCK_TYPES.has(lastBlock.type)) {
              editor.setTextCursorPosition(lastBlock, 'end')
            } else {
              editor.insertBlocks([{type: 'paragraph', content: ''}], lastBlock.id, 'after')
              const insertedBlock = editor.topLevelBlocks.at(-1)
              if (insertedBlock) editor.setTextCursorPosition(insertedBlock, 'start')
            }
            view.focus()
            return
          }
          pos = view.state.doc.content.size
        } else {
          pos = position ?? null
        }

        if (pos === null && draftCursorPositionRef.current != null) {
          pos = draftCursorPositionRef.current
        }

        // Skip focus/scroll so we don't steal
        // focus from UI that triggered the transition.
        if (pos === null) return

        const applySelection = () => {
          const safePos = Math.min(Math.max(pos!, 0), view.state.doc.content.size)
          try {
            const selection = TextSelection.create(view.state.doc, safePos)
            view.dispatch(view.state.tr.setSelection(selection))
            const cursorDOM = view.domAtPos(safePos)
            const node = cursorDOM.node instanceof HTMLElement ? cursorDOM.node : cursorDOM.node.parentElement
            node?.scrollIntoView({block: 'center', behavior: 'instant'})
          } catch (err) {}
          view.focus()
        }

        applySelection()
        const appliedSelection = view.state.selection
        requestAnimationFrame(() => {
          if (view.isDestroyed) return
          // If something moved the selection since (e.g. a click node-selected
          // a card right after edit-start), don't clobber it with a stale cursor.
          if (!view.state.selection.eq(appliedSelection)) return
          applySelection()
        })
      },
    }

    if (actorRef.getSnapshot().matches('editing')) {
      handlersRef.current.setEditable(true)
      handlersRef.current.applyInitialContent()
      handlersRef.current.placeCursor()
    }

    return () => {
      handlersRef.current = null
    }
  }, [editor, actorRef, handlersRef])

  const focusEditorEnd = useCallback(() => {
    const view = editor._tiptapEditor?.view
    if (!view) return
    onEditStart('end')
  }, [editor, onEditStart])

  // DEBUG: Cmd/Ctrl+Shift+D toggles block-border overlay
  useBlockBorderDebug()

  // Scroll-to-block highlight when focusBlockId / focusBlockRange changes
  useBlockHighlight({editor, focusBlockId, focusBlockRange})

  useEffect(() => {
    const view = editor._tiptapEditor?.view
    if (!view) return

    const tr = view.state.tr
      .setMeta(citationFragmentHighlightPluginKey, {
        type: citationFragmentHighlights?.length ? 'set' : 'clear',
        citations: citationFragmentHighlights ?? [],
        interactive: !isEditing,
      })
      .setMeta('addToHistory', false)

    view.dispatch(tr)
  }, [editor, citationFragmentHighlights, isEditing])

  // DOM click listener for click-to-edit in read-only mode
  useReadOnlyClickToEdit({editor, canEditRef, onEditStart, onTextSelectionRef})

  const editable = isEditing

  const fragmentActionsValue = useMemo<FragmentActions | null>(() => {
    if (!onBlockSelect && !onBlockCommentClick) return null
    const shouldIntercept = (blockId: string): boolean => {
      return shouldRequirePublishForBlockAction({blockId, isUnpublishedDraft, isBlockInPublishedVersion})
    }
    return {
      onCopyFragmentLink: (blockId, rangeStart, rangeEnd) => {
        if (shouldIntercept(blockId)) {
          setPublishRequiredDialog({open: true, intent: 'copy-link'})
          return
        }
        onBlockSelect?.(blockId, {start: rangeStart, end: rangeEnd, copyToClipboard: true})
      },
      onComment: (blockId, rangeStart, rangeEnd) => {
        if (shouldIntercept(blockId)) {
          setPublishRequiredDialog({open: true, intent: 'comment'})
          return
        }
        onBlockCommentClick?.(blockId, {start: rangeStart, end: rangeEnd}, true)
      },
      onCopyBlockLink: onBlockSelect
        ? (blockId) => {
            if (shouldIntercept(blockId)) {
              setPublishRequiredDialog({open: true, intent: 'copy-link'})
              return
            }
            onBlockSelect(blockId, {copyToClipboard: true})
          }
        : undefined,
      onCommentOnBlock: onBlockCommentClick
        ? (blockId) => {
            if (shouldIntercept(blockId)) {
              setPublishRequiredDialog({open: true, intent: 'comment'})
              return
            }
            onBlockCommentClick(blockId, undefined, true)
          }
        : undefined,
    }
  }, [onBlockSelect, onBlockCommentClick, isUnpublishedDraft, isBlockInPublishedVersion])

  // The block-tools card is visible for every selected/hovered block —
  // including blocks that aren't published yet. Publish-gating happens at
  // action time (fragmentActionsValue intercepts with PublishRequiredDialog),
  // not by hiding the tools; hiding made tools-visibility inconsistent
  // between draft-only and published blocks.
  const hoverActionAlwaysReferenceable = useCallback(() => true, [])

  // Memo so the FormattingToolbarPositioner doesn't rebuild its React
  // tree on every parent render. An inline arrow here was causing
  // HMFormattingToolbar to mount/unmount continuously, wiping its panel
  // state
  // The web Home draft lives at a draft path, so the override says it is home.
  const isHome = useIsHomeDraftOverride() ?? !resourceId.path?.length
  const hmFormattingToolbar = useCallback(
    (p: FormattingToolbarProps<any>) => <HMFormattingToolbar {...p} docId={resourceId} />,
    [resourceId],
  )

  return (
    <RenderResourceProvider resource={{kind: 'document', id: resourceId}}>
      <FragmentActionsContext.Provider value={fragmentActionsValue}>
        <BlockNoteView
          editor={editor}
          className="hm-prose draft-editor"
          style={isHome ? homeEditorStyle : documentEditorStyle}
          data-highlight-resource={resourceId.id}
          data-publish-shortcut="allow"
        >
          {/* Editing-only positioners — gated behind isEditing */}
          {editable && (
            <>
              <FormattingToolbarPositioner editor={editor} formattingToolbar={hmFormattingToolbar} />
              <SideMenuPositioner editor={editor} />
              <SlashMenuPositioner editor={editor} />
              <LinkMenuPositioner editor={editor} />
              <MentionMenuPositioner
                editor={editor}
                perspectiveAccountUid={actingAccountUid ?? perspectiveAccountUid}
                siteUid={resourceId.uid}
                documentId={resourceId}
              />
              <HyperlinkToolbarPositioner hyperlinkToolbar={HypermediaLinkPreview} editor={editor} openUrl={openUrl} />
            </>
          )}

          {/* Viewer/hover extensions */}
          <ImageGalleryOverlay editor={editor} resolveImageUrl={getImageUrl} />
          {(onBlockSelect || onBlockCommentClick) && (
            <BlockHoverActionsPositioner
              editor={editor}
              isBlockReferenceable={hoverActionAlwaysReferenceable}
              getCommentCount={(blockId) => blockCitations?.[blockId]?.comments}
              getCitationCount={(blockId) => blockCitations?.[blockId]?.citations}
              onOpenCitations={onBlockCitationClick}
              onCopyBlockLink={fragmentActionsValue?.onCopyBlockLink}
              onStartComment={fragmentActionsValue?.onCommentOnBlock}
            />
          )}
          {experiments?.developerTools && experiments?.predictionConeDebug && (
            <PredictionConeDebugOverlay editor={editor} />
          )}
          <RangeSelectionPositioner
            editor={editor}
            onCopyFragmentLink={
              onBlockSelect
                ? (blockId, rangeStart, rangeEnd) =>
                    onBlockSelect(blockId, {start: rangeStart, end: rangeEnd, copyToClipboard: true})
                : undefined
            }
            onComment={
              onBlockCommentClick
                ? (blockId, rangeStart, rangeEnd) =>
                    onBlockCommentClick(blockId, {start: rangeStart, end: rangeEnd}, true)
                : undefined
            }
          />
          <SupernumbersController
            editor={editor}
            data={blockCitations ?? null}
            onSupernumberClick={onBlockCitationClick ? (blockId) => onBlockCitationClick(blockId) : undefined}
          />
          <FullBlockSelectionObserver editor={editor} onBlocksFullSelected={onBlocksFullSelected} />
        </BlockNoteView>

        {/* Click-to-edit affordance below the content. Only for users who can
            edit — for readers it would add 500px of dead space that the SSR
            HTML doesn't have, shifting everything below it on hydration.
            A page that shows the document as one part among others (a tool's
            documentation) shortens it through `data-editor-end-area`. */}
        {canEdit && (
          <button
            type="button"
            aria-label="Focus editor at end"
            data-editor-end-area
            tabIndex={-1}
            className="block h-[500px] w-full cursor-text appearance-none border-0 bg-transparent p-0 text-left"
            onPointerDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={focusEditorEnd}
          />
        )}
        {canEdit && editor.isEditable && <InlineAddBlockButton editor={editor} />}
        <PublishRequiredDialog
          open={publishRequiredDialog.open}
          intent={publishRequiredDialog.open ? publishRequiredDialog.intent : 'copy-link'}
          onOpenChange={(open) => {
            if (!open) setPublishRequiredDialog({open: false})
          }}
        />
      </FragmentActionsContext.Provider>
    </RenderResourceProvider>
  )
}

/** Keeps editor initialization stable throughout editing and publication review, preserving undo/redo history. */
export function useDocumentEditorInitialContent(blocks: DocumentContentProps['blocks'], sessionActive: boolean) {
  // Publication review pauses the same session; saved draft snapshots must not recreate its editor.
  const frozenBlocksRef = useRef<typeof blocks | null>(null)
  if (sessionActive && !frozenBlocksRef.current) {
    frozenBlocksRef.current = blocks
  }
  if (!sessionActive) {
    frozenBlocksRef.current = null
  }
  const effectiveBlocks = frozenBlocksRef.current ?? blocks

  return useMemo(() => {
    // Detect format: HMBlockNode has { block, children }, EditorBlock has { type, id } at top level.
    // Draft content is saved in EditorBlock format (editor.topLevelBlocks) and does NOT
    // need conversion. Published content is HMBlockNode format and needs hmBlocksToEditorContent.
    const first = effectiveBlocks?.[0]
    const isEditorFormat = first != null && 'type' in first && !('block' in first)
    const editorBlocks = isEditorFormat
      ? (effectiveBlocks as any[])
      : hmBlocksToEditorContent(effectiveBlocks, {childrenType: 'Group'})
    return editorBlocks.length > 0 ? editorBlocks : [{type: 'paragraph' as const}]
  }, [effectiveBlocks])
}
