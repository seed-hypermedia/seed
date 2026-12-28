import {executePublication, type PublicationOutcome} from '@seed-hypermedia/client/publication'
import {preflightPublicationPlacement} from '@shm/shared/utils/publication-maintenance'
import {
  inspectChildDeletions,
  validateConfirmedChildDeletions,
  type ConfirmChildDeletionInput,
  type ConfirmedChildDeletion,
} from '@shm/shared/utils/confirmed-child-deletion'
import {toast} from '@shm/ui/toast'
/**
 * Web-side actor implementations for the document state machine.
 *
 * The shared `documentMachine` delegates three side-effects to host-provided actors:
 *   - `writeDraft`     — persist a draft (web: IndexedDB)
 *   - `publishDocument` — diff editor blocks vs baseline and submit a signed change
 *   - `pushDocument`    — push to other servers after publish (web: no-op in V1)
 *
 * `createWebDocumentMachine` builds a `documentMachine.provide({actors})` instance,
 * closing over the host's editor accessor + universal client + signer factory.
 */

import {
  createHomeGenesisChange,
  createVersionRef,
  followToDocument,
  signDocumentChange,
  type SeedClient,
} from '@seed-hypermedia/client'
import type {EditorBlock} from '@seed-hypermedia/client/editor-types'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import type {
  HMBlockNode,
  HMDocument,
  HMMetadata,
  HMResourceVisibility,
  HMSigner,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {ResourceVisibility} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import {freezeSchemaDraft} from '@shm/ui/schema/schema-document'
import {
  documentMachine,
  retargetQueryBlockIncludesForPublish,
  type DiscardDraftInput,
  type EditorAccessor,
  type PublishInput,
  type PushDocumentInput,
  type RenameDocumentInput,
  type RenameDocumentOutput,
  type RenameDraftInput,
  type WriteDraftInput,
  type WriteDraftOutput,
} from '@shm/shared/models/document-machine'
import {invalidateAfterPublish} from '@shm/shared/models/post-publish-cache'
import {invalidateQueries, queryClient, refetchQueriesByKey} from '@shm/shared/models/query-client'
import {draftBindingSchemaDrafts, draftSchemaDraft, splitLegacySchemaDraft} from '@shm/shared/models/schema-draft'
import {queryKeys} from '@shm/shared/models/query-keys'
import {queryDirectory} from '@shm/shared/models/queries'
import type {UniversalClient} from '@shm/shared/universal-client'
import {
  compareBlocksWithMap,
  removeDraftCardsFromEditorBlocks,
  getDraftOverridesAfterPublish,
  createBlocksMap,
  documentChangesToPlain,
  expandObjectRemovals,
  extractDeletes,
  getDocAttributeChanges,
} from '@shm/shared/utils/document-changes'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {getNavigationChanges} from '@shm/shared/utils/navigation-changes'
import {hmIdPathToEntityQueryPath} from '@shm/shared/utils/path-api'
import {computeInlineDraftPublishPath} from '@shm/shared/utils/publish-paths'
import {nanoid} from 'nanoid'
import {fromPromise} from 'xstate'

import {enqueueWebDocumentCardCleanup, releaseWebDocumentCardCleanup} from './web-document-card-cleanup'
import {
  deleteWebDocDraft,
  getWebDocDraft,
  listWebDocDraftsForDoc,
  putWebDocDraft,
  type WebDocDraft,
} from './web-draft-db'
import {getWebDraftPlaceholderId, isWebDraftPlaceholderPath, isWebPrivateDraftPlaceholderPath} from './web-draft-path'
import {moveWebDocuments} from '../web-move-document-dialog'
import {inviteWebDomainPublication} from '../models/domain-publishing'

/** @deprecated Use `EditorAccessor` from `@shm/shared/models/document-machine` instead. */
export type WebEditorAccessor = EditorAccessor

export interface CreateWebDocumentMachineDeps {
  /** Document this machine instance is bound to. */
  docId: UnpackedHypermediaId
  /** Returns the editor accessor (or null when the editor isn't mounted yet). */
  getEditor: () => EditorAccessor | null
  /** Universal client used for publish + refetch on the web. */
  client: UniversalClient
  /** Returns a signer for the given vault-delegated account UID. */
  getSigner: (accountUid: string) => HMSigner
  /** Capability CID granting write access; undefined for owner publishes. */
  getCapabilityCid: () => string | undefined
  /** Called after publish succeeds with the new document. */
  onPublishSuccess?: (newDocument: HMDocument) => void
}

/**
 * Build a documentMachine wired with web actors. Caller wraps result in
 * `<DocumentMachineProvider machine={machine} input={...}>`.
 */
export function createWebDocumentMachine(deps: CreateWebDocumentMachineDeps) {
  return documentMachine.provide({
    actors: {
      inspectChildDeletions: fromPromise<ConfirmedChildDeletion[], ConfirmChildDeletionInput>(async ({input}) =>
        inspectChildDeletions(deps.client, input),
      ),
      writeDraft: makeWriteDraftActor(deps),
      publishDocument: makePublishDocumentActor(deps),
      discardDraft: makeDiscardDraftActor(deps),
      renameDocument: makeRenameDocumentActor(deps),
      renameDraft: makeRenameDraftActor(deps),
      pushDocument: fromPromise<void, PushDocumentInput>(async () => {
        // V1: no-op. Future: post to a web push endpoint.
      }),
    },
  })
}

function makeRenameDocumentActor(deps: CreateWebDocumentMachineDeps) {
  return fromPromise<RenameDocumentOutput, RenameDocumentInput>(async ({input}) => {
    const to = hmId(input.from.uid, {path: input.path})
    if (!input.signingAccountUid) throw new Error('No signing account available for rename')
    const childDocuments = await queryClient.fetchQuery(queryDirectory(deps.client, input.from, 'AllDescendants'))
    await moveWebDocuments(deps.client, {
      from: input.from,
      to,
      childDocuments,
      signingAccountId: input.signingAccountUid,
      capabilityId: deps.getCapabilityCid(),
    })
    return {to}
  })
}

function makeRenameDraftActor(deps: CreateWebDocumentMachineDeps) {
  return fromPromise<{path: string[]}, RenameDraftInput>(async ({input}) => {
    const draft = await getWebDocDraft(input.draftId)
    if (!draft) throw new Error(`Draft ${input.draftId} not found`)
    await putWebDocDraft({...draft, publishPath: input.path})
    invalidateQueries(['web-doc-draft', deps.docId.id])
    return {path: input.path}
  })
}

/**
 * Decide what body a draft save should persist.
 *
 * A live content editor always reports at least one top-level block (an empty
 * paragraph). Zero blocks (or a null accessor) means there is no mounted content
 * editor — e.g. the `:attributes` view, which edits metadata only. Persisting the
 * editor's empty output there would blank the Content tab and wipe the body on
 * publish. In that case fall back to the draft's existing body, then the
 * published body (`baseBlocks`, populated by the machine from
 * `context.document.content`).
 *
 * Exported for unit testing.
 */
export function resolveWriteDraftContent(
  editorTopBlocks: EditorBlock[] | null | undefined,
  existingContent: HMBlockNode[] | null | undefined,
  baseBlocks: HMBlockNode[] | null | undefined,
): HMBlockNode[] {
  if (editorTopBlocks && editorTopBlocks.length) {
    return editorBlocksToHMBlockNodes(editorTopBlocks)
  }
  return existingContent ?? baseBlocks ?? []
}

function makeWriteDraftActor(deps: CreateWebDocumentMachineDeps) {
  return fromPromise<WriteDraftOutput, WriteDraftInput>(({input}) => writeWebDraft(deps, input))
}

/** Persist a web draft and refresh account-level draft consumers. */
export async function writeWebDraft(
  deps: CreateWebDocumentMachineDeps,
  input: WriteDraftInput,
): Promise<WriteDraftOutput> {
  const editor = deps.getEditor()
  const cursorPosition = editor?.getCursorPosition?.() ?? null
  const draftId = input.draftId ?? nanoid(10)
  const existingDraft = input.draftId ? await getWebDocDraft(input.draftId) : null
  const content = input.contentOverride
    ? editorBlocksToHMBlockNodes(input.contentOverride)
    : resolveWriteDraftContent(editor?.getTopLevelBlocks() ?? null, existingDraft?.content, input.baseBlocks)
  const currentPath = deps.docId.path ?? []
  const routeDraftId = getWebDraftPlaceholderId(currentPath)
  const isReservedRouteDraft = !!routeDraftId && routeDraftId === draftId
  const isReservedPrivateDraft = isReservedRouteDraft && isWebPrivateDraftPlaceholderPath(currentPath)
  const isReservedPublicDraft = isReservedRouteDraft && !isReservedPrivateDraft
  const locationPath = isReservedPublicDraft ? currentPath.slice(0, -1) : input.locationPath
  const editPath = isReservedRouteDraft ? (isReservedPrivateDraft ? currentPath : []) : input.editPath
  const record: Omit<WebDocDraft, 'updatedAt'> = {
    draftId,
    docId: deps.docId.id,
    signingAccountId: input.signingAccountId ?? '',
    capabilityCid: existingDraft?.capabilityCid ?? deps.getCapabilityCid(),
    content,
    // Merge over the stored metadata rather than replacing it. The session
    // overlay (input.metadata) can be empty/partial before the draft resolves,
    // and a full replace would wipe those fields on the first autosave.
    // The working schema is saved beside the metadata; an older draft's metadata copy is dropped.
    metadata: splitLegacySchemaDraft({...(existingDraft?.metadata ?? {}), ...(input.metadata ?? {})}).metadata,
    // The machine's working schemas are authoritative: null means cleared.
    schemaDraft: input.schemaDraft === undefined ? draftSchemaDraft(existingDraft) : input.schemaDraft,
    bindingSchemaDrafts:
      input.bindingSchemaDrafts === undefined ? draftBindingSchemaDrafts(existingDraft) : input.bindingSchemaDrafts,
    deps: input.deps,
    baseBlocks: input.baseBlocks,
    mineTouchedIds: input.mineTouchedIds,
    maintenanceRevision: input.maintenanceRevision ?? 0,
    removedChildDocumentIds: input.removedChildDocumentIds,
    removedChildDraftIds: input.removedChildDraftIds,
    navigation: input.navigation ?? null,
    locationUid: isReservedRouteDraft ? deps.docId.uid : input.locationUid || null,
    locationPath: locationPath?.length ? locationPath : null,
    editUid: isReservedPublicDraft ? null : input.editUid || null,
    editPath: editPath?.length ? editPath : null,
    visibility:
      existingDraft?.visibility ??
      (isReservedPrivateDraft
        ? 'PRIVATE'
        : currentPath.some((segment) => segment.startsWith('-'))
          ? 'DEFAULT'
          : undefined),
    cursorPosition,
    publishPath: input.publishPath ?? existingDraft?.publishPath ?? null,
  }
  await putWebDocDraft(record)
  invalidateQueries(['web-doc-draft', deps.docId.id])
  invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, record.editUid ?? record.locationUid ?? deps.docId.uid])
  return {id: draftId, content, cursorPosition}
}

