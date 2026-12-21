import {type DomainResolverFn, extractCommentIdFromUrl, resolveHypermediaUrl} from '@seed-hypermedia/client'
import {hmDomainUrlToWebUrl} from '@seed-hypermedia/client/hm-resolver'
import {HMBlockEmbed, HMEmbedViewSchema} from '@seed-hypermedia/client/hm-types'
import {useContainingDocumentId, useRouteLink} from '@shm/shared'
import {useGatewayUrlStream} from '@shm/shared/gateway-url'
import {deriveDocumentType} from '@shm/shared/models/document-machine'
import {useResolvedHmId, useResource} from '@shm/shared/models/entity'
import {useRecents} from '@shm/shared/models/recents'
import {useSearch} from '@shm/shared/models/search'
import {useEditorGate} from '@shm/shared/models/use-editor-gate'
import {commentIdToHmId, hmId, packHmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {Button} from '@shm/ui/button'
import {Input} from '@shm/ui/components/input'
import {DraftBadge} from '@shm/ui/draft-badge'
import {BlockEmbedCard, BlockEmbedComments, BlockEmbedContent, BlockEmbedLink} from '@shm/ui/embed-views'
import {ExternalLink, MoreHorizontal} from '@shm/ui/icons'
import {
  type DocumentCardMenuProps,
  DocumentCardShell,
  DocumentCardThumbnail,
  documentCardContainerClassName,
  useDocumentCardMenuItems,
} from '@shm/ui/newspaper'
import {MenuItemType, OptionsDropdown} from '@shm/ui/options-dropdown'
import {RecentSearchResultItem, SearchResultItem} from '@shm/ui/search'
import {Separator} from '@shm/ui/separator'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {cn} from '@shm/ui/utils'
import {Fragment} from '@tiptap/pm/model'
import {ExternalLink as ExternalLinkIcon, Forward, GitFork, Pencil, Settings2, Trash2} from 'lucide-react'
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  Fragment as ReactFragment,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import {createPortal} from 'react-dom'
import {BlockSelectionWrapper, isBlockSelected, useIsBlockSelected} from './block-selection-wrapper'
import {selectBlockNodeById} from './block-utils'
import {Block, BlockNoteEditor} from './blocknote'
import {createReactBlockSpec} from './blocknote/react'
import {useDraftActions} from './draft-actions-context'
import {cancelEmptyEmbed} from './embed-insertion'
import {EmbedSettings} from './embed-settings'
import type {PartialBlock} from './blocknote/core'
import {MediaContainer} from './media-container'
import {DisplayComponentProps, MediaRender, MediaType} from './media-render'
import {HMBlockSchema} from './schema'

export const EmbedBlock = createReactBlockSpec({
  type: 'embed',
  propSchema: {
    url: {
      default: '',
    },
    defaultOpen: {
      values: ['false', 'true'],
      default: 'false',
    },
    view: {
      values: ['Content', 'Card', 'Comments', 'Link'], // TODO: convert HMEmbedView type to array items
      default: 'Content',
    },
    draftId: {
      default: '',
    },
  },
  // No inline content is ever rendered for this block: a leaf node (like
  // query) lets browsers represent its NodeSelection cleanly instead of
  // bouncing the DOM selection into phantom editable positions, and removes
  // the invisible-content merge/caret traps.
  containsInlineContent: false,
  selectable: true,

  render: ({block, editor}: {block: Block<HMBlockSchema>; editor: BlockNoteEditor<HMBlockSchema>}) =>
    Render(block, editor),

  parseHTML: [
    {
      tag: 'div[data-content-type=embed]',
      priority: 1000,
      getContent: (_node, _schema) => {
        return Fragment.empty
      },
    },
    {
      tag: 'a[data-content-type=embed]',
      priority: 1001,
      getContent: (_node, _schema) => {
        return Fragment.empty
      },
    },
  ],
})

// Visual for an inline draft embed.
function DraftEmbedPlaceholder({
  draftId,
  editor,
  blockId,
}: {
  draftId: string
  editor: BlockNoteEditor<HMBlockSchema>
  blockId: string
}) {
  const draftActions = useDraftActions()
  const draftQuery = draftActions?.useInlineDraft(draftId)
  const draft = draftQuery?.data
  const metadata = draft?.metadata as {name?: string; summary?: string; icon?: string; cover?: string} | undefined
  const [title, setTitle] = useState(metadata?.name || '')
  const inputRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout>>()
  // Select-then-open: a body click on an unselected card only selects it (the
  // editor's handleClickOn does that); clicking an already-selected card opens
  // the draft. Captured at mousedown, before the click changes the selection.
  const wasSelectedAtMouseDown = useRef(false)
  const summary = metadata?.summary
  const draftUid = (draft as any)?.editUid ?? draft?.locationUid
  const isCollection =
    !!draft?.isCollection ||
    (!!draftUid &&
      deriveDocumentType(
        (draft as any)?.content,
        hmId(draftUid, {path: (draft as any)?.editPath ?? [...(draft?.locationPath ?? []), `-${draftId}`]}),
      ) === 'collection')

  useEffect(() => {
    setTitle(metadata?.name || '')
  }, [metadata?.name])

  useEffect(() => {
    if (draftActions?.lastCreatedInlineDraftId !== draftId) return
    containerRef.current?.scrollIntoView?.({behavior: 'smooth', block: 'nearest'})
    inputRef.current?.focus()
    draftActions.clearLastCreatedInlineDraftId?.(draftId)
  }, [draftActions, draftId])

  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
    }
  }, [])

  const saveName = useCallback(
    (name: string) => {
      if (!draftActions?.onUpdateDraftName) return
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
      saveTimeoutRef.current = setTimeout(() => {
        draftActions.onUpdateDraftName?.(draftId, name)
      }, 500)
    },
    [draftActions, draftId],
  )

  const flushName = useCallback(
    async (name: string) => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = undefined
      }
      await draftActions?.onUpdateDraftName?.(draftId, name)
    },
    [draftActions, draftId],
  )

  const handleOpen = useCallback(async () => {
    if (!draft || !draftActions?.onOpenDraft) return
    await flushName(title)
    const editUid = (draft as any).editUid ?? draft.locationUid
    if (!editUid) return
    const editPath =
      (draft as any).editPath?.length > 0 ? (draft as any).editPath : [...(draft.locationPath ?? []), `-${draftId}`]
    draftActions.onOpenDraft(draftId, editPath)
  }, [draft, draftActions, draftId, flushName, title])

  const handleTitleInput = (e: FormEvent<HTMLInputElement>) => {
    e.stopPropagation()
    const name = e.currentTarget.value
    setTitle(name)
    saveName(name)
  }

  const handleTitleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      void handleOpen()
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      inputRef.current?.blur()
    }
  }

  const stopEditorPropagation = (e: SyntheticEvent) => {
    e.stopPropagation()
  }

  return (
    <div
      ref={containerRef}
      contentEditable={false}
      onMouseDown={() => {
        wasSelectedAtMouseDown.current = isBlockSelected(editor, blockId)
      }}
      onClick={(e) => {
        e.stopPropagation()
        // First click selects (handled by the editor's click handling);
        // a click on an already-selected card opens the draft.
        if (wasSelectedAtMouseDown.current) void handleOpen()
      }}
      className={cn(
        documentCardContainerClassName(),
        'hover:border-brand-8 my-2 rounded-xl shadow-sm hover:bg-white dark:hover:bg-black',
      )}
    >
      <DocumentCardShell
        interactive
        compact
        thumbnail={
          <DocumentCardThumbnail
            variant="compact"
            coverImage={metadata?.cover}
            iconImage={metadata?.icon}
            kind={isCollection ? 'collection' : 'document'}
          />
        }
        title={
          <input
            ref={inputRef}
            type="text"
            value={title}
            onChange={stopEditorPropagation}
            onInputCapture={handleTitleInput}
            onBeforeInputCapture={stopEditorPropagation}
            onKeyDownCapture={handleTitleKeyDown}
            onMouseDownCapture={stopEditorPropagation}
            onPointerDownCapture={stopEditorPropagation}
            onClickCapture={stopEditorPropagation}
            onPasteCapture={stopEditorPropagation}
            onFocus={(e) => {
              stopEditorPropagation(e)
              // Editing the title means working with this card: select it,
              // but keep DOM focus in the input.
              if (editor.isEditable && !isBlockSelected(editor, blockId)) {
                selectBlockNodeById(editor, blockId, {focus: false})
              }
            }}
            onCompositionStartCapture={stopEditorPropagation}
            onCompositionUpdateCapture={stopEditorPropagation}
            onCompositionEndCapture={stopEditorPropagation}
            onBlur={(e) => {
              e.stopPropagation()
              void flushName(title)
            }}
            readOnly={!draftActions?.onUpdateDraftName}
            placeholder={isCollection ? 'Untitled collection' : 'Untitled document'}
            className={cn(
              'text-foreground placeholder:text-muted-foreground/80 block w-full truncate border-none bg-transparent font-sans text-base leading-tight! font-bold outline-none',
              !title && 'text-muted-foreground/80',
            )}
          />
        }
        summary={
          summary ? <p className="text-muted-foreground mt-1 line-clamp-1 font-sans text-sm">{summary}</p> : null
        }
        badges={<DraftBadge className="mt-1" />}
        actions={
          // Stop clicks on the menu from bubbling to the card's open-draft handler.
          <div onClick={(e) => e.stopPropagation()}>
            <OptionsDropdown
              align="end"
              side="top"
              ariaLabel="Draft options"
              menuItems={[
                {
                  key: 'open',
                  label: 'Open draft',
                  icon: <Pencil className="size-4" />,
                  disabled: !draftActions?.onOpenDraft || !draft,
                  onClick: () => void handleOpen(),
                },
                ...(draftActions?.onMoveDraft
                  ? [
                      {
                        key: 'move',
                        label: 'Move',
                        icon: <Forward className="size-4" />,
                        disabled: !draft,
                        onClick: () => draftActions.onMoveDraft?.(draftId, {embedBlockId: blockId}),
                      },
                    ]
                  : []),
                {
                  key: 'remove',
                  label: 'Remove card',
                  icon: <Trash2 className="size-4" />,
                  variant: 'destructive',
                  onClick: () => editor.removeBlocks([blockId]),
                },
              ]}
            />
          </div>
        }
      />
    </div>
  )
}

