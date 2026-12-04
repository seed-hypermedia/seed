import {isToolHostType} from '@seed-hypermedia/client/apps'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {roleCanWrite, useSelectedAccountCapability} from '@/models/access-control'
import {useMyAccountIds} from '@/models/daemon'
import {useSelectedAccountId} from '@/selected-account'
import {useCreateDraft} from '@/models/documents'
import {useChildDrafts} from '@/models/documents'
import {useExperiments} from '@/models/experiments'
import {buildDocumentCollectionDraftSeed} from '@/utils/publish-utils'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {deriveDocumentType} from '@shm/shared/models/document-machine'
import {
  documentCreationMachine,
  inferDocumentSchema,
  resolveDocumentCreationDestination,
  resolveInlineCreationPlacement,
} from '@shm/shared'
import {useDraftActions} from '@shm/editor/draft-actions-context'
import {useResource} from '@shm/shared/models/entity'
import {queryQueryBlock} from '@shm/shared/models/queries'
import {useUniversalClient} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {hmIdPathToEntityQueryPath} from '@shm/shared/utils/path-api'
import {CreateAgentDialog} from '@shm/ui/agents/dialogs'
import {CreateAppDialog, CreateToolDialog, CreateTriggerDialog} from '@shm/ui/apps/create-dialogs'
import type {AppRef} from '@shm/ui/apps/publish'
import {appResourceKind} from '@shm/ui/apps/tabs'
import {useAgentServerOptions} from '@shm/ui/agents/models'
import {Button} from '@shm/ui/button'
import {DocumentCreateButton} from '@shm/ui/document-create-button'
import {toast} from '@shm/ui/toast'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@shm/ui/components/dropdown-menu'
import {Add} from '@shm/ui/icons'
import {MenuItemType} from '@shm/ui/options-dropdown'
import {emptyStructSchema} from '@shm/ui/schema/schema-editor'
import {useAppDialog} from '@shm/ui/universal-dialog'
import {Blocks, Bot, FileCode2, FilePlus2, Grid3X3, Import, Wrench, Zap} from 'lucide-react'
import {nanoid} from 'nanoid'
import {ReactNode, useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {useActorRef, useSelector} from '@xstate/react'
import {useQuery} from '@tanstack/react-query'
import {useImportDialog, useImporting} from './import-doc-button'
import {client} from '@/trpc'
import {appendDraftCardToEditorBlocks} from '@shm/shared/utils/document-card-cleanup'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'

/** Builds the document creation submenu item and its dialog content for the document options menu. */
export function useCreateDocumentMenuItem({
  locationId,
  canCreateChildren = true,
}: {
  locationId: UnpackedHypermediaId
  canCreateChildren?: boolean
}): {
  menuItem: MenuItemType | null
  content: ReactNode
} {
  const capability = useSelectedAccountCapability(locationId)
  const canEdit = roleCanWrite(capability?.role)
  const createDraft = useCreateDraft({
    locationPath: locationId.path || undefined,
    locationUid: locationId.uid,
  })
  const myAccountIds = useMyAccountIds()
  const experiments = useExperiments().data
  // The Hypermedia Schemas dev toggle (Settings → Developers) exposes schema creation here.
  const schemasEnabled = !!experiments?.hypermediaSchemas
  const importing = useImporting(locationId)
  const importDialog = useImportDialog()
  const createAgent = useCreateAgentAtLocation(locationId, !locationId.path?.length)
  // An app takes only tools from this menu (agents build its pages); a tool takes nothing.
  const location = useResource(locationId)
  const locationDocument = location.data?.type === 'document' ? location.data.document : undefined
  const locationKind = appResourceKind(locationDocument?.metadata.type)
  const createApp = useAppDialog(CreateAppDialog)
  const createTool = useAppDialog(CreateToolDialog)
  const createTrigger = useAppDialog(CreateTriggerDialog)

  const openImportDialog = useCallback(() => {
    importDialog.open({
      onImportFile: importing.importFile,
      onImportDirectory: importing.importDirectory,
      onImportLatexFile: importing.importLatexFile,
      onImportLatexDirectory: importing.importLatexDirectory,
      onImportWebSite: importing.importWebSite,
      onImportWordPress: importing.importWordPress,
    })
  }, [importDialog, importing])

  const menuItem = useMemo<MenuItemType | null>(() => {
    if (!myAccountIds.data?.length) return null
    if (!canEdit || !canCreateChildren) return null
    if (locationKind === 'tool' || locationKind === 'trigger') return null
    if (locationKind === 'app')
      return {
        key: 'new',
        label: 'New',
        icon: <Add className="size-4" />,
        children: [
          {
            key: 'new-tool',
            label: 'Tool',
            icon: <Wrench className="size-4" />,
            onClick: () => locationDocument && createTool.open({app: {id: locationId, document: locationDocument}}),
          },
          {
            key: 'new-trigger',
            label: 'Trigger',
            icon: <Zap className="size-4" />,
            onClick: () => locationDocument && createTrigger.open({host: {id: locationId, document: locationDocument}}),
          },
        ],
      }

    return {
      key: 'new',
      label: 'New',
      icon: <Add className="size-4" />,
      children: [
        {
          key: 'new-document',
          label: 'Document',
          icon: <FilePlus2 className="size-4" />,
          onClick: () => {
            void createDraft()
          },
        },
        ...(schemasEnabled
          ? [
              {
                key: 'new-schema',
                label: 'Schema',
                icon: <FileCode2 className="size-4" />,
                onClick: () => {
                  // A real (public) document draft carrying a working schema: the Schema tab
                  // edits it in place; publish freezes it into a blob via schemaDefinition.
                  void createDraft({initialSchemaDraft: emptyStructSchema()})
                },
              },
            ]
          : []),
        {
          key: 'new-document-collection',
          label: 'Collection',
          icon: <Grid3X3 className="size-4" />,
          onClick: () => {
            const seed = buildDocumentCollectionDraftSeed(nanoid(8))
            void createDraft({initialMetadata: seed.metadata, initialContent: seed.content})
          },
        },
        ...(createAgent.open
          ? [
              {
                key: 'new-agent',
                label: 'Agent',
                icon: <Bot className="size-4" />,
                onClick: createAgent.open,
              },
            ]
          : []),
        {
          key: 'new-app',
          label: 'App',
          icon: <Blocks className="size-4" />,
          onClick: () => createApp.open({location: locationId}),
        },
        {
          key: 'new-standalone-tool',
          label: 'Tool',
          icon: <Wrench className="size-4" />,
          onClick: () => createTool.open({location: locationId}),
        },
        {
          key: 'import',
          label: 'Import',
          icon: <Import className="size-4" />,
          onClick: openImportDialog,
        },
      ],
    }
  }, [
    canCreateChildren,
    canEdit,
    createAgent.open,
    createApp.open,
    createTool.open,
    locationDocument,
    locationId,
    locationKind,
    createDraft,
    myAccountIds.data?.length,
    openImportDialog,
    schemasEnabled,
  ])

  return {
    menuItem,
    content: (
      <>
        {importDialog.content}
        {importing.content}
        {createAgent.content}
        {createApp.content}
        {createTool.content}
        {createTrigger.content}
      </>
    ),
  }
}

/**
 * Agent creation under `locationId`, for the New menus: `open` is undefined while the known app
 * environments are still loading or no account is selected, which hides the entry. The dialog offers
 * those servers and takes any other by URL, so there need not be one to offer.
 * Agents are only ever children of a home document, so the entry is also hidden under any other
 * document.
 */
function useCreateAgentAtLocation(
  locationId: UnpackedHypermediaId,
  /** Whether the document on screen is the home document; the entry is only offered there. */
  atHome: boolean,
): {
  open?: () => void
  content: ReactNode
} {
  const dialog = useAppDialog(CreateAgentDialog)
  const serverUrls = useAgentServerOptions('agents')
  const selectedAccountId = useSelectedAccountId()
  const open = useMemo(() => {
    if (!serverUrls || !selectedAccountId || !atHome || locationId.path?.length) return undefined
    return () => dialog.open({serverUrls, selectedAccountId, location: locationId})
  }, [atHome, dialog.open, locationId, selectedAccountId, serverUrls])
  return {open, content: dialog.content}
}

function CreateDocumentButtonContent({locationId}: {locationId: UnpackedHypermediaId}) {
  const {menuItem, content} = useCreateDocumentMenuItem({locationId})

  if (!menuItem) return null

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="default" size="sm" className="justify-center">
            <Add className="size-4" />
            <span className="truncate">New</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {menuItem.children?.map((item) => (
            <div key={item.key}>
              {item.key === 'import' ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem onClick={(event) => item.onClick?.(event as any)}>
                {item.icon}
                {item.label}
              </DropdownMenuItem>
            </div>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {content}
    </>
  )
}

/** Renders the standalone document creation dropdown used outside the document top bar. */
export function CreateDocumentButton({locationId}: {locationId?: UnpackedHypermediaId}) {
  if (!locationId) return null

  return <CreateDocumentButtonContent locationId={locationId} />
}

/**
 * Append a draft Card embed for `draftId` to the current doc's editor content.
 * Inserts through the live editor when mounted so autosave persists it; falls
 * back to writing the parent draft content directly (via
 * `appendDraftCardToEditorBlocks`) when no editor is mounted (e.g. the
 * published-preview / metadata state on an editable published doc).
 */
function appendDraftCardEmbed(getEditor: () => any, draftId: string, parentDraftId?: string) {
  const editor = getEditor()
  if (editor && typeof editor.insertBlocks === 'function' && Array.isArray(editor.topLevelBlocks)) {
    const blocks = editor.topLevelBlocks
    const lastBlock = blocks[blocks.length - 1]
    const embedBlock = {type: 'embed', props: {draftId, url: '', view: 'Card'}} as any
    if (lastBlock) {
      editor.insertBlocks([embedBlock], lastBlock, 'after')
    } else {
      editor.insertBlocks([embedBlock], blocks[0] ?? {id: ''}, 'before')
    }
    return
  }
  if (!parentDraftId) return
  void (async () => {
    try {
      const draft = await client.drafts.get.query(parentDraftId)
      if (!draft) return
      const {content, addedBlockIds} = appendDraftCardToEditorBlocks(
        (draft.content || []) as any[],
        draftId,
        nanoid(10),
      )
      if (!addedBlockIds.length) return
      await client.drafts.write.mutate({
        ...draft,
        id: draft.id,
        locationUid: draft.locationUid,
        locationPath: draft.locationPath,
        editUid: draft.editUid,
        editPath: draft.editPath,
        metadata: draft.metadata,
        content,
        deps: draft.deps,
        navigation: draft.navigation,
        visibility: draft.visibility,
      })
      invalidateQueries([queryKeys.DRAFT, draft.id])
      invalidateQueries([queryKeys.DRAFTS_LIST])
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
    } catch (error) {
      console.error('Failed to append inline draft card to parent draft', error)
    }
  })()
}

function DesktopActorButton({
  locationId,
  currentIsCollection,
  parentId,
  parentIsCollection,
  canEditParent,
  schema,
  onImportFinished,
  canCreateInline,
  hasSelfQuery,
  getEditor,
  setLastCreatedDraftId,
  parentDraftId,
  unpublished,
}: {
  locationId: UnpackedHypermediaId
  currentIsCollection: boolean
  parentId?: UnpackedHypermediaId
  parentIsCollection: boolean
  canEditParent: boolean
  schema?: ReturnType<typeof inferDocumentSchema>
  onImportFinished: () => void
  canCreateInline: boolean
  hasSelfQuery: boolean
  getEditor: () => any
  setLastCreatedDraftId: (id: string | null) => void
  parentDraftId?: string
  /** True when the current doc is unpublished — the whole New button is disabled. */
  unpublished: boolean
}) {
  const destination = resolveDocumentCreationDestination(locationId, {
    canEditCurrent: true,
    currentIsCollection,
    parentId,
    parentIsCollection,
    canEditParent,
  })
  const createDraft = useCreateDraft()
  const draftActions = useDraftActions()
  const createAgent = useCreateAgentAtLocation(destination, !locationId.path?.length)
  const createApp = useAppDialog(CreateAppDialog)
  const createTool = useAppDialog(CreateToolDialog)
  const importStarted = useRef(false)
  const importing = useImporting(destination, schema, onImportFinished)
  const importDialog = useImportDialog(() => {
    if (!importStarted.current) onImportFinished()
  })
  const actor = useActorRef(documentCreationMachine, {
    input: {
      currentId: locationId,
      resolve: async () => ({
        canEditCurrent: true,
        currentIsCollection,
        parentId,
        parentIsCollection,
        canEditParent,
        schema,
      }),
      create: async (request) => {
        const placement = resolveInlineCreationPlacement({
          request,
          currentId: locationId,
          currentIsCollection,
          hasSelfQuery,
          canCreateInline,
        })
        // Inline creation reuses the DraftActions provider so the on-disk draft
        // shape stays identical to the slash-menu / "Turn into doc" path.
        if (placement !== 'navigate' && draftActions?.onCreateInlineDraft) {
          const seed = request.kind === 'collection' ? buildDocumentCollectionDraftSeed(nanoid(8)) : null
          const {draftId} = await draftActions.onCreateInlineDraft(locationId, {
            metadata: {...(seed?.metadata ?? {}), ...request.metadata},
            initialContent: seed ? editorBlocksToHMBlockNodes(seed.content) : undefined,
          })
          if (placement === 'query-block') {
            setLastCreatedDraftId(draftId)
          } else if (placement === 'append-card') {
            appendDraftCardEmbed(getEditor, draftId, parentDraftId)
          }
          return request.destination
        }
        const location = {locationUid: request.destination.uid, locationPath: request.destination.path ?? undefined}
        if (request.kind === 'collection') {
          const seed = buildDocumentCollectionDraftSeed(nanoid(8))
          await createDraft({
            initialMetadata: {...seed.metadata, ...request.metadata},
            initialContent: seed.content,
            location,
          })
        } else {
          await createDraft({initialMetadata: request.metadata, location})
        }
        return request.destination
      },
    },
  })
  const snapshot = useSelector(actor, (state) => state)
  const isHidden = JSON.stringify(snapshot.value) === JSON.stringify({resolved: 'hidden'})
  const isReady = JSON.stringify(snapshot.value) === JSON.stringify({resolved: 'ready'})

  useEffect(() => {
    if (snapshot.value !== 'failedCreation') return
    toast.error(snapshot.context.error instanceof Error ? snapshot.context.error.message : 'Could not create document')
    actor.send({type: 'retry.requested'})
  }, [actor, snapshot.context.error, snapshot.value])

  // Cmd/Ctrl+Shift+N does what the primary "New" button does, with the same contextual gating.
  useEffect(() => {
    if (!isReady) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.code !== 'KeyN' || !(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return
      event.preventDefault()
      actor.send({type: 'create.requested', kind: 'document'})
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actor, isReady])

  return (
    <>
      <DocumentCreateButton
        hidden={isHidden}
        disabled={!isReady || unpublished}
        showSubdocument={snapshot.can({type: 'create.requested', kind: 'subdocument'})}
        onCreate={(kind) => actor.send({type: 'create.requested', kind})}
        onCreateAgent={createAgent.open}
        onCreateApp={() => createApp.open({location: destination})}
        onCreateTool={() => createTool.open({location: destination})}
        onImport={() => {
          actor.send({type: 'import.requested'})
          if (actor.getSnapshot().output?.type !== 'import') return
          importDialog.open({
            onImportFile: () => {
              importStarted.current = true
              importing.importFile()
            },
            onImportDirectory: () => {
              importStarted.current = true
              importing.importDirectory()
            },
            onImportLatexFile: () => {
              importStarted.current = true
              importing.importLatexFile()
            },
            onImportLatexDirectory: () => {
              importStarted.current = true
              importing.importLatexDirectory()
            },
            onImportWebSite: () => {
              importStarted.current = true
              importing.importWebSite()
            },
            onImportWordPress: () => {
              importStarted.current = true
              importing.importWordPress()
            },
          })
        }}
      />
      {importDialog.content}
      {importing.content}
      {createAgent.content}
      {createApp.content}
      {createTool.content}
    </>
  )
}

/** Actor-backed document creation split button for the desktop document toolbar. */
export function DesktopDocumentCreateButton({
  locationId,
  canCreateInline,
  hasSelfQuery,
  getEditor,
  setLastCreatedDraftId,
  parentDraftId,
  unpublished,
}: {
  locationId: UnpackedHypermediaId
  canCreateInline: boolean
  hasSelfQuery: boolean
  getEditor: () => any
  setLastCreatedDraftId: (id: string | null) => void
  parentDraftId?: string
  /** True when the current doc is unpublished — the whole New button is disabled. */
  unpublished: boolean
}) {
  const client = useUniversalClient()
  const route = useNavRoute()
  const appView = route.key === 'document' ? route.appView : undefined
  const agentView = route.key === 'document' ? route.agentView : undefined
  const current = useResource(locationId)
  const currentDocument = current.data?.type === 'document' ? current.data.document : undefined
  const currentCapability = useSelectedAccountCapability(locationId)
  const canEditCurrent = roleCanWrite(currentCapability?.role)
  const parentId = locationId.path?.length ? hmId(locationId.uid, {path: locationId.path.slice(0, -1)}) : undefined
  const parent = useResource(parentId)
  const parentDocument = parent.data?.type === 'document' ? parent.data.document : undefined
  const parentCapability = useSelectedAccountCapability(parentId)
  const canEditParent = roleCanWrite(parentCapability?.role)
  const currentIsCollection =
    !!currentDocument && deriveDocumentType(currentDocument.content, locationId) === 'collection'
  const parentIsCollection =
    !!parentDocument && !!parentId && deriveDocumentType(parentDocument.content, parentId) === 'collection'
  const schemaId = currentIsCollection ? locationId : parentIsCollection && canEditParent ? parentId : undefined
  const children = useQuery(
    queryQueryBlock(
      client,
      schemaId
        ? {
            query: {
              includes: [{space: schemaId.uid, path: hmIdPathToEntityQueryPath(schemaId.path), mode: 'Children'}],
            },
          }
        : null,
    ),
  )
  const drafts = useChildDrafts(schemaId)
  // A collection that declares a real `childAttributesSchema` types its children itself: the new
  // document starts from that schema's defaults and required fields. Guessing attributes from the
  // siblings would pre-fill every key with an empty value, which hides the schema's defaults and
  // is not a member of any literal union (so an enum shows a text box instead of its options).
  const schemaDocument = currentIsCollection ? currentDocument : parentDocument
  const declaresChildSchema =
    typeof schemaDocument?.metadata?.childAttributesSchema === 'string' &&
    schemaDocument.metadata.childAttributesSchema.length > 0
  const schema = useMemo(
    () =>
      schemaId && !declaresChildSchema
        ? inferDocumentSchema({
            collectionId: schemaId,
            publishedChildren: children.data?.results ?? [],
            draftChildren: drafts.flatMap((draft) =>
              draft.editUid ? [{id: hmId(draft.editUid, {path: draft.editPath}), metadata: draft.metadata ?? {}}] : [],
            ),
          })
        : undefined,
    [children.data?.results, drafts, schemaId, declaresChildSchema],
  )
  const [generation, setGeneration] = useState(0)

  if (current.isLoading || (parentId && parent.isLoading) || (schemaId && children.isLoading)) {
    return <DocumentCreateButton disabled onCreate={() => {}} onImport={() => {}} />
  }
  if (!currentDocument || !canEditCurrent) return null
  const kind = appResourceKind(currentDocument.metadata?.type)
  const isAgent = currentDocument.metadata?.type === 'hm://hyper.media/agent'
  // On a tool or a trigger, New makes another one of the same kind in its app or agent.
  if (kind === 'tool' || kind === 'trigger') {
    if (!parentId || !parentDocument || !isToolHostType(parentDocument.metadata?.type) || !canEditParent) return null
    return <NewHostChildButton host={{id: parentId, document: parentDocument}} first={kind} />
  }
  // An agent's page is the agent: New appears on its Triggers tab, and makes a trigger.
  if (isAgent)
    return agentView === 'triggers' ? (
      <NewHostChildButton host={{id: locationId, document: currentDocument}} first="trigger" />
    ) : null
  // An app's New makes its tools and triggers: on its Triggers tab a trigger first, else a tool.
  if (kind === 'app')
    return (
      <NewHostChildButton
        host={{id: locationId, document: currentDocument}}
        first={appView === 'triggers' ? 'trigger' : 'tool'}
      />
    )

  return (
    <DesktopActorButton
      key={generation}
      locationId={locationId}
      currentIsCollection={currentIsCollection}
      parentId={parentId}
      parentIsCollection={parentIsCollection}
      canEditParent={canEditParent}
      schema={schema}
      onImportFinished={() => setGeneration((value) => value + 1)}
      canCreateInline={canCreateInline}
      hasSelfQuery={hasSelfQuery}
      getEditor={getEditor}
      setLastCreatedDraftId={setLastCreatedDraftId}
      parentDraftId={parentDraftId}
      unpublished={unpublished}
    />
  )
}

/**
 * The New button in an app or agent (or on one of its tools or triggers): it makes tools and
 * triggers (agents build pages). `first` is what New makes on a click; the menu lists both.
 */
function NewHostChildButton({host, first}: {host: AppRef; first: 'tool' | 'trigger'}) {
  const createTool = useAppDialog(CreateToolDialog)
  const createTrigger = useAppDialog(CreateTriggerDialog)
  const tool = {
    key: 'new-tool',
    label: 'Tool',
    icon: <Wrench className="size-4" />,
    onSelect: () => createTool.open({app: host}),
  }
  const trigger = {
    key: 'new-trigger',
    label: 'Trigger',
    icon: <Zap className="size-4" />,
    onSelect: () => createTrigger.open({host}),
  }
  return (
    <>
      <DocumentCreateButton
        onCreate={() => {}}
        onImport={() => {}}
        options={first === 'trigger' ? [trigger, tool] : [tool, trigger]}
      />
      {createTool.content}
      {createTrigger.content}
    </>
  )
}