function makePublishDocumentActor(deps: CreateWebDocumentMachineDeps) {
  return fromPromise<HMDocument, PublishInput>(async ({input}) => {
    try {
      return await publishWebDocument(input, deps)
    } catch (err) {
      // SeedClientError carries the daemon's real gRPC message in `.body`; the
      // `.message` only has the HTTP statusText. Surface both so publish
      // failures show the actual cause instead of a bare "Internal Server Error".
      const body = (err as {body?: string})?.body
      console.error('[WebPublish] failed', err, body ? {serverError: body} : undefined)
      throw err
    }
  })
}

/**
 * Delete EVERY local draft record for a document (the tracked draft, its removed
 * children, and any other records for the same doc).
 *
 * Duplicate records can accumulate for a single doc (e.g. an autosave racing
 * ahead of the assigned draftId mints a fresh nanoid, and the machine only ever
 * tracks one id). Removing just the tracked `draftId` leaves the rest behind, so
 * the next load resurrects a draft via `getLatestWebDocDraftForDoc` — the
 * "discarded changes reappear after refresh" and "empty draft lingers after
 * publish" bugs. Used by both the discard and publish flows. Exported for tests.
 */
export async function deleteAllDocumentDrafts(
  docId: string,
  draftId: string,
  deletedChildDraftIds: string[] = [],
): Promise<void> {
  await discardWebDocDraft(draftId, deletedChildDraftIds)
  const remaining = await listWebDocDraftsForDoc(docId)
  for (const draft of remaining) {
    await deleteWebDocDraft(draft.draftId)
  }
}