// Result of attempting to resolve a URL for embedding. Pure to keep it testable.
export type EmbedResolveResult =
  | {kind: 'direct'; url: string}
  | {kind: 'resolved'; url: string}
  | {kind: 'no-match'}
  | {kind: 'error'; error: unknown}

/**
 * Resolve an arbitrary URL into something usable as an embed reference.
 * - Direct: input was already `hm://` or a public gateway link — normalize and return.
 * - Resolved: arbitrary web URL successfully resolved to a Hypermedia document via the domain resolver / OPTIONS fallback.
 * - No-match: resolver ran without throwing but did not find a Hypermedia hmId.
 * - Error: resolver threw (network failure, CORS, etc).
 */
export async function resolveEmbedUrl(
  url: string,
  opts: {
    gwUrl?: any
    domainResolver?: DomainResolverFn
  } = {},
): Promise<EmbedResolveResult> {
  // A comment URL embeds the comment it names (the selected reply when there is one), not
  // the document it sits on.
  const commentId = url.includes('#') ? null : extractCommentIdFromUrl(url)
  if (commentId) return {kind: 'direct', url: packHmId(commentIdToHmId(commentId))}
  const directHmId = hmDomainUrlToWebUrl(url) ? null : unpackHmId(url)
  if (directHmId) {
    return {kind: 'direct', url: packHmId(directHmId)}
  }
  try {
    const res = await resolveHypermediaUrl(url, {domainResolver: opts.domainResolver})
    if (res?.hmId) {
      return {kind: 'resolved', url: packHmId(res.hmId)}
    }
    return {kind: 'no-match'}
  } catch (error) {
    return {kind: 'error', error}
  }
}

