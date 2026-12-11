import {useAppContext} from '@/app-context'
import {CommentBox, renderDesktopInlineEditor, triggerCommentDraftFocus} from '@/components/commenting'
import {useCopyReferenceUrl} from '@/components/copy-reference-url'
import {DesktopDocumentCreateButton, useCreateDocumentMenuItem} from '@/components/create-doc-button'
import {useDeleteDialog} from '@/components/delete-dialog'
import {DesktopDraftActionsProvider} from '@/components/desktop-draft-actions-provider'
import {DesktopDraftBreadcrumbProvider} from '@/components/desktop-draft-breadcrumb-provider'
import {DesktopQueryBlockDraftSlot} from '@/components/desktop-query-block-draft-slot'
import {DesktopDocumentActionsProvider} from '@/components/document-actions-provider'
import {EditNavHeaderPane} from '@/components/edit-nav-header-pane'
import {useEditProfileDialog} from '@/components/edit-profile-dialog'
import {EditingDocToolsRight, useDesktopToolbarCallbacks} from '@/components/editing-toolbar'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {
  inspectChildDeletions,
  validateConfirmedChildDeletions,
  type ConfirmChildDeletionInput,
  type ConfirmedChildDeletion,
} from '@shm/shared/utils/confirmed-child-deletion'
import {getDraftOverridesAfterPublish, hasDraftCards} from '@shm/shared/utils/document-changes'
import {getDocumentReferenceLinks} from '@shm/shared/utils/document-card-cleanup'
import {appResourceKind} from '@shm/ui/apps/tabs'
// import {InlineNewDocumentCard} from '@/components/inline-new-document-card'
import {useFollowProfileIntent} from '@/components/desktop-intents'
import {DocumentDestinationDialog} from '@/components/document-destination-dialog'
import {JoinButton} from '@/components/join-button'
import {usePublishSite} from '@/components/publish-site'
import {SearchInput} from '@/components/search-input'
import {SpaceHeaderTools} from '@/components/titlebar-common'
import {WorldBuilderDialog} from '@/components/world-builder-dialog'
import {domainResolver, grpcClient} from '@/grpc-client'
import {roleCanWrite, useSelectedAccountCapability} from '@/models/access-control'
import {useDraft} from '@/models/accounts'
import {useMyAccountIds} from '@/models/daemon'
import {
  resolveDraftWriteAnchors,
  // useChildDrafts,
  useMoveDocument,
  usePublishResource,
} from '@/models/documents'
import {useExistingDraft} from '@/models/drafts'
import {useGatewayUrl, useGatewayUrlStream} from '@/models/gateway-settings'
import {useHostSession} from '@/models/host'
import {usePushAfterAction} from '@/models/push-after-action'
import {useOpenUrl} from '@/open-url'
import {prefetchSeedSiteLinks} from '@/seed-site-links'
import {useSelectedAccount, useSelectedAccountId} from '@/selected-account'
import {reportTelemetry, telemetryKeyForId, TelemetryStage} from '@/telemetry'
import {client} from '@/trpc'
import {useHackyAuthorsSubscriptions} from '@/use-hacky-authors-subscriptions'
import {convertBlocksToMarkdown} from '@/utils/blocks-to-markdown'
import {getPublishedResourceIdForDraftRoute} from '@/utils/draft-route'
import {fileUpload} from '@/utils/file-upload'
import {areaForVisibility} from '@seed-hypermedia/client/areas'
import {setUploadArea} from '@shm/shared/upload-area'
import {useNavigate} from '@/utils/useNavigate'
import {useBroadcastWindowEvent, useListenAppEvent} from '@/utils/window-events'
import {
  DOCUMENT_ATTRIBUTE_DESCRIPTIONS,
  HMBlockNode,
  HMComment,
  HMDocument,
  HMDocumentInfo,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {DocumentEditor} from '@shm/editor/document-editor'
import {QuerySearchInputProvider} from '@shm/editor/query-search-context'
import {hmId, hostnameStripProtocol, unpackHmId, useUniversalAppContext, useUniversalClient} from '@shm/shared'
import {DocumentAttributeKind} from '@shm/shared/client/grpc-types'
import {CommentsProvider} from '@shm/shared/comments-service-provider'
import {DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import {hasQueryBlockTargetingSelf, hasSelfQueryBlockInEditorContent} from '@shm/shared/content'
import type {LinkExtensionOptions} from '@shm/shared/document-content-props'
import {canCreateChildDocuments} from '@shm/shared/document-utils'
import {useIsSiteOwner} from '@shm/shared/models/capabilities'
import {isDocumentCardCleanupJobActive} from '@shm/shared/models/document-card-cleanup-machine'
import {
  DiscardDraftInput,
  documentMachine,
  PublishInput,
  PushDocumentInput,
  RenameDocumentInput,
  RenameDocumentOutput,
  RenameDraftInput,
  WriteDraftInput,
  WriteDraftOutput,
} from '@shm/shared/models/document-machine'
import {useDocumentInspector} from '@shm/shared/models/document-machine-inspect'
import {useResource} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {draftBindingSchemaDrafts, draftSchemaDraft, splitLegacySchemaDraft} from '@shm/shared/models/schema-draft'
import {selectContext, useDocumentMachineRef, useOnDocumentRenamed} from '@shm/shared/models/use-document-machine'
import {QueryBlockDraftsProvider} from '@shm/shared/query-block-drafts-context'
import {getDraftIdFromDraftPathSegment, isPrivateDraftPathSegment} from '@shm/shared/utils/breadcrumbs'
import {collectChildDraftIds} from '@shm/shared/utils/child-draft-refs'
import {useCommentNavigation} from '@shm/shared/utils/comment-navigation'
import {displayHostname, hmIdToURL} from '@shm/shared/utils/entity-id-url'
import {useNavigationDispatch, useNavRoute} from '@shm/shared/utils/navigation'
import {entityQueryPathToHmIdPath} from '@shm/shared/utils/path-api'
import {isReservedLazyDraftId} from '@shm/shared/utils/reserved-draft-ids'
import {pageFrameStyles} from '@shm/ui/container'
import {createCopyLinkMenuItem} from '@shm/ui/copy-link-menu'
import {copyUrlToClipboardWithFeedback} from '@shm/ui/copy-to-clipboard'
import {createDocumentVersionsPanelRoute} from '@shm/ui/document-versions-panel'
import {Download, Trash, UploadCloud} from '@shm/ui/icons'
import {MenuItemType} from '@shm/ui/options-dropdown'
import {useMountedAgentProfileMenuItem} from '@shm/ui/agents/mounted-agent-menu'
import {ResourcePage} from '@shm/ui/resource-page-common'
import {createEmailSubscribersMenuItem} from '@shm/ui/site-email-subscribers'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {useAppDialog} from '@shm/ui/universal-dialog'
import type {AttributeAutocomplete, AttributeSuggestionKind} from '@shm/ui/value-editor'
import {useMutation, useQuery} from '@tanstack/react-query'
import {Copy, FileInput, Globe, History, Layers, LayoutList, Split} from 'lucide-react'
import {nanoid} from 'nanoid'
import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {fromPromise} from 'xstate'
import {DesktopShapeHomeHelper} from '../components/shape-home-helper'
import {DesktopSpaceOnboardingBlock} from '../components/space-onboarding-block'

const CLEANUP_LOG_PREFIX = '[Document embed cleanup]'

function isCleanupLoggingEnabled() {
  return Boolean((globalThis as any).__SEED_DOCUMENT_EMBED_CLEANUP_LOGS__)
}

function cleanupInfo(...args: unknown[]) {
  if (isCleanupLoggingEnabled()) console.info(...args)
}

function cleanupError(...args: unknown[]) {
  if (isCleanupLoggingEnabled()) console.error(...args)
}

/** Navigates to the new path after a successful published-document rename. */
function DocumentRenameNavigator({onRenamed}: {onRenamed: (payload: {oldId: string; newId: string}) => void}) {
  useOnDocumentRenamed(onRenamed)
  return null
}

async function deleteDraftsForCleanup(parentDraftId: string, childDraftIds: string[]) {
  const ids = Array.from(new Set(childDraftIds.filter((id) => id && id !== parentDraftId)))
  for (const id of ids) {
    try {
      await client.drafts.delete.mutate(id)
    } catch (error) {
      console.error('Failed to delete removed child draft:', id, error)
    }
  }
}

function summarizeEditorBlocksForCleanup(blocks: any[]) {
  const embedBlocks: Array<{id?: string; url?: string; view?: string; draftId?: string}> = []
  const topLevelBlockIds = blocks.map((block) => block?.id).filter(Boolean)
  const walk = (nodes: any[]) => {
    for (const block of nodes) {
      if (block?.type === 'embed') {
        embedBlocks.push({
          id: block.id,
          url: block.props?.url,
          view: block.props?.view,
          draftId: block.props?.draftId,
        })
      }
      if (Array.isArray(block?.children)) walk(block.children)
    }
  }
  walk(blocks)
  return {topLevelBlockIds, embedBlocks}
}

type DraftExternallyModifiedEvent = {
  type: 'draft_externally_modified'
  draftId: string
  source?: 'document-card-cleanup'
  cardBlockId?: string
  childDraftId?: string
  targetBlockId?: string
  maintenanceRevision?: number
  jobId?: string
  operation?: 'add' | 'remove' | 'rewrite' | 'add-cards'
  sourceDocumentId?: string
  targetDocumentId?: string
  deletedDocumentId?: string
  removedBlockIds?: string[]
  conflictedBlockIds?: string[]
  autoReload?: boolean
  previousContent?: HMBlockNode[]
  publishedDocument?: HMDocument
}

function DraftExternalModificationMachineLogger() {
  const actorRef = useDocumentMachineRef()

  useEffect(() => {
    const subscription = actorRef.on('maintenanceConflict', ({jobId, error}) => {
      void client.documentCardCleanup.reportConflict.mutate({jobId, error}).catch((reportError) => {
        cleanupError(`${CLEANUP_LOG_PREFIX} failed to persist live draft conflict`, {jobId, error: reportError})
      })
    })
    return () => subscription.unsubscribe()
  }, [actorRef])

  const handleDraftExternallyModified = useCallback(
    async (event: DraftExternallyModifiedEvent) => {
      const snapshot = actorRef.getSnapshot()
      const context = selectContext(snapshot)
      cleanupInfo(`${CLEANUP_LOG_PREFIX} renderer draft_externally_modified received by document machine`, {
        eventDraftId: event.draftId,
        currentDraftId: context.draftId,
        matchesCurrentDraft: !!context.draftId && context.draftId === event.draftId,
        source: event.source ?? null,
        deletedDocumentId: event.deletedDocumentId ?? null,
        removedBlockIds: event.removedBlockIds ?? null,
        autoReload: event.autoReload ?? false,
        documentId: context.documentId.id,
        machineState: snapshot.value,
        draftContentTopLevelBlockCount: Array.isArray(context.draftContent) ? context.draftContent.length : 0,
        hasChangedWhileSaving: context.hasChangedWhileSaving,
        draftCreated: context.draftCreated,
      })
      if (event.source !== 'document-card-cleanup' || event.draftId !== context.draftId) {
        actorRef.send({type: 'draft.externallyModified', draftId: event.draftId, source: event.source})
        return
      }

      let draft: Awaited<ReturnType<typeof client.drafts.get.query>> | null = null
      try {
        draft = await client.drafts.get.query(event.draftId)
      } catch (error) {
        cleanupError(`${CLEANUP_LOG_PREFIX} renderer failed to load externally modified draft`, {
          draftId: event.draftId,
          error,
        })
      }

      // A delayed fetch must not pair an old maintenance baseline with a newer draft.
      if (
        event.publishedDocument &&
        (!draft || [...draft.deps].sort().join('.') !== event.publishedDocument.version.split('.').sort().join('.'))
      ) {
        return
      }

      if (event.maintenanceRevision !== undefined && draft?.maintenanceRevision !== event.maintenanceRevision) return
      actorRef.send({
        type: 'draft.externallyModified',
        draftId: event.draftId,
        source: event.source,
        deletedDocumentId: event.deletedDocumentId,
        removedBlockIds: event.removedBlockIds,
        content: draft ? editorBlocksToHMBlockNodes(draft.content) : null,
        jobId: event.jobId,
        cardBlockId: event.cardBlockId,
        childDraftId: event.childDraftId,
        targetBlockId: event.targetBlockId,
        operation: event.operation,
        sourceDocumentId: event.sourceDocumentId,
        targetDocumentId: event.targetDocumentId,
        previousContent: event.previousContent,
        publishedDocument: event.publishedDocument,
        cursorPosition: draft?.cursorPosition ?? null,
        metadata: draft?.metadata ?? null,
        deps: draft?.deps ?? null,
        maintenanceRevision: draft?.maintenanceRevision ?? 0,
        removedChildDocumentIds: draft?.removedChildDocumentIds ?? null,
        removedChildDraftIds: draft?.removedChildDraftIds ?? null,
        mineTouchedIds: draft?.mineTouchedIds ?? null,
        baseBlocks: draft?.baseBlocks ?? null,
      })
    },
    [actorRef],
  )

  useListenAppEvent('draft_externally_modified', handleDraftExternallyModified)
  return null
}

export default function DesktopResourcePage() {
  const route = useNavRoute()
  const navigate = useNavigate()
  const replace = useNavigate('replace')

  // Only handle document-related routes
  const supportedKeys = [
    'document',
    'directory',
    'collaborators',
    'activity',
    'comments',
    'site-profile',
    'all-documents',
    'metadata',
    'schema',
  ]
  if (!supportedKeys.includes(route.key)) {
    throw new Error(`DesktopResourcePage: unsupported route ${route.key}`)
  }

  // @ts-expect-error - route.id exists on all supported route types
  const docId = route.id
  if (!docId) throw new Error('No document ID in route')

  const attributeAutocomplete = useMemo<AttributeAutocomplete>(() => {
    const kindToEditor = (kind: DocumentAttributeKind): AttributeSuggestionKind | null => {
      if (kind === DocumentAttributeKind.OBJECT) return 'object'
      if (kind === DocumentAttributeKind.STRING) return 'text'
      if (kind === DocumentAttributeKind.INT) return 'number'
      if (kind === DocumentAttributeKind.BOOL) return 'toggle'
      return null
    }
    return {
      async listNames({parentPath, prefix, pageToken, signal}) {
        const response = await grpcClient.documents.listDocumentAttributeNames(
          {
            account: docId.uid,
            parentPath,
            prefix,
            pageSize: 30,
            pageToken,
          },
          {signal},
        )
        return {
          items: response.names.map((item) => ({
            name: item.name,
            description: DOCUMENT_ATTRIBUTE_DESCRIPTIONS[[...parentPath, item.name].join('.')],
            kinds: item.kinds.flatMap((usage) => {
              const kind = kindToEditor(usage.kind)
              return kind
                ? [
                    {
                      kind,
                    },
                  ]
                : []
            }),
          })),
          nextPageToken: response.nextPageToken,
        }
      },
      async listValues({path, kind, prefix, pageToken, signal}) {
        const response = await grpcClient.documents.listDocumentAttributeValues(
          {
            path,
            kind: kind === 'text' ? DocumentAttributeKind.STRING : DocumentAttributeKind.INT,
            account: docId.uid,
            prefix,
            pageSize: 30,
            pageToken,
          },
          {signal},
        )
        return {
          items: response.values.flatMap((item) => {
            const value = item.value?.value
            if (value?.case !== 'stringValue' && value?.case !== 'intValue') return []
            if (value.case === 'intValue' && !Number.isSafeInteger(Number(value.value))) return []
            return [
              {
                value: value.case === 'intValue' ? Number(value.value) : value.value,
              },
            ]
          }),
          nextPageToken: response.nextPageToken,
        }
      },
    }
  }, [docId.uid])

  const dispatch = useNavigationDispatch()
  const existingDraft = useExistingDraft(route)
  const placeholderDraftId = getDraftIdFromDraftPathSegment(docId.path?.at(-1))
  const existingDraftRecord = existingDraft && typeof existingDraft === 'object' ? existingDraft : null
  const hasLocationOnlyDraft =
    !!existingDraftRecord && !!existingDraftRecord.locationUid && !existingDraftRecord.editUid
  const documentResourceId = getPublishedResourceIdForDraftRoute(docId, existingDraftRecord || existingDraft)
  const capabilityId =
    hasLocationOnlyDraft && existingDraftRecord?.locationUid
      ? hmId(existingDraftRecord.locationUid, {path: existingDraftRecord.locationPath})
      : placeholderDraftId
        ? hmId(docId.uid, {
            path: isPrivateDraftPathSegment(docId.path?.at(-1)) ? [] : (docId.path ?? []).slice(0, -1),
          })
        : docId

  const capability = useSelectedAccountCapability(capabilityId)
  const canEdit = roleCanWrite(capability?.role)
  const myAccountIds = useMyAccountIds()
  // Email subscribers is offered on the home document for the site owner.
  const {isSiteOwner} = useIsSiteOwner(docId.path?.length ? undefined : docId.uid)

  // Fetch draft content early so the editor can be initialized with draft blocks
  // instead of published blocks (avoids the flash + replaceBlocks race condition)
  const draftQuery = useDraft(existingDraft ? existingDraft.id : undefined)
  const draftData = existingDraft && draftQuery.data?.id === existingDraft.id ? draftQuery.data : undefined
  // Draft resolution is one-shot: do not hydrate an actor from stale cached
  // content while a maintenance-triggered refetch is restoring its new baseline.
  const existingDraftContent = draftQuery.isFetching ? undefined : draftData?.content

  // When another window writes to this draft (e.g. a child publish appended a
  // card embed via auto-link-parent), the editor's in-memory ProseMirror state
  // is stale. Show a persistent toast that the user can click to reload.
  const currentDraftId = existingDraft ? existingDraft.id : undefined
  const currentDraftIdRef = useRef(currentDraftId)
  currentDraftIdRef.current = currentDraftId

  // Auto-redirect when another window publishes this draft (so it gets a real
  // slug-based URL while we are still on the temporary `-${draftId}` URL).
  const docIdRef = useRef(docId)
  docIdRef.current = docId
  const replaceRoute = useNavigate('replace')
  const replaceRouteRef = useRef(replaceRoute)
  replaceRouteRef.current = replaceRoute
  const handleDocumentPathChanged = useCallback(
    (event: {type: 'document_path_changed'; oldId: string; newId: string}) => {
      if (docIdRef.current?.id !== event.oldId) return
      const newId = unpackHmId(event.newId)
      if (!newId) return
      replaceRouteRef.current({key: 'document', id: newId} as any)
    },
    [],
  )
  useListenAppEvent('document_path_changed', handleDocumentPathChanged)

  // When another window writes to this draft (e.g. an auto-link append),
  // the editor's in-memory ProseMirror state is stale. Show a persistent
  // toast that the user can click to reload the page.
  const handleDraftExternallyModified = useCallback((event: DraftExternallyModifiedEvent) => {
    const id = currentDraftIdRef.current
    cleanupInfo(`${CLEANUP_LOG_PREFIX} renderer draft_externally_modified received by page`, {
      eventDraftId: event.draftId,
      currentDraftId: id || null,
      matchesCurrentDraft: !!id && event.draftId === id,
      source: event.source ?? null,
      autoReload: event.autoReload ?? false,
      routeDocumentId: docIdRef.current.id,
    })
    if (!id || event.draftId !== id) return
    if (event.autoReload) {
      cleanupInfo(`${CLEANUP_LOG_PREFIX} renderer auto-reloading externally modified draft`, {
        draftId: event.draftId,
        source: event.source ?? null,
        routeDocumentId: docIdRef.current.id,
      })
      window.location.reload()
      return
    }
    if (event.source === 'document-card-cleanup') {
      const conflictCount = event.conflictedBlockIds?.length ?? 0
      if (conflictCount > 0) {
        toast.info(
          `Another author also edited ${conflictCount} ${
            conflictCount === 1 ? 'block' : 'blocks'
          } — your version was kept.`,
          {
            duration: 6000,
          },
        )
      }
      return
    }
    toast.message('This draft was updated in another window', {
      id: `draft-externally-modified-${id}`,
      duration: Infinity,
      action: {
        label: 'Reload page',
        onClick: () => window.location.reload(),
      },
    })
  }, [])
  useListenAppEvent('draft_externally_modified', handleDraftExternallyModified)

  // Developer tools: XState inspect callback + event store (when enabled)
  const experiments = useUniversalAppContext().experiments
  const machineDebug = !!experiments?.developerTools && !!experiments?.documentMachineDebug
  const {inspect, store: inspectStore} = useDocumentInspector(machineDebug)

  // Editor ref for draft saving — captured via onEditorReady callback
  const editorRef = useRef<any>(null)
  // Published document content (editor-block form); the content fallback when
  // no editor is mounted (e.g. saving an attributes-only draft from the
  // :metadata view) so we never clobber the body with an empty array.
  const lastPublishedContentRef = useRef<any>(null)
  const selectedAccountId = useSelectedAccountId()
  const selectedAccount = useSelectedAccount()
  const handleEditorReady = useCallback((editor: any) => {
    editorRef.current = editor
  }, [])

  // Link extension options for the paste handler. Platform-specific deps
  // must be injected here because `@shm/editor` can't import from the desktop app.
  const linkOpenUrl = useOpenUrl()
  const universalClient = useUniversalClient()
  const linkGwUrl = useGatewayUrlStream()
  const checkWebUrlMutation = useMutation({
    mutationFn: (url: string) => client.webImporting.checkWebUrl.mutate(url),
  })
  const linkExtensionOptions = useMemo<LinkExtensionOptions>(
    () => ({
      universalClient,
      domainResolver,
      gwUrl: linkGwUrl,
      openUrl: linkOpenUrl,
      checkWebUrl: checkWebUrlMutation.mutateAsync,
    }),
    [universalClient, linkGwUrl, linkOpenUrl, checkWebUrlMutation.mutateAsync],
  )

  // Image block's URL submit. Fetch the external image and upload it to IPFS.
  // The tRPC procedure lives in app-web-importing.ts. Bind it once and pass via
  // a wrapped DocumentEditor so resource-page-common doesn't know about desktop-specific tRPC.
  const importWebFile = useCallback((url: string) => client.webImporting.importWebFile.mutate(url), [])
  const DocumentEditorWithImport = useMemo(
    () =>
      function DocumentEditorWithImport(props: React.ComponentProps<typeof DocumentEditor>) {
        return <DocumentEditor {...props} importWebFile={importWebFile as any} />
      },
    [importWebFile],
  )

  // Publish mutation (ref-based so the fromPromise actor can access it).
  // After publish completes, if the user was viewing a pinned (old) version,
  // navigate them to the new merged version so they see the published result
  // rather than remaining on the outdated pinned URL.
  const publishResource = usePublishResource(documentResourceId, {
    onSuccess: (result) => {
      const currentId = (route as any).id as UnpackedHypermediaId | undefined
      if (!currentId) return
      // Only rewrite the route when we were viewing a pinned version, or when
      // the published version differs from the pinned one. Clearing it is
      // safer than setting result.version because the user ends up on
      // "latest" and future publishes won't re-pin them.
      if (currentId.version) {
        // console.log('[DesktopResource] post-publish navigate → latest (was pinned)', {
        //   was: currentId.version,
        //   now: result.version,
        // })
        replace({
          ...(route as any),
          id: {...currentId, version: null},
        } as any)
      }
    },
  })
  const publishResourceRef = useRef(publishResource)
  publishResourceRef.current = publishResource

  // Push-on-publish: ref keeps the fromPromise actor stable across renders
  // while always reading the latest hook value when it fires.
  const pushAfterAction = usePushAfterAction()
  const pushAfterActionRef = useRef(pushAfterAction)
  pushAfterActionRef.current = pushAfterAction

  // Create writeDraft actor that reads content from the captured editor ref.
  // Account ID flows through machine context → actor input (no closure deps).
  const writeDraftActor = useMemo(
    () =>
      fromPromise<WriteDraftOutput, WriteDraftInput>(async ({input}) => {
        const editor = editorRef.current
        const draftId = input.draftId || nanoid(10)
        const existingDraft = input.draftId ? await client.drafts.get.query(input.draftId) : null
        // When no editor is mounted (e.g. an attributes-only edit from the
        // :metadata view), preserve the draft's existing content or the
        // published document's blocks — writing [] would publish the body as a
        // full delete.
        const content =
          input.contentOverride ??
          (editor ? editor.topLevelBlocks : existingDraft?.content ?? lastPublishedContentRef.current ?? [])
        const cursorPosition = editor?._tiptapEditor?.view?.state?.selection?.$anchor?.pos ?? undefined
        const contentSummary = summarizeEditorBlocksForCleanup(content)
        cleanupInfo(`${CLEANUP_LOG_PREFIX} renderer writeDraft actor reading editor content`, {
          draftId,
          inputDraftId: input.draftId,
          hasEditor: !!editor,
          topLevelBlockCount: content.length,
          cursorPosition,
          signingAccountId: input.signingAccountId,
          ...contentSummary,
        })
        // console.log('[writeDraft] saving:', {
        //   draftId,
        //   blocksCount: content.length,
        //   cursorPosition,
        //   signingAccountId: input.signingAccountId,
        //   hasEditor: !!editor,
        // })
        const currentPath = docIdRef.current.path ?? []
        const routeDraftId = getDraftIdFromDraftPathSegment(currentPath.at(-1))
        const isReservedRouteDraft = !!routeDraftId && routeDraftId === draftId && !existingDraft
        const isReservedPrivateDraft = isReservedRouteDraft && isPrivateDraftPathSegment(currentPath.at(-1))
        const isReservedPublicDraft = isReservedRouteDraft && !isReservedPrivateDraft
        const defaultAnchors = {
          locationUid: isReservedRouteDraft ? docIdRef.current.uid : input.locationUid || undefined,
          locationPath: isReservedPublicDraft ? currentPath.slice(0, -1) : input.locationPath,
          editUid: isReservedPublicDraft ? undefined : input.editUid || undefined,
          editPath: isReservedRouteDraft ? (isReservedPrivateDraft ? currentPath : []) : input.editPath,
        }
        const draftVisibility = existingDraft?.visibility ?? (isReservedPrivateDraft ? 'PRIVATE' : 'DEFAULT')
        const anchors = resolveDraftWriteAnchors(existingDraft, {
          locationUid: defaultAnchors.locationUid,
          locationPath: defaultAnchors.locationPath,
          editUid: defaultAnchors.editUid,
          editPath: defaultAnchors.editPath,
        })
        const result = await client.drafts.write.mutate({
          id: draftId,
          // Merge over the stored metadata rather than replacing it. The
          // session overlay (input.metadata) can be empty before draft.resolved
          // populates it (e.g. a home draft pre-written with metadata values by
          // the create space form), and a full replace would wipe those
          // fields on the first autosave.
          // The working schema is saved beside the metadata; an older draft's metadata copy is dropped.
          metadata: splitLegacySchemaDraft({...existingDraft?.metadata, ...input.metadata}).metadata,
          // The machine's working schemas are authoritative: null means cleared. Only an absent field
          // (a caller that does not carry them) keeps what the draft already had.
          schemaDraft:
            input.schemaDraft === undefined
              ? draftSchemaDraft(existingDraft) ?? undefined
              : input.schemaDraft ?? undefined,
          bindingSchemaDrafts:
            input.bindingSchemaDrafts === undefined
              ? draftBindingSchemaDrafts(existingDraft) ?? undefined
              : input.bindingSchemaDrafts ?? undefined,
          signingAccount: input.signingAccountId || undefined,
          content,
          cursorPosition,
          deps: input.deps,
          navigation: input.navigation,
          locationUid: anchors.locationUid,
          locationPath: anchors.locationPath,
          editUid: anchors.editUid,
          editPath: anchors.editPath,
          visibility: draftVisibility,
          mineTouchedIds: input.mineTouchedIds.length ? input.mineTouchedIds : undefined,
          maintenanceRevision: input.maintenanceRevision ?? 0,
          removedChildDocumentIds: input.removedChildDocumentIds,
          removedChildDraftIds: input.removedChildDraftIds,
          baseBlocks: input.baseBlocks ?? undefined,
          publishPath: input.publishPath ?? undefined,
        })
        invalidateQueries([queryKeys.DRAFT, result.id])
        invalidateQueries([queryKeys.DRAFTS_LIST])
        invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
        cleanupInfo(`${CLEANUP_LOG_PREFIX} renderer writeDraft actor saved draft`, {
          draftId: result.id,
          inputDraftId: input.draftId,
          wroteTopLevelBlockCount: content.length,
          wroteEmbedBlocks: contentSummary.embedBlocks,
        })
        // console.log('[writeDraft] saved successfully:', {draftId: result.id})
        return {...result, content, cursorPosition}
      }),
    [],
  )

  // Create publishDocument actor that uses the stored publish mutation ref.
  // Account UID flows through machine context → actor input (no closure deps).
  const broadcastWindowEvent = useBroadcastWindowEvent()
  const broadcastWindowEventRef = useRef(broadcastWindowEvent)
  broadcastWindowEventRef.current = broadcastWindowEvent
  const handleDocumentRenamed = useCallback(({oldId, newId}: {oldId: string; newId: string}) => {
    const newDocId = unpackHmId(newId)
    if (!newDocId) return
    replaceRouteRef.current({key: 'document', id: newDocId} as any)
    broadcastWindowEventRef.current({type: 'document_path_changed', oldId, newId})
  }, [])
  const publishDocumentActor = useMemo(
    () =>
      fromPromise<any, PublishInput>(async ({input}) => {
        const draftData = await client.drafts.get.query(input.draftId)
        if (!draftData) throw new Error('Draft not found: ' + input.draftId)

        if (input.confirmedChildDeletions?.length) {
          await validateConfirmedChildDeletions(universalClient, {
            parentId: input.documentId,
            content: editorBlocksToHMBlockNodes(draftData.content || []),
            confirmations: input.confirmedChildDeletions,
          }).catch((error) => {
            if (!(error instanceof Error) || !error.message.includes('unresolved external reference')) throw error
            console.warn('Child deletion requires manual reference review after publication', error)
          })
        }
        // The actual destination (slug rename for inline first-publish, plus
        // any explicit pathOverride from the publish popover) is resolved
        // inside `usePublishResource` so both the unified-editor flow and the
        // legacy draft-route flow share the same logic. We just hand it the
        // raw route id.
        const pendingDeletionJobs: string[] = []
        for (const confirmation of input.confirmedChildDeletions || []) {
          const queued = await client.documentCardCleanup.enqueue
            .mutate({
              operation: 'delete-child',
              sourceDocumentId: confirmation.childId.id,
              parentDocumentId: input.documentId.id,
              approvedSubtree: confirmation.documents,
              authorizingParentVersion: 'pending-publication',
              awaitingPrimary: {documentId: input.documentId.id, expectedType: 'document'},
              signingAccountUid: input.publishAccountUid || '',
              capabilityId: capability?.role === 'owner' ? undefined : capability?.id,
            })
            .catch((error) => {
              console.error('Parent published, but confirmed deletion could not be queued', error)
              toast.error(
                'Parent published. Confirmed child deletions need manual review because maintenance could not be saved.',
              )
            })
          if (queued?.jobId) pendingDeletionJobs.push(queued.jobId)
        }
        const result = await publishResourceRef.current.mutateAsync({
          draft: draftData,
          destinationId: input.documentId,
          accountId: input.publishAccountUid || '',
          pathOverride: input.pathOverride,
        })

        const oldRouteId = input.documentId
        const newRouteId = hmId(result.account, {
          path: entityQueryPathToHmIdPath(result.path),
        })
        for (const jobId of pendingDeletionJobs)
          await client.documentCardCleanup.release
            .mutate({jobId, authorizingParentVersion: result.version})
            .catch(console.error)
        const pathChanged = oldRouteId.id !== newRouteId.id

        // If the URL changed (first publish from `-${draftId}` → real slug),
        // navigate this window to the new URL and broadcast the change so any
        // other window stuck on the old draft URL can react.
        if (pathChanged) {
          replaceRouteRef.current({key: 'document', id: newRouteId})
          broadcastWindowEventRef.current({
            type: 'document_path_changed',
            oldId: oldRouteId.id,
            newId: newRouteId.id,
          })
        }

        await deleteDraftsForCleanup(input.draftId, input.deletedChildDraftIds)
        let keptDraftContent: HMBlockNode[] | undefined
        const draftContentNodes = editorBlocksToHMBlockNodes(draftData.content || [])
        let overrides: ReturnType<typeof getDraftOverridesAfterPublish> = null
        if (hasDraftCards(draftContentNodes)) {
          // Draft cards (and their subtrees) were left out of the publish: keep
          // the parent draft, rebased onto the version just published, until the
          // remaining children ship.
          let publishedContent = result.content
          if (!publishedContent && result.version) {
            const resource = await universalClient.request('Resource', {...input.documentId, version: result.version})
            if (resource.type === 'document') publishedContent = resource.document.content
          }
          overrides = getDraftOverridesAfterPublish(draftContentNodes, {
            version: result.version,
            content: publishedContent,
          })
        }
        if (overrides) {
          // Spread the stored draft so location/edit fields, maintenanceRevision
          // and every overlay not explicitly reset survive the write.
          await client.drafts.write.mutate({
            ...draftData,
            ...overrides,
            signingAccount: input.publishAccountUid || undefined,
          })
          keptDraftContent = draftContentNodes
        } else {
          await client.drafts.delete.mutate(input.draftId)
        }
        invalidateQueries([queryKeys.DRAFT, input.draftId])
        invalidateQueries([queryKeys.DRAFTS_LIST])
        invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
        return keptDraftContent ? {...result, keptDraftContent} : result
      }),
    [],
  )

  const discardDraftActor = useMemo(
    () =>
      fromPromise<void, DiscardDraftInput>(async ({input}) => {
        await deleteDraftsForCleanup(input.draftId, input.deletedChildDraftIds)
        await client.drafts.delete.mutate(input.draftId)
        invalidateQueries([queryKeys.DRAFT, input.draftId])
        invalidateQueries([queryKeys.DRAFTS_LIST])
        invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
      }),
    [],
  )

  // Create pushDocument actor — spawned fire-and-forget after publish succeeds.
  // Delegates to the shared usePushAfterAction helper (same flow used for
  // comment publishing and copy-link), which handles the setting gate, toast,
  // and errors.
  const pushDocumentActor = useMemo(
    () =>
      fromPromise<void, PushDocumentInput>(async ({input}) => {
        const doc = input.publishedDocument
        if (!doc?.account || !doc?.version) return
        const pushId = hmId(doc.account, {
          path: entityQueryPathToHmIdPath(doc.path),
          version: doc.version,
        })
        pushAfterActionRef.current({id: pushId, trigger: 'publish'})
      }),
    [],
  )

  // Rename actors: published docs relocate via the move mutation, unpublished
  // drafts persist the rename path onto the draft record.
  const moveDocument = useMoveDocument()
  const moveDocumentRef = useRef(moveDocument)
  moveDocumentRef.current = moveDocument

  const renameDocumentActor = useMemo(
    () =>
      fromPromise<RenameDocumentOutput, RenameDocumentInput>(async ({input}) => {
        const to = hmId(input.from.uid, {path: input.path})
        if (!input.signingAccountUid) throw new Error('No signing account available for rename')
        await moveDocumentRef.current.mutateAsync({
          from: input.from,
          to,
          signingAccountId: input.signingAccountUid,
        })
        return {to}
      }),
    [],
  )

  const renameDraftActor = useMemo(
    () =>
      fromPromise<{path: string[]}, RenameDraftInput>(async ({input}) => {
        const draft = await client.drafts.get.query(input.draftId)
        if (!draft) throw new Error(`Draft ${input.draftId} not found`)
        await client.drafts.write.mutate({
          ...draft,
          id: draft.id,
          locationUid: draft.locationUid,
          locationPath: draft.locationPath,
          editUid: draft.editUid,
          editPath: draft.editPath,
          metadata: draft.metadata || {},
          content: draft.content,
          deps: draft.deps || [],
          navigation: draft.navigation,
          visibility: draft.visibility,
          cursorPosition: draft.cursorPosition,
          mineTouchedIds: draft.mineTouchedIds,
          removedChildDocumentIds: draft.removedChildDocumentIds,
          removedChildDraftIds: draft.removedChildDraftIds,
          baseBlocks: draft.baseBlocks,
          publishPath: input.path,
        })
        invalidateQueries([queryKeys.DRAFT, input.draftId])
        invalidateQueries([queryKeys.DRAFTS_LIST])
        invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
        return {path: input.path}
      }),
    [],
  )

  // Provide actors to the document machine
  const machine = useMemo(
    () =>
      documentMachine.provide({
        actors: {
          inspectChildDeletions: fromPromise<ConfirmedChildDeletion[], ConfirmChildDeletionInput>(async ({input}) =>
            inspectChildDeletions(universalClient, input),
          ),
          writeDraft: writeDraftActor,
          publishDocument: publishDocumentActor,
          discardDraft: discardDraftActor,
          renameDocument: renameDocumentActor,
          renameDraft: renameDraftActor,
          pushDocument: pushDocumentActor,
        },
      }),
    [
      writeDraftActor,
      publishDocumentActor,
      discardDraftActor,
      renameDocumentActor,
      renameDraftActor,
      pushDocumentActor,
    ],
  )

  // Get site URL for publication actions
  const siteHomeResource = useResource(hmId(docId.uid), {subscribed: true})
  const siteUrl =
    siteHomeResource.data?.type === 'document' ? siteHomeResource.data.document?.metadata?.siteUrl : undefined

  // Publishing / unpublishing
  const gwUrl = useGatewayUrl().data || DEFAULT_GATEWAY_URL
  const publishSite = usePublishSite()
  const pendingDomain = useHostSession().pendingDomains?.find((pending) => pending.siteUid === docId.uid)
  const [copyGatewayContent, onCopyGateway] = useCopyReferenceUrl(gwUrl)
  const [copySiteUrlContent, onCopySiteUrl] = useCopyReferenceUrl(
    siteUrl || gwUrl,
    siteUrl ? hmId(docId.uid) : undefined,
  )

  // Hooks for options dropdown
  const resource = useResource(documentResourceId)
  const doc = resource.data?.type === 'document' ? resource.data.document : undefined
  // Look up linked Seed sites as soon as the document loads, so clicking a link never waits.
  useEffect(() => {
    if (doc?.content) prefetchSeedSiteLinks(getDocumentReferenceLinks(doc.content))
  }, [doc?.content])

  // Files uploaded while editing go into the document's area: the private
  // area for a private document, the default area otherwise.
  const uploadSpace = existingDraftRecord?.locationUid || docId.uid
  const uploadPrivate =
    doc?.visibility === 'PRIVATE' ||
    draftData?.visibility === 'PRIVATE' ||
    isPrivateDraftPathSegment(docId.path?.at(-1))
  useEffect(() => {
    setUploadArea(areaForVisibility(uploadSpace, uploadPrivate ? 'Private' : undefined))
    return () => setUploadArea(null)
  }, [uploadSpace, uploadPrivate])
  lastPublishedContentRef.current = useMemo(
    () => (doc?.content ? hmBlocksToEditorContent(doc.content, {childrenType: 'Group'}) : null),
    [doc],
  )
  const docIsInMyAccount = myAccountIds.data?.includes(docId.uid)

  const shapeHomeState = useQuery({
    queryKey: ['trpc.shapeHome.getState'],
    queryFn: () => client.shapeHome.getState.query(),
  })
  const shapeHomeRecord = shapeHomeState.data?.sites[docId.uid]
  const showShapeHomeHelper =
    canEdit &&
    !docId.path?.length &&
    (!!shapeHomeState.data?.needsShaping.includes(docId.uid) || shapeHomeRecord?.status === 'adding')
  // A new space's home stays a draft until its first publish. Until then it offers how to start.
  const homeUnpublished = resource.isFetched && !doc?.version

  // Key off the route's docId rather than the resolved doc.{account,path,version}
  // so this stamp matches what useNavigate/navigation-container emit for
  // renderer.link_click. Using doc.version would produce a versioned key
  // (hm://acc/path?v=bafy...) that diverges from link_click's usually-versionless
  // key, splitting a single click->paint flow into two single-checkpoint traces.
  const renderedTelemetryKeys = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!doc) return
    const key = telemetryKeyForId(docId)
    if (!key || renderedTelemetryKeys.current.has(key)) return
    renderedTelemetryKeys.current.add(key)
    reportTelemetry(key, TelemetryStage.ComponentRendered)
  }, [doc, docId])

  // Tracks drafts created from query blocks so the corresponding inline draft card can focus its title.
  const [lastCreatedDraftId, setLastCreatedDraftId] = useState<string | null>(null)
  const canCreateChildDocs = !!doc?.version && canCreateChildDocuments(doc?.visibility, draftData?.visibility)
  // Detect a self-referential query block on the current page so inline child
  // drafts surface through the query-block slots instead of an appended card.
  // Checks both the published doc content and the parent's draft editor
  // content so a query block added in an unpublished draft also applies.
  const hasSelfQuery = useMemo(() => {
    const parentPath = docId.path || null
    if (existingDraftContent && hasSelfQueryBlockInEditorContent(existingDraftContent, docId.uid, parentPath)) {
      return true
    }
    if (doc?.content && hasQueryBlockTargetingSelf(doc.content, docId.uid, parentPath)) {
      return true
    }
    return false
  }, [doc?.content, existingDraftContent, docId.uid, docId.path])
  // Stable accessor for the live editor so the New toolbar can append a draft
  // card embed through the mounted editor (autosave persists it).
  const getEditor = useCallback(() => editorRef.current, [])
  // The file browser's plus menu opens dialogs (Create Agent) whose content mounts here.
  const {menuItem: fileBrowserCreateMenuItem, content: fileBrowserCreateContent} = useCreateDocumentMenuItem({
    locationId: hmId(docId.uid),
  })
  const cleanupSnapshot = useQuery({
    queryKey: ['trpc.documentCardCleanup.getSnapshot'],
    queryFn: () => client.documentCardCleanup.getSnapshot.query(),
    refetchInterval: 1_000,
  })
  const fileBrowserOnIncludeDocument = useCallback(
    async (document: HMDocumentInfo, context: import('@shm/ui/site-file-browser').IncludeDocumentContext) => {
      try {
        const result = await client.documentCardCleanup.enqueue.mutate({
          operation: 'add',
          parentDocumentId: context.parentId.id,
          targetDocumentId: document.id.id,
          signingAccountUid: context.signingAccountUid,
          capabilityId: context.capabilityId,
        })
        if (!result.enqueued && result.reason !== 'duplicate') throw new Error('Could not queue document inclusion')
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not include document')
        throw error
      }
    },
    [],
  )
  const fileBrowserGetIncludeDocumentState = useCallback(
    (document: HMDocumentInfo) => {
      const matchingJob = cleanupSnapshot.data?.jobs.find(
        (job) => job.operation === 'add' && job.target?.id === document.id.id,
      )
      return {
        disabled: false,
        pending: matchingJob ? isDocumentCardCleanupJobActive(matchingJob) : false,
        reason: matchingJob?.state === 'failedNeedsAttention' ? matchingJob.lastError : undefined,
      }
    },
    [cleanupSnapshot.data?.jobs],
  )

  // Bottom-of-doc "draft cards" — disabled while inline-draft UX is still
  // being settled. Restore by uncommenting these blocks, the related imports
  // above, and the `inlineCards={inlineCards}` prop on ResourcePage below.
  // const childDrafts = useChildDrafts(docId)
  //
  // // Detect self-referential query block — if present, drafts render inside query blocks
  // // and the bottom fallback is suppressed. We check both the published doc content
  // // and the parent's draft content so a query block added in an unpublished draft
  // // also suppresses the duplicate.
  // const hasSelfQuery = useMemo(() => {
  //   const parentPath = docId.path || null
  //   if (existingDraftContent && hasSelfQueryBlockInEditorContent(existingDraftContent, docId.uid, parentPath)) {
  //     return true
  //   }
  //   if (doc?.content && hasQueryBlockTargetingSelf(doc.content, docId.uid, parentPath)) {
  //     return true
  //   }
  //   return false
  // }, [doc?.content, existingDraftContent, docId.uid, docId.path])
  //
  // // Bottom fallback: drafts of the current doc when no query block on the page targets it
  // const inlineCards = useMemo(() => {
  //   if (!childDrafts.length || hasSelfQuery) return null
  //   return (
  //     <div className="mt-6 grid grid-cols-1 gap-4 px-4 sm:grid-cols-2 lg:grid-cols-3">
  //       {childDrafts.map((draft) => (
  //         <InlineNewDocumentCard key={draft.id} draft={draft} autoFocus={draft.id === lastCreatedDraftId} />
  //       ))}
  //     </div>
  //   )
  // }, [childDrafts, lastCreatedDraftId, hasSelfQuery])

  // Profile editing for site-profile pages
  const editProfileDialog = useEditProfileDialog()
  const isSiteProfile = route.key === 'site-profile'
  const profileAccountUid = isSiteProfile && route.key === 'site-profile' ? route.accountUid || docId.uid : null
  const isOwnProfile = isSiteProfile && !!profileAccountUid && !!myAccountIds.data?.includes(profileAccountUid)
  const onEditProfile = useMemo(() => {
    if (!isOwnProfile || !profileAccountUid) return undefined
    return () => editProfileDialog.open({accountUid: profileAccountUid})
  }, [isOwnProfile, profileAccountUid, editProfileDialog])

  const {exportDocument, openDirectory} = useAppContext()
  const deleteEntity = useDeleteDialog()
  const destinationDialog = useAppDialog(DocumentDestinationDialog, {className: 'w-full max-w-2xl'})
  const worldBuilderDialog = useAppDialog(WorldBuilderDialog, {className: 'w-full max-w-xl'})

  // A mounted agent's menu opens the profile the agent signs as.
  const agentProfileMenuItem = useMountedAgentProfileMenuItem(docId, doc?.metadata)

  const menuItems: MenuItemType[] = []

  if (agentProfileMenuItem) menuItems.push(agentProfileMenuItem)
  menuItems.push(
    createCopyLinkMenuItem({
      advanced: experiments?.advancedCopyLinkOptions,
      canonical: siteUrl
        ? {
            label: `Copy ${displayHostname(siteUrl)} Link`,
            copy: () => onCopySiteUrl(route),
          }
        : null,
      gateway: {
        label: `Copy ${displayHostname(gwUrl)} Link`,
        copy: () => onCopyGateway(route),
      },
      hypermedia: {
        copy: () => copyUrlToClipboardWithFeedback(hmIdToURL(docId), 'Hypermedia'),
      },
    }),
  )

  if (canEdit && selectedAccountId && docId.path?.length) {
    menuItems.push({
      key: 'move',
      label: 'Move',
      icon: <FileInput className="size-4" />,
      onClick: () => {
        const draftMoveId = currentDraftId || placeholderDraftId
        if (draftMoveId) {
          const fallbackParent = docId.path?.length ? hmId(docId.uid, {path: docId.path.slice(0, -1)}) : undefined
          destinationDialog.open({
            id: docId,
            mode: 'move',
            origin: draftData?.locationUid
              ? {parentDocumentId: hmId(draftData.locationUid, {path: draftData.locationPath ?? []})}
              : fallbackParent
                ? {parentDocumentId: fallbackParent}
                : undefined,
            draft: {draftId: draftMoveId, title: draftData?.metadata?.name, icon: draftData?.metadata?.icon},
          })
          return
        }
        destinationDialog.open({id: docId, mode: 'move'})
      },
    })
  }

  if (canEdit && docId.path?.length) {
    menuItems.push({
      key: 'duplicate',
      label: 'Duplicate document',
      icon: <Copy className="size-4" />,
      onClick: async () => {
        if (!doc) return
        try {
          const editorContent = hmBlocksToEditorContent(doc.content || [], {childrenType: 'Group'})
          const sourceName = doc.metadata?.name || 'Untitled'
          const copyName = `${sourceName} Copy`
          const draftId = nanoid(10)
          const parentPath = docId.path?.slice(0, -1) || []

          const draftEditPath = [...parentPath, `-${draftId}`]
          await client.drafts.write.mutate({
            id: draftId,
            locationUid: docId.uid,
            locationPath: parentPath,
            editUid: docId.uid,
            editPath: draftEditPath,
            metadata: {...doc.metadata, name: copyName},
            content: editorContent,
            deps: [],
            visibility: doc.visibility,
          })

          sessionStorage.setItem('duplicate-draft-focus', draftId)
          navigate({
            key: 'document',
            id: hmId(docId.uid, {path: draftEditPath}),
            panel: null,
          })
          toast.success(`Duplicated "${sourceName}"`)
        } catch (error) {
          console.error('Error duplicating document:', error)
          toast.error('Failed to duplicate document')
        }
      },
    })
  }

  menuItems.push({
    key: 'export',
    label: 'Export document',
    icon: <Download className="size-4" />,
    onClick: async () => {
      if (!doc) return
      const title = doc?.metadata.name || 'document'
      const blocks: HMBlockNode[] | undefined = doc?.content || undefined
      const editorBlocks = hmBlocksToEditorContent(blocks, {
        childrenType: 'Group',
      })
      const markdownWithFiles = await convertBlocksToMarkdown(editorBlocks, doc)
      const {markdownContent, mediaFiles} = markdownWithFiles
      exportDocument(title, markdownContent, mediaFiles)
        .then((res) => {
          toast.success(
            <div className="flex max-w-[700px] flex-col gap-1.5">
              <SizableText className="text-wrap break-all">
                Successfully exported document &quot;{title}&quot; to: <b>{`${res}`}</b>.
              </SizableText>
              <SizableText
                className="text-current underline"
                onClick={() => {
                  // @ts-expect-error
                  openDirectory(res)
                }}
              >
                Show directory
              </SizableText>
            </div>,
          )
        })
        .catch((err) => {
          toast.error(err)
        })
    },
  })

  if (selectedAccountId && docId.path?.length) {
    menuItems.push({
      key: 'republish',
      label: 'Republish',
      icon: <Split className="size-4" />,
      tooltip: 'Republish means creating an independent copy that you can modify and keeps the original attribution.',
      onClick: () => destinationDialog.open({id: docId, mode: 'republish'}),
    })
  }

  menuItems.push({
    key: 'versions',
    label: 'Versions history',
    icon: <History className="size-4" />,
    onClick: () => {
      replace({
        key: 'document',
        id: docId,
        panel: createDocumentVersionsPanelRoute(docId),
      })
    },
  })

  menuItems.push({
    key: 'directory',
    label: 'Sub documents',
    icon: <Layers className="size-4" />,
    onClick: () => navigate({key: 'directory', id: docId}),
  })

  menuItems.push({
    key: 'all-documents',
    label: 'All Documents',
    icon: <LayoutList className="size-4" />,
    onClick: () => navigate({key: 'all-documents', id: hmId(docId.uid)}),
  })

  // Experimental building blocks live behind the Hypermedia Schemas dev toggle
  // (Settings → Developers → Developer Tools).
  // They publish signed blobs, so they need a selected account.
  if (experiments?.hypermediaSchemas && selectedAccountId) {
    // The World Builder: scaffold a typed ontology (types + folders + starter
    // pages) under this document — the showcase for typed documents.
    if (canEdit) {
      menuItems.push({
        key: 'new-world',
        label: 'New World…',
        icon: <Globe className="size-4" />,
        onClick: () => worldBuilderDialog.open({parentId: docId}),
      })
    }
  }

  // Publish / Unpublish site options (only for home documents)
  if (!docId.path?.length && canEdit) {
    if (siteUrl) {
      const siteHost = hostnameStripProtocol(siteUrl)
      const gwHost = hostnameStripProtocol(gwUrl)
      if (siteHost.endsWith(gwHost) && !pendingDomain) {
        menuItems.push({
          key: 'publish-custom-domain',
          label: 'Publish Custom Domain',
          icon: <UploadCloud className="size-4" />,
          onClick: () => {
            publishSite.open({id: docId, step: 'seed-host-custom-domain'})
          },
        })
      }
    } else {
      menuItems.push({
        key: 'publish-site',
        label: 'Publish Space to Domain',
        icon: <UploadCloud className="size-4" />,
        onClick: () => {
          publishSite.open({id: docId})
        },
      })
    }
    if (isSiteOwner) {
      menuItems.push(createEmailSubscribersMenuItem({navigate, accountUid: docId.uid}))
    }
  }

  if (canEdit && docId.path?.length) {
    menuItems.push({
      key: 'delete',
      // A mounted agent's document is deleted as the agent (server side included).
      label:
        doc?.metadata.type === 'hm://hyper.media/agent'
          ? 'Delete Agent'
          : appResourceKind(doc?.metadata.type) === 'app'
            ? 'Delete App'
            : appResourceKind(doc?.metadata.type) === 'tool'
              ? 'Delete Tool'
              : appResourceKind(doc?.metadata.type) === 'trigger'
                ? 'Delete Trigger'
                : 'Delete Document',
      icon: <Trash className="size-4" />,
      variant: 'destructive',
      onClick: () => {
        deleteEntity.open({
          id: docId,
          onMoveChildren: () => destinationDialog.open({id: docId, mode: 'move-children'}),
          onSuccess: () => {
            dispatch({
              type: 'backplace',
              route: {
                key: 'document',
                id: hmId(docId.uid, {
                  path: docId.path?.slice(0, -1),
                }),
              } as any,
            })
          },
        })
      },
    })
  }

  const showPublishToolbar = route.key === 'document' || route.key === 'metadata'
  // An agent view (sessions, settings, …) is the agent, so Publish only appears once attributes or
  // content are dirty. An agent's base URL is its Home: its document, edited like any document.
  // Apps and tools publish from their own tabs, so a clean toolbar shows no Publish button.
  const isAgentPage = route.key === 'document' && (!!route.agentView || !!appResourceKind(doc?.metadata.type))

  // Walk the editor's blocks for embed blocks with a draftId.
  // Called at Publish click time so the popover always opens
  // when there are unresolved draft embeds
  const getUnpublishedChildCount = useCallback(() => {
    return collectChildDraftIds(editorRef.current?.topLevelBlocks ?? []).length
  }, [])

  const editingFloatingActions =
    canEdit && showPublishToolbar
      ? ({menuItems}: {menuItems: any[]}) => (
          <EditingDocToolsRight
            docId={docId}
            existingMenuItems={menuItems}
            getUnpublishedChildCount={getUnpublishedChildCount}
            beforePublish={
              <DesktopDocumentCreateButton
                locationId={docId}
                canCreateInline={canCreateChildDocs && (!existingDraft || !existingDraft.locationUid)}
                hasSelfQuery={hasSelfQuery}
                getEditor={getEditor}
                setLastCreatedDraftId={setLastCreatedDraftId}
                parentDraftId={existingDraft && typeof existingDraft === 'object' ? existingDraft.id : undefined}
                unpublished={!doc?.version}
              />
            }
            hidePublishWhenClean={isAgentPage}
          />
        )
      : undefined
  const {callbacks: draftVersionToolbarCallbacks, deleteDraftDialog: draftVersionDeleteDraftDialog} =
    useDesktopToolbarCallbacks(docId)

  const onAfterReply = useCallback(
    (_docId: UnpackedHypermediaId, comment: HMComment) => {
      triggerCommentDraftFocus(docId.id, comment.id)
    },
    [docId.id],
  )
  const {onReplyClick, onReplyCountClick} = useCommentNavigation({
    docId,
    route,
    navigate,
    replaceRoute: replace,
    onAfterReply,
  })
  const followIntent = useFollowProfileIntent(route.key === 'site-profile' ? route.accountUid || docId.uid : docId.uid)

  return (
    <div className={pageFrameStyles}>
      {fileBrowserCreateContent}
      <CommentsProvider
        useHackyAuthorsSubscriptions={useHackyAuthorsSubscriptions}
        onReplyClick={onReplyClick}
        onReplyCountClick={onReplyCountClick}
        renderInlineEditor={renderDesktopInlineEditor}
        showDeletedContent
        pushAfterCommentPublish={(targetDocId) => pushAfterAction({id: targetDocId, trigger: 'publish'})}
      >
        <DesktopDocumentActionsProvider>
          {/*
            Allow creating inline child drafts only when the current doc has a published version
          */}
          <DesktopDraftActionsProvider
            canCreateInlineDraft={canCreateChildDocs && (!existingDraft || !existingDraft.locationUid)}
          >
            <DesktopDraftBreadcrumbProvider>
              <QueryBlockDraftsProvider
                DraftSlot={DesktopQueryBlockDraftSlot}
                lastCreatedDraftId={lastCreatedDraftId}
                setLastCreatedDraftId={setLastCreatedDraftId}
              >
                <QuerySearchInputProvider value={SearchInput}>
                  <ResourcePage
                    docId={docId}
                    resourceId={documentResourceId}
                    canEdit={canEdit}
                    CommentEditor={CommentBox}
                    optionsMenuItems={menuItems}
                    onExtendSchema={(baseSchemaCid) =>
                      destinationDialog.open({id: docId, mode: 'extend-schema', extendSchema: {baseSchemaCid}})
                    }
                    onNewTypedDocument={(schemaUrl) =>
                      destinationDialog.open({id: docId, mode: 'new-typed-document', typed: {schemaUrl}})
                    }
                    onNewTypedCollection={(schemaUrl) =>
                      destinationDialog.open({id: docId, mode: 'new-typed-collection', typed: {schemaUrl}})
                    }
                    fileBrowserCreateMenuItem={fileBrowserCreateMenuItem}
                    fileBrowserOnIncludeDocument={fileBrowserOnIncludeDocument}
                    fileBrowserGetIncludeDocumentState={fileBrowserGetIncludeDocumentState}
                    existingDraft={existingDraft}
                    reservedDraftId={
                      placeholderDraftId &&
                      !existingDraftRecord &&
                      (existingDraft === false || isReservedLazyDraftId(placeholderDraftId))
                        ? placeholderDraftId
                        : null
                    }
                    existingDraftVisibility={draftData?.visibility}
                    existingDraftContent={existingDraftContent}
                    existingDraftCursorPosition={draftData?.cursorPosition}
                    existingDraftMaintenanceRevision={draftData?.maintenanceRevision}
                    existingDraftRemovedChildDocumentIds={draftData?.removedChildDocumentIds}
                    existingDraftRemovedChildDraftIds={draftData?.removedChildDraftIds}
                    existingDraftMineTouchedIds={draftData?.mineTouchedIds}
                    existingDraftBaseBlocks={draftData?.baseBlocks}
                    existingDraftPublishPath={draftData?.publishPath}
                    existingDraftSchemaDraft={draftSchemaDraft(draftData) ?? undefined}
                    existingDraftBindingSchemaDrafts={draftBindingSchemaDrafts(draftData) ?? undefined}
                    existingDraftDeps={draftData?.deps}
                    draftVersionOnDiscardConfirm={draftVersionToolbarCallbacks.onDiscardConfirm}
                    rightActions={
                      <>
                        <SpaceHeaderTools />
                        <JoinButton siteUid={docId.uid} />
                      </>
                    }
                    onEditProfile={onEditProfile}
                    onFollowClick={followIntent.follow}
                    inspect={inspect}
                    inspectStore={inspectStore}
                    DocumentContentComponent={DocumentEditorWithImport}
                    machine={machine}
                    onEditorReady={handleEditorReady}
                    machineExtras={
                      <>
                        <DraftExternalModificationMachineLogger />
                        <DocumentRenameNavigator onRenamed={handleDocumentRenamed} />
                      </>
                    }
                    editingFloatingActions={editingFloatingActions}
                    signingAccountId={selectedAccountId || undefined}
                    publishAccountUid={selectedAccount?.id?.uid || undefined}
                    perspectiveAccountUid={selectedAccountId}
                    linkExtensionOptions={linkExtensionOptions}
                    attributeAutocomplete={attributeAutocomplete}
                    fileUpload={fileUpload}
                    editNavPane={<EditNavHeaderPane homeId={hmId(docId.uid)} />}
                    contentTopInsert={
                      canEdit && !docId.path?.length ? (
                        <>
                          <DesktopSpaceOnboardingBlock
                            uid={docId.uid}
                            homeUnpublished={homeUnpublished}
                            getEditor={getEditor}
                          />
                          {showShapeHomeHelper && !homeUnpublished ? (
                            <DesktopShapeHomeHelper uid={docId.uid} record={shapeHomeRecord} />
                          ) : null}
                        </>
                      ) : null
                    }
                  />
                  {draftVersionDeleteDraftDialog.content}
                </QuerySearchInputProvider>
              </QueryBlockDraftsProvider>
            </DesktopDraftBreadcrumbProvider>
          </DesktopDraftActionsProvider>
        </DesktopDocumentActionsProvider>
      </CommentsProvider>
      {copyGatewayContent}
      {copySiteUrlContent}
      {deleteEntity.content}
      {destinationDialog.content}
      {worldBuilderDialog.content}
      {editProfileDialog.content}
      {publishSite.content}
      {followIntent.content}
    </div>
  )
}