function makeDiscardDraftActor(deps: CreateWebDocumentMachineDeps) {
  return fromPromise<void, DiscardDraftInput>(async ({input}) => {
    await deleteAllDocumentDrafts(deps.docId.id, input.draftId, input.deletedChildDraftIds)
    invalidateQueries([queryKeys.DRAFT, input.draftId])
    invalidateQueries([queryKeys.DRAFTS_LIST])
    invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
    invalidateQueries(['web-doc-draft', deps.docId.id])
  })
}

/**
 * Algorithmic core of the publish actor. Exported for unit testing.
 *
 * Steps:
 *  1. Read the IDB draft.
 *  2. Read live editor blocks (fall back to draft.content when the editor isn't mounted).
 *  3. Fetch the latest published doc to (a) build the baseline blocks map, (b) get
 *     genesis + generation, and (c) rebase against latest heads.
 *  4. Build `DocumentChange[]`: navigation changes + metadata + block diff + deletes.
 *  5. Submit via `client.publishDocument` (universal client; signs client-side).
 *  6. Refetch the doc and return it. Delete the IDB draft.
 */
export async function publishWebDocument(
  input: PublishInput,
  deps: CreateWebDocumentMachineDeps,
): Promise<HMDocument & {keptDraftContent?: HMBlockNode[]; publicationOutcome?: PublicationOutcome<unknown>}> {
  const draft = await getWebDocDraft(input.draftId)
  if (!draft) throw new Error(`web publish: draft ${input.draftId} not found`)

  const editor = deps.getEditor()
  const editorBlocks = editor?.getTopLevelBlocks() ?? null
  const liveEditorBlocks: EditorBlock[] = editorBlocks
    ? editorBlocks
    : hmBlocksToEditorContent(draft.content ?? [], {childrenType: 'Group'})

  if (input.confirmedChildDeletions?.length) {
    await validateConfirmedChildDeletions(deps.client, {
      parentId: deps.docId,
      content: editorBlocksToHMBlockNodes(liveEditorBlocks),
      confirmations: input.confirmedChildDeletions,
    }).catch((error) => {
      if (!(error instanceof Error) || !error.message.includes('unresolved external reference')) throw error
      console.warn('Child deletion requires manual reference review after publication', error)
    })
  }

  const resource = await deps.client.request('Resource', deps.docId)
  // A path holding a redirect Ref (a republished or moved document) is edited by taking it over:
  // the baseline is the redirect target's document — the same content the editor was seeded with —
  // and the fresh generation minted below supersedes the redirect Ref at this path.
  const editDocument =
    resource.type === 'document'
      ? resource.document
      : resource.type === 'redirect'
        ? (await followToDocument(deps.client as unknown as SeedClient, deps.docId)).document
        : null
  const isPrivate = draft.visibility === 'PRIVATE' || editDocument?.visibility === 'PRIVATE'
  // An edit keeps the document in its area; a first publish takes the draft's.
  const publishedVisibility: HMResourceVisibility = isPrivate ? 'PRIVATE' : editDocument?.visibility ?? 'DEFAULT'
  const currentPath = deps.docId.path ?? []
  const isPlaceholderPath = isWebDraftPlaceholderPath(currentPath, draft.draftId)
  const publishPath = isPrivate
    ? currentPath
    : draft.publishPath && draft.publishPath.length
      ? draft.publishPath
      : input.pathOverride
        ? input.pathOverride
        : !editDocument && isPlaceholderPath
          ? computeInlineDraftPublishPath(currentPath, (draft.metadata as HMMetadata).name || '', draft.draftId)
          : currentPath
  const publishedDocId =
    publishPath === currentPath ? deps.docId : hmId(deps.docId.uid, {...deps.docId, path: publishPath})
  // A new space draft can live at a placeholder path. Check its actual home
  // before bootstrapping a genesis; another tab may already have published it.
  if (!editDocument && publishPath.length === 0 && currentPath.length > 0) {
    const home = await deps.client.request('Resource', hmId(publishedDocId.uid))
    if (home.type !== 'not-found') {
      throw new Error('This space already has a home document. Open it before publishing further changes.')
    }
  }
  if (!editDocument && !isPrivate && publishPath.length) {
    const parent = await deps.client.request('Resource', hmId(publishedDocId.uid, {path: publishPath.slice(0, -1)}))
    if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
      throw new Error('Publish the parent document before creating children')
  }
  const publishBlocks = !editDocument
    ? retargetQueryBlockIncludesForPublish(liveEditorBlocks, deps.docId, publishedDocId)
    : liveEditorBlocks
  const path = hmIdPathToEntityQueryPath(publishPath)

  const baselineMap = createBlocksMap(editDocument?.content ?? [], '')
  const blockDiff = compareBlocksWithMap(baselineMap, removeDraftCardsFromEditorBlocks(publishBlocks), '')
  const deleteChanges = extractDeletes(baselineMap, blockDiff.touchedBlocks)

  const navChanges = getNavigationChanges(
    draft.navigation ?? undefined,
    editDocument?.detachedBlocks?.navigation ?? null,
  )

  // A draft's working schema is frozen into a blob here and becomes the document's `schemaDefinition`.
  const publishMetadata = await freezeSchemaDraft(
    deps.client,
    draft.metadata as HMMetadata,
    draftSchemaDraft(draft),
    draftBindingSchemaDrafts(draft),
  )
  const metadataChanges = getDocAttributeChanges(expandObjectRemovals(publishMetadata, editDocument?.metadata))

  const allChanges = [...navChanges, ...metadataChanges, ...blockDiff.changes, ...deleteChanges]

  const latestVersion = editDocument?.version ?? ''
  const baseVersion = draft.deps.length ? draft.deps.join('.') : latestVersion

  if (!deps.client.publishDocument) {
    throw new Error('Universal client does not provide publishDocument; cannot publish on web')
  }

  const signerAccountUid = input.publishAccountUid ?? draft.signingAccountId
  if (!signerAccountUid) {
    throw new Error('No signing account available for publish')
  }

  const capabilityCid = deps.getCapabilityCid() ?? draft.capabilityCid ?? ''
  const visibility = ResourceVisibility[publishedVisibility]
  // Web signs client-side via `signDocumentChange`. Generation must be strictly
  // greater than existing HEAD's — a tie keeps the old HEAD.
  const signer = deps.getSigner(signerAccountUid)

  const existingGenerationRaw = editDocument?.generationInfo?.generation
  const existingGenerationNum = existingGenerationRaw != null ? Number(existingGenerationRaw) : 0
  const nextGeneration = Math.max(Date.now(), existingGenerationNum + 1)

  // New home document has no genesis on the server yet, and the
  // server's PrepareChange can't bootstrap one. This is pending draft's first
  // publish on web. Publish a client-signed genesis Change and a version Ref
  // so the document becomes resolvable, then continue with the normal
  // PrepareDocumentChange using that genesis as the base version.
  let effectiveBaseVersion = baseVersion
  let effectiveGenesis: string | undefined = editDocument?.genesis
  if (!editDocument && publishPath.length === 0) {
    const genesisChange = await createHomeGenesisChange(signer)
    const genesisRef = await createVersionRef(
      {
        space: deps.docId.uid,
        path: '',
        genesis: genesisChange.cid.toString(),
        version: genesisChange.cid.toString(),
        generation: nextGeneration,
        capability: capabilityCid,
      },
      signer,
    )
    await (deps.client as any).publish({
      blobs: [{data: genesisChange.bytes, cid: genesisChange.cid.toString()}, ...genesisRef.blobs],
    })
    effectiveBaseVersion = genesisChange.cid.toString()
    effectiveGenesis = genesisChange.cid.toString()
  }

  const prepareResult = (await deps.client.request(
    'PrepareDocumentChange' as any,
    {
      account: deps.docId.uid,
      path,
      baseVersion: effectiveBaseVersion,
      // The block diff carries protobuf Block instances. The client CBOR-encodes
      // its input by walking own properties, so a Struct instance would travel in
      // its in-memory shape ({fields: {x: {kind: {case, value}}}}) and the daemon
      // would store that verbatim as the block's attributes.
      changes: documentChangesToPlain(allChanges),
      capability: capabilityCid,
      visibility,
    } as any,
  )) as any

  const {
    changeCid,
    genesis: signedGenesis,
    generation: signedGeneration,
    publishInput,
  } = await signDocumentChange(
    {
      account: deps.docId.uid,
      path,
      unsignedChange: prepareResult.unsignedChange,
      genesis: effectiveGenesis,
      generation: nextGeneration,
      capability: capabilityCid,
      visibility,
    },
    signer,
  )

  const primaryProof = {
    documentId: publishedDocId.id,
    expectedType: 'document' as const,
    expectedVersion: changeCid.toString(),
  }
  const followups = [
    ...(!editDocument && !isPrivate && publishPath.length
      ? [{operation: 'add' as const, targetDocumentId: publishedDocId.id, childDraftId: input.draftId}]
      : []),
    ...(input.confirmedChildDeletions || []).map((confirmation) => ({
      operation: 'delete-child' as const,
      sourceDocumentId: confirmation.childId.id,
      approvedSubtree: confirmation.documents,
      authorizingParentVersion: changeCid.toString(),
    })),
  ]
  let placement: Awaited<ReturnType<typeof preflightPublicationPlacement>> | undefined
  const publicationOutcome = await executePublication({
    profile: 'durable-follow-up',
    prepare: async () => {
      if (!editDocument && !isPrivate)
        placement = await preflightPublicationPlacement(deps.client, publishedDocId, draft.metadata?.type)
      const pendingJobs: string[] = []
      for (const followup of followups) {
        const queued = await enqueueWebDocumentCardCleanup(
          {
            ...followup,
            parentDocumentId:
              followup.operation === 'add'
                ? hmId(publishedDocId.uid, {path: publishPath.slice(0, -1)}).id
                : publishedDocId.id,
            signingAccountUid: signerAccountUid,
            capabilityId: capabilityCid || undefined,
            awaitingPrimary: primaryProof,
          },
          {client: deps.client},
        )
        if (!queued.jobId)
          throw new Error('Document maintenance could not be saved. Nothing was published; retry publication.')
        pendingJobs.push(queued.jobId)
      }
      return pendingJobs
    },
    publish: async () => {
      await (deps.client as any).publish(publishInput)
      return {
        documentId: publishedDocId.id,
        version: changeCid.toString(),
        genesis: signedGenesis,
        generation: signedGeneration,
      }
    },
    release: releaseWebDocumentCardCleanup,
  })
  if (publicationOutcome.status !== 'published') throw publicationOutcome.error
  if (placement === 'host')
    toast.info(
      'Document published. This app or agent does not list ordinary documents. Add its Card to an ordinary document to make it visible there.',
    )
  if (publicationOutcome.maintenance.status === 'needs-attention')
    toast.error('Document published. Parent maintenance needs attention and will be recovered separately.')

  // The blob is now published. Refetch by explicit version CID to get the
  // resulting document — but the daemon may not have indexed the new version
  // yet, so retry with backoff. CRITICAL: never throw here. Throwing after a
  // successful publish would send the machine back to `editing` (via the
  // publishDocument actor's onError), leaving the draft/metadata staged so the
  // Publish button stays green/visible even though the publish succeeded.
  const newVersionStr = changeCid.toString()
  const optimisticPublishedDocument = {
    ...editDocument,
    account: publishedDocId.uid,
    path,
    version: newVersionStr,
    genesis: signedGenesis,
    generationInfo: {
      ...editDocument?.generationInfo,
      generation: BigInt(signedGeneration),
    },
    content: editorBlocksToHMBlockNodes(publishBlocks),
    metadata: {...editDocument?.metadata, ...draft.metadata},
    detachedBlocks: editDocument?.detachedBlocks || {},
    visibility: publishedVisibility,
  } as HMDocument
  const publishedDocument = await resolvePublishedDocument(
    deps,
    publishPath,
    newVersionStr,
    optimisticPublishedDocument,
    draft,
  )

  // Delete every local draft for this doc, not just the published one. A stray
  // orphan record (e.g. an empty draft from an earlier autosave race) would
  // otherwise survive the publish and reload as a blank draft on the next visit
  // — "after publishing, the Content tab is blank with an active Publish button".
  // Exception: when the draft still holds unpublished child cards, the parent
  // draft is kept (rebased onto the version just published) so the cards stay
  // put until their children ship.
  let keptDraftContent: HMBlockNode[] | undefined
  const draftNodes = draft.content ?? []
  const overrides = getDraftOverridesAfterPublish(draftNodes, {
    version: publishedDocument.version,
    content: publishedDocument.content,
  })
  if (overrides) {
    for (const id of (input.deletedChildDraftIds ?? []).filter((id) => id && id !== input.draftId))
      await deleteWebDocDraft(id).catch(console.error)
    const orphans = await listWebDocDraftsForDoc(deps.docId.id).catch(() => [])
    for (const orphan of orphans) {
      if (orphan.draftId !== input.draftId) await deleteWebDocDraft(orphan.draftId).catch(console.error)
    }
    // Spread the stored draft so maintenanceRevision, location/edit fields and
    // every overlay not explicitly reset survive the write. The override's
    // `undefined` overlays become `null` in the IDB record's nullable fields.
    await putWebDocDraft({
      ...draft,
      ...overrides,
      navigation: null,
      publishPath: null,
      schemaDraft: null,
      bindingSchemaDrafts: null,
    }).catch((error) => {
      console.error('Document published, but the kept local draft could not be saved', error)
      toast.error('Document published. Its local draft could not be updated; please review before publishing again.')
    })
    keptDraftContent = draftNodes
  } else {
    await deleteAllDocumentDrafts(deps.docId.id, input.draftId, input.deletedChildDraftIds).catch((error) => {
      console.error('Document published, but local draft cleanup failed', error)
      toast.error('Document published. Its local draft could not be cleared; please review before publishing again.')
    })
  }

  // Shared cache invalidation: writes new doc to cache + marks stale.
  // Do NOT refetch ENTITY — daemon's "latest" pointer may still be stale.
  invalidateAfterPublish(publishedDocId, publishedDocument)
  if (publishedDocId.id !== deps.docId.id) {
    invalidateAfterPublish(deps.docId, publishedDocument)
  }
  invalidateQueries(['web-doc-draft', deps.docId.id])

  // Refetch draft query only — clears existingDraftContent in the UI.
  try {
    await refetchQueriesByKey(['web-doc-draft', deps.docId.id])
  } catch {
    // Non-critical: draft cache will clear on next mount via invalidation.
  }

  if (
    !editDocument &&
    resource.type === 'not-found' &&
    !isPrivate &&
    publishPath.length === 0 &&
    draft.deps.length === 0
  ) {
    // A default-visibility home can still belong to a private space.
    const account = await deps.client.request('Account', publishedDocId.uid).catch(() => null)
    if (account?.type === 'account' && !account.isPrivate && !account.metadata?.siteUrl) {
      inviteWebDomainPublication(hmId(publishedDocId.uid), signerAccountUid)
    }
  }
  try {
    deps.onPublishSuccess?.(publishedDocument)
  } catch (error) {
    console.error('Document published, but its success notification failed', error)
  }

  return {...publishedDocument, publicationOutcome, ...(keptDraftContent ? {keptDraftContent} : {})}
}