const Render = (block: Block<HMBlockSchema>, editor: BlockNoteEditor<HMBlockSchema>) => {
  // When the embed points at an unpublished child draft,
  // render a placeholder card instead of the URL input form.
  if (block.props.draftId) {
    return (
      <BlockSelectionWrapper editor={editor} block={block}>
        <DraftEmbedPlaceholder draftId={block.props.draftId} editor={editor} blockId={block.id} />
      </BlockSelectionWrapper>
    )
  }
  const gwUrl = useGatewayUrlStream()
  const submitEmbed = async (url: string, assign: any, setFileName: any, setLoading: any) => {
    const advanceCursor = () => {
      const cursorPosition = editor.getTextCursorPosition()
      editor.focus()
      if (cursorPosition.block.id === block.id) {
        if (cursorPosition.nextBlock) editor.setTextCursorPosition(cursorPosition.nextBlock, 'start')
        else {
          editor.insertBlocks([{type: 'paragraph', content: ''}], block.id, 'after')
          editor.setTextCursorPosition(editor.getTextCursorPosition().nextBlock!, 'start')
        }
      }
    }

    setLoading(true)
    const result = await resolveEmbedUrl(url, {gwUrl, domainResolver: editor.domainResolver})
    setLoading(false)

    switch (result.kind) {
      case 'direct':
      case 'resolved':
        assign({props: {url: result.url}} as MediaType)
        advanceCursor()
        return
      case 'no-match':
        console.warn('[embed-block] resolveHypermediaUrl returned no hmId', {
          url,
          hasDomainResolver: !!editor.domainResolver,
        })
        setFileName({
          name: 'Could not resolve URL to a Hypermedia document',
          color: 'red',
        })
        return
      case 'error':
        console.error('[embed-block] resolveHypermediaUrl failed', {
          url,
          hasDomainResolver: !!editor.domainResolver,
          error: result.error,
        })
        setFileName({
          name: 'Failed to reach URL — space may be offline or block requests',
          color: 'red',
        })
        return
    }
  }
  return (
    <MediaRender
      block={block}
      hideForm={!!block.props.url || (editor.renderType === 'document' && !editor.commentEditor)}
      editor={editor}
      mediaType="embed"
      submit={submitEmbed}
      CustomInput={EmbedLauncherInput}
      DisplayComponent={EmbedDisplay}
      icon={<ExternalLink />}
    />
  )
}

function removeEmbed(editor: BlockNoteEditor<HMBlockSchema>, id: string) {
  const block = editor.getBlock(id)
  if (block?.type !== 'embed') return
  if (block.children.length) editor.replaceBlocks([id], block.children)
  else editor.removeBlocks([id])
}

const EmbedDisplay = ({editor, block, assign}: DisplayComponentProps) => {
  const gate = useEditorGate()
  // Read-only comments and embeds can live inside an actively edited document.
  const readOnly = editor.renderType === 'viewer' || editor.renderType === 'embed'
  const canEdit = !readOnly && gate.canEdit
  const isEditing = !readOnly && gate.isEditing
  const isSelected = useIsBlockSelected(editor, block)
  const showActions = canEdit && isEditing && !!block.props.url
  const anchor = useRef<HTMLDivElement>(null)
  const [settingsOpen, setSettingsOpen] = useState(block.props.defaultOpen === 'true' && !block.props.url)
  const openSettings = () => setSettingsOpen(true)
  const resolveUrl = useCallback(
    (url: string) => resolveEmbedUrl(url, {domainResolver: editor.domainResolver}),
    [editor],
  )
  const closeSettings = (selection?: PartialBlock<HMBlockSchema>) => {
    setSettingsOpen(false)
    if (selection) {
      // Finishing insertion belongs to the same undo step as the placeholder.
      editor.updateBlock(block.id, selection, undefined, block.props.url ? undefined : {addToHistory: false})
    } else if (!block.props.url && !cancelEmptyEmbed(editor._tiptapEditor.view)) {
      if (!editor.getBlock(block.id)?.props.url) removeEmbed(editor, block.id)
    }
  }

  if (!block.props.url && !canEdit) return null
  return (
    <div className="w-full min-w-0">
      <MediaContainer
        editor={editor}
        block={block}
        mediaType="embed"
        assign={assign}
        // Empty content or discussions still need room for the floating menu.
        className={block.props.view === 'Comments' || block.props.view === 'Content' ? 'embed min-h-9' : undefined}
      >
        {!block.props.url ? (
          <div
            ref={anchor}
            className="bg-muted text-muted-foreground flex min-h-16 items-center justify-center rounded-md border border-dashed p-4 font-sans text-sm"
          >
            Embed a document here
          </div>
        ) : (
          <EditorEmbedContent
            openOnClick={!canEdit || !isEditing}
            // Card titles navigate on first click (with hover underline) even
            // while editing — select-then-open applies to the card BODY only.
            titleLinkOnly={canEdit}
            parentBlockId={block.props.parentBlockId || null}
            renderCardMenu={
              showActions
                ? (props) => (
                    <SubdocumentMenu
                      {...props}
                      anchor={anchor}
                      onEdit={openSettings}
                      editor={editor}
                      block={block}
                      isSelected={isSelected}
                    />
                  )
                : undefined
            }
            block={{
              id: block.id,
              type: 'Embed',
              text: '',
              attributes: {
                childrenType: 'Group',
                view: HMEmbedViewSchema.parse(block.props.view),
              },
              annotations: [],
              link: block.props.url,
            }}
          />
        )}
        {showActions && block.props.view !== 'Card' && (block.props.view === 'Link' || !editor.commentEditor) ? (
          <FloatingEmbedActions
            anchor={anchor}
            editor={editor}
            block={block}
            isSelected={isSelected}
            onEdit={openSettings}
          />
        ) : null}
      </MediaContainer>
      {settingsOpen && canEdit && isEditing && (
        <EmbedSettings anchor={anchor} block={block} editor={editor} onClose={closeSettings} resolveUrl={resolveUrl} />
      )}
    </div>
  )
}