/**
 * Resolve the just-published document by explicit version, retrying while the
 * daemon indexes it. Falls back to an optimistic document (base + published
 * metadata + new version) rather than throwing, so a successful publish always
 * completes the machine's publish flow. The query refetch corrects the display
 * once the daemon catches up.
 */
async function resolvePublishedDocument(
  deps: CreateWebDocumentMachineDeps,
  publishPath: string[],
  newVersionStr: string,
  editDocument: HMDocument,
  draft: {metadata: HMMetadata | null | undefined},
): Promise<HMDocument> {
  const RETRY_DELAYS_MS = [150, 300, 500, 800, 1200]
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await deps.client.request('Resource', {...deps.docId, path: publishPath, version: newVersionStr})
      if (res.type === 'document') return res.document
    } catch {
      // Not yet indexed / transient — retry.
    }
    if (attempt < RETRY_DELAYS_MS.length) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
    }
  }
  return {
    ...editDocument,
    version: newVersionStr,
    metadata: {...(editDocument.metadata ?? {}), ...((draft.metadata as HMMetadata) ?? {})},
  } as HMDocument
}

/** Delete a parent draft plus any removed child drafts. */
async function cleanupWebDocDrafts(parentDraftId: string, childDraftIds: string[]): Promise<void> {
  const ids = Array.from(new Set(childDraftIds.filter((id) => id && id !== parentDraftId)))
  for (const id of ids) {
    await deleteWebDocDraft(id)
  }
  await deleteWebDocDraft(parentDraftId)
}

/** Cleanup the IDB draft for a given draftId. Used by the toolbar's Discard button. */
export async function discardWebDocDraft(draftId: string, deletedChildDraftIds: string[] = []): Promise<void> {
  await cleanupWebDocDrafts(draftId, deletedChildDraftIds)
}