/** The editor extends the document menu with commands for this embed. */
function SubdocumentMenu({
  editor,
  block,
  docId,
  doc,
  relocationOrigin,
  anchor,
  onEdit,
  isSelected,
}: DocumentCardMenuProps & {
  editor: BlockNoteEditor<HMBlockSchema>
  block: Block<HMBlockSchema>
  isSelected: boolean
  anchor: RefObject<HTMLDivElement>
  onEdit: () => void
}) {
  const baseItems = useDocumentCardMenuItems(docId, doc, relocationOrigin)
  const openLink = useRouteLink({key: 'document', id: docId} as any)
  // Wait for the dropdown's focus scope to unmount before focusing the space selector.
  const editing = useRef(false)
  const onCloseAutoFocus = (event: Event) => {
    if (!editing.current) return
    event.preventDefault()
    editing.current = false
    onEdit()
  }
  // The shared document actions enforce permissions. Removing an embed must
  // never invoke the document's delete action.
  const allItems: MenuItemType[] = [
    {
      key: 'edit-embed',
      label: 'Edit embed',
      icon: <Settings2 className="size-4 -scale-x-100" />,
      onClick: () => {
        editing.current = true
      },
    },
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
    {
      key: 'remove',
      label: 'Remove',
      icon: <Trash2 className="size-4" />,
      variant: 'destructive',
      onClick: () => removeEmbed(editor, block.id),
    },
  ]

  const card = block.props.view === 'Card'
  return (
    <div
      ref={anchor}
      className="flex w-fit"
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <OptionsDropdown
        align="end"
        ariaLabel="Subdocument options"
        menuItems={allItems}
        onCloseAutoFocus={onCloseAutoFocus}
        hiddenUntilItemHover={card && !isSelected}
        className="focus-within:opacity-100"
        contentClassName="w-[min(254px,calc(100vw-24px))] rounded-xl p-1.5 shadow-lg [&_[role=menuitem]]:min-h-10 [&_[role=menuitem]]:gap-2.5 [&_[role=menuitem]]:rounded-lg [&_[role=menuitem]]:px-3 [&_[role=menuitem]_svg]:text-current"
        button={
          card ? undefined : (
            <Button variant="ghost" size="icon" className="size-7" aria-label="Subdocument options">
              <MoreHorizontal className="size-3.5" />
            </Button>
          )
        }
      />
    </div>
  )
}

/** Non-card embeds have no action row to host the menu. */
function FloatingEmbedActions({
  anchor,
  onEdit,
  editor,
  block,
  isSelected,
}: {
  editor: BlockNoteEditor<HMBlockSchema>
  block: Block<HMBlockSchema>
  isSelected: boolean
  anchor: RefObject<HTMLDivElement>
  onEdit: () => void
}) {
  const url = block.props.url as string
  const parentDocumentId = useContainingDocumentId()
  const {id: docId} = useResolvedHmId(url)
  const docResource = useResource(docId ?? undefined)
  const doc = docResource.data?.type === 'document' ? docResource.data.document : null

  // External URLs have no embed-specific action bar.
  if (!docId || docResource.data?.type === 'comment') return null

  return (
    <div
      contentEditable={false}
      className={cn(
        'bg-background absolute right-1 z-10 flex items-center rounded-md',
        block.props.view === 'Link' ? 'top-1/2 -translate-y-1/2' : 'top-1',
        'opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100',
        isSelected && 'opacity-100',
      )}
    >
      <SubdocumentMenu
        anchor={anchor}
        onEdit={onEdit}
        editor={editor}
        block={block}
        docId={docId}
        doc={doc}
        relocationOrigin={parentDocumentId ? {parentDocumentId, embedBlockId: block.id} : undefined}
        isSelected={isSelected}
      />
    </div>
  )
}

function EditorEmbedContent({
  block,
  parentBlockId,
  openOnClick,
  titleLinkOnly,
  renderCardMenu,
}: {
  block: HMBlockEmbed
  parentBlockId: string | null
  openOnClick: boolean
  titleLinkOnly: boolean
  renderCardMenu?: (props: DocumentCardMenuProps) => React.ReactNode
}) {
  if (block.attributes.view === 'Card')
    return (
      <BlockEmbedCard
        block={block}
        parentBlockId={parentBlockId}
        openOnClick={openOnClick}
        titleLinkOnly={titleLinkOnly}
        renderMenu={renderCardMenu}
      />
    )
  if (block.attributes.view === 'Comments')
    return <BlockEmbedComments block={block} parentBlockId={parentBlockId} openOnClick={openOnClick} />
  if (block.attributes.view === 'Link')
    return <BlockEmbedLink block={block} parentBlockId={parentBlockId} openOnClick={openOnClick} />

  // if (block.attributes.view === 'Content') // content is the default
  return <BlockEmbedContent block={block} parentBlockId={parentBlockId} openOnClick={openOnClick} />
}

export const EmbedLauncherInput = ({
  editor,
  assign,
  setUrl,
  fileName,
  setFileName,
  submit,
  setLoading,
}: {
  editor: BlockNoteEditor
  assign: any
  setUrl: any
  fileName: any
  setFileName: any
  submit?: (url: string, assign: any, setFileName: any, setLoading: any) => Promise<void> | void | undefined
  setLoading?: any
}) => {
  const [search, setSearch] = useState('')
  const [focused, setFocused] = useState(false)
  const recents = useRecents()
  const searchResults = useSearch(search, {
    includeBody: true,
    contextSize: 20 - search.length,
  })

  const searchItems: SearchResultItem[] =
    searchResults.data?.entities
      ?.map((item) => {
        const title = item.title || item.id.uid
        const sanitizedId = {...item.id, blockRange: null}
        return {
          key: packHmId(sanitizedId),
          title,
          path: item.parentNames,
          icon: item.icon,
          onFocus: () => {},
          onMouseEnter: () => {},
          onSelect: () => assign({props: {url: packHmId(sanitizedId)}} as MediaType),
          subtitle: 'Document',
          searchQuery: item.searchQuery,
          versionTime: item.versionTime || '',
        }
      })
      .filter(Boolean) || []

  const recentItems: SearchResultItem[] =
    recents.data?.map(({id, name}, index) => {
      return {
        key: id.id,
        title: name,
        id,
        path: id.path || [],
        subtitle: 'Document',
        onFocus: () => {
          setFocusedIndex(index)
        },
        onMouseEnter: () => {
          setFocusedIndex(index)
        },
        onSelect: () => {
          if (!id) {
            toast.error('Failed to open recent: ' + id + ' ' + name)
            return
          } else {
            assign({props: {url: id.id}} as MediaType)
          }
        },
      }
    }) || []
  const isDisplayingRecents = !search.length
  const activeItems: SearchResultItem[] = isDisplayingRecents ? recentItems : searchItems

  const [focusedIndex, setFocusedIndex] = useState(0)
  // Portal the dropdown to document.body so it escapes the .blockNode's
  // stacking context. Otherwise the dropdown is confined to its block and
  // sibling blocks render on top regardless of z-index.
  const inputRef = useRef<HTMLInputElement>(null)
  const [inputRect, setInputRect] = useState<{top: number; left: number; width: number} | null>(null)

  useEffect(() => {
    if (focusedIndex >= activeItems.length) setFocusedIndex(0)
  }, [focusedIndex, activeItems])

  useEffect(() => {
    if (!focused || !inputRef.current) return
    const update = () => {
      if (!inputRef.current) return
      const rect = inputRef.current.getBoundingClientRect()
      setInputRect({top: rect.bottom, left: rect.left, width: rect.width})
    }
    update()
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [focused])

  let content =
    focused && inputRect
      ? createPortal(
          <div
            className={cn(
              'fixed z-[9999] flex max-h-[400px] flex-col overflow-auto overflow-x-hidden px-3 py-3 opacity-100',
              'bg-muted',
              'rounded-br-md rounded-bl-md',
              'scrollbar-none shadow-sm',
            )}
            style={{
              scrollbarWidth: 'none',
              top: inputRect.top,
              left: inputRect.left,
              width: inputRect.width,
            }}
            // Keep focus on the input when clicking inside the dropdown
            // background.
            onMouseDown={(e) => e.preventDefault()}
          >
            {isDisplayingRecents && (
              <SizableText color="muted" family="default" className="mx-4 text-red-500">
                Recent Resources
              </SizableText>
            )}
            {activeItems.map((item, itemIndex) => {
              const isSelected = focusedIndex === itemIndex
              const sharedProps = {
                selected: isSelected,
                onFocus: () => setFocusedIndex(itemIndex),
                onMouseEnter: () => setFocusedIndex(itemIndex),
                onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
              }

              return (
                <ReactFragment key={item.key}>
                  {isDisplayingRecents ? (
                    <RecentSearchResultItem item={{...item, id: item.id}} {...sharedProps} />
                  ) : (
                    <SearchResultItem item={item} {...sharedProps} />
                  )}

                  {itemIndex !== activeItems.length - 1 ? <Separator className="bg-black/10 dark:bg-white/10" /> : null}
                </ReactFragment>
              )
            })}
          </div>,
          document.body,
        )
      : null

  return (
    <div className="relative flex flex-1 flex-col">
      <Input
        ref={inputRef}
        value={search}
        onChange={(e) => {
          const text = e.target.value
          setSearch(text)
          setUrl(text)
          if (fileName.color) {
            setFileName({name: 'Upload File', color: undefined})
          }
        }}
        placeholder="Query or input Embed URL…"
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 150)}
        onPaste={(e) => {
          // Prevent ProseMirror's editor-level paste handlers (link, markdown,
          // local-media) from intercepting paste events inside this nested
          // <input>. Without this, those handlers call preventDefault and the
          // native input never receives the pasted text.
          e.stopPropagation()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setFocused(false)
            return
          }

          // If Enter is pressed and the input looks like a URL or hypermedia link,
          // submit directly so the embed is created instead of selecting a search result.
          if (e.key === 'Enter') {
            const isUrl = search.startsWith('http://') || search.startsWith('https://') || search.startsWith('hm://')

            if (isUrl) {
              setFocused(false)
              if (submit) {
                submit(search, assign, setFileName, setLoading ?? (() => {}))
              } else {
                e.currentTarget.blur()
              }
              return
            }

            // Only select search result if input is NOT a URL
            if (activeItems.length > 0) {
              activeItems[focusedIndex]?.onSelect()
            }
            return
          }

          if (!activeItems.length) return

          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setFocusedIndex((prev) => (prev + 1) % activeItems.length)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setFocusedIndex((prev) => (prev - 1 + activeItems.length) % activeItems.length)
          }
        }}
        className="border-muted-foreground/30 focus-visible:border-ring text-foreground placeholder:text-foreground/50 w-full"
      />

      {content}
    </div>
  )
}
