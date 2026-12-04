import {
  canUseDocumentDestination,
  getChildMoveDestinationPath,
  getChildMoveRoots,
} from '@shm/shared/utils/document-actions'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {toast} from '@shm/ui/toast'
import {desktopUniversalClient} from '@/desktop-universal-client'
import {inviteToPublishDomain, releaseDomainPublishingInvitation} from '@/models/domain-publishing-invitation'
import {reportError} from '@/errors'
import {grpcClient} from '@/grpc-client'
import {useSelectedAccountId} from '@/selected-account'
import {client} from '@/trpc'
import {Timestamp, toPlainMessage} from '@bufbuild/protobuf'
import {Code, ConnectError} from '@connectrpc/connect'
import {createRedirectRef, createVersionRef, followToDocument, type SeedClient} from '@seed-hypermedia/client'
import {EditorBlock} from '@seed-hypermedia/client/editor-types'
import {
  HMAnnotation,
  HMBlock,
  HMBlockNode,
  HMDocument,
  HMPublishBlobsInput,
  HMSigner,
  HMDraft,
  HMDraftContent,
  HMDraftMeta,
  HMListedDraft,
  HMResourceFetchResult,
  HMResourceVisibility,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {BlockNoteEditor} from '@shm/editor/blocknote/core'
import {getCommentTargetId, getParentPaths, UniversalClient, useUniversalClient} from '@shm/shared'
import {ResourceVisibility} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import {AnnounceBlobsProgress} from '@shm/shared/client/.generated/p2p/v1alpha/syncing_pb'
import {BIG_INT, DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import {extractRefs, getAnnotations} from '@shm/shared/content'
import {prepareHMDocument} from '@shm/shared/document-utils'
import {retargetQueryBlockIncludesForPublish} from '@shm/shared/models/document-machine'
import {prepareHMDocumentInfo, useResource, useResources} from '@shm/shared/models/entity'
import {invalidateAfterPublish} from '@shm/shared/models/post-publish-cache'
import {invalidateQueries, queryClient} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {rememberDraftReturnParentId, rememberReservedLazyDraftId} from '@shm/shared/utils/reserved-draft-ids'
import {
  compareBlocksWithMap,
  removeDraftCardsFromEditorBlocks,
  createBlocksMap,
  extractDeletes,
  expandObjectRemovals,
  getDocAttributeChanges,
} from '@shm/shared/utils/document-changes'
import {filterChildDrafts} from '@shm/shared/utils/draft-children'
import {buildInlineDraftWrite} from '@shm/shared/utils/inline-draft'
export {filterChildDrafts}
import {hmId, hmIdToURL, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {entityQueryPathToHmIdPath, hmIdPathToEntityQueryPath} from '@shm/shared/utils/path-api'
import {DocNavigationItem} from '@shm/ui/navigation'
import {freezeSchemaDraft} from '@shm/ui/schema/schema-document'
import {getAgentServerHealth} from '@shm/ui/agents/client'
import {resolveAppServerUrl} from '@shm/ui/apps/running'
import {PushResourceStatus} from '@shm/ui/push-toast'
import {useMutation, UseMutationOptions, useQuery, UseQueryOptions} from '@tanstack/react-query'
import {findParentNode} from '@tiptap/core'
import {nanoid} from 'nanoid'
import {useEffect, useMemo} from 'react'
import {hmBlockSchema} from '../editor'
import {pathNameify} from '../utils/path'
import {computeNewDraftParams, resolvePublishPath} from '../utils/publish-utils'
import {useNavigate} from '../utils/useNavigate'
import {useBroadcastWindowEvent} from '../utils/window-events'
import {appEnvironmentSeedHost, hasHost} from './app-environment-push'
import {moveDraftCardBetweenParentDrafts} from './auto-link-parent'
import {useMyAccountIds} from './daemon'
import {useGatewayUrl} from './gateway-settings'
import {getNavigationChanges} from './navigation'
import type {DocumentCardActionOrigin} from '@shm/shared/utils/document-actions'
import {
  createRepublishRefOperation,
  getDocumentCardReconciliationInputForRepublish,
  getDocumentCardReconciliationInputsForMoves,
  getDocumentMoveRefOperations,
  getMovedChildPath,
  isChildDocumentPath,
} from './document-relocation'

/**
 * Extended draft type returned by app-drafts.ts listAccount/list endpoints.
 * These endpoints compute locationId/editId from the raw uid+path fields.
 *
 * Re-exported from `@shm/shared/draft-breadcrumb-context` so platform
 * providers and shared UI agree on the shape.
 */
import type {HMListedDraftWithLocation} from '@shm/shared/draft-breadcrumb-context'
export type {HMListedDraftWithLocation}

export function useDraftList() {
  return useQuery({
    queryKey: [queryKeys.DRAFTS_LIST],
    queryFn: () => client.drafts.list.query(),
  })
}

export function useAccountDraftList(accountUid?: string) {
  return useQuery({
    queryKey: [queryKeys.DRAFTS_LIST_ACCOUNT, accountUid],
    queryFn: () => client.drafts.listAccount.query(accountUid),
    enabled: !!accountUid,
  })
}

export function useDeleteDraft(opts?: UseMutationOptions<void, unknown, string>) {
  const deleteDraft = useMutation({
    mutationFn: (draftId: string) => client.drafts.delete.mutate(draftId),
    onSuccess: (data, input, ctx) => {
      invalidateQueries([queryKeys.DRAFT, input])
      invalidateQueries([queryKeys.DRAFTS_LIST])
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
      opts?.onSuccess?.(data, input, ctx)
    },
    ...opts,
  })
  return deleteDraft
}

export function useChildDrafts(parentId?: UnpackedHypermediaId) {
  const drafts = useAccountDraftList(parentId?.uid)
  return useMemo(() => {
    if (!drafts.data || !parentId) return []
    return filterChildDrafts(drafts.data, parentId)
  }, [drafts.data, parentId])
}

/** Preserve existing draft anchors when autosave rewrites a draft index entry. */
export function resolveDraftWriteAnchors(
  existingDraft: Pick<HMDraft, 'locationUid' | 'locationPath' | 'editUid' | 'editPath'> | null | undefined,
  input: {
    locationUid?: string
    locationPath?: string[]
    editUid?: string
    editPath?: string[]
  },
): {
  locationUid?: string
  locationPath?: string[]
  editUid?: string
  editPath?: string[]
} {
  const locationUid = existingDraft?.locationUid || input.locationUid || undefined
  const locationPath = locationUid
    ? existingDraft?.locationUid
      ? existingDraft.locationPath ?? []
      : input.locationPath ?? []
    : undefined
  const editUid = input.editUid || existingDraft?.editUid || undefined
  const editPath = editUid ? (input.editUid ? input.editPath ?? [] : existingDraft?.editPath ?? []) : undefined
  return {locationUid, locationPath, editUid, editPath}
}

export function useCreateInlineDraft(parentId: UnpackedHypermediaId | undefined) {
  return useMutation({
    mutationFn: async ({visibility}: {visibility?: HMResourceVisibility} = {}) => {
      if (!parentId) throw new Error('No parent ID')
      if (visibility !== 'PRIVATE') {
        const parent = await desktopUniversalClient.request('Resource', hmId(parentId.uid, {path: parentId.path}))
        if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
          throw new Error('Publish the parent document before creating children')
      }
      const writeParams = buildInlineDraftWrite({
        parentId,
        draftId: nanoid(10),
        visibility: visibility ?? 'PUBLIC',
      })
      await client.drafts.write.mutate(writeParams)
      return {draftId: writeParams.id, draftPath: writeParams.editPath}
    },
    onSuccess: () => {
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, parentId?.uid])
      invalidateQueries([queryKeys.DRAFTS_LIST])
    },
  })
}

export function useUpdateDraftMetadata() {
  return useMutation({
    mutationFn: async ({draftId, metadata}: {draftId: string; metadata: Partial<HMDraft['metadata']>}) => {
      const draft = await client.drafts.get.query(draftId)
      if (!draft) throw new Error(`Draft ${draftId} not found`)
      await client.drafts.write.mutate({
        ...draft,
        id: draft.id,
        locationUid: draft.locationUid,
        locationPath: draft.locationPath,
        editUid: draft.editUid,
        editPath: draft.editPath,
        metadata: {...draft.metadata, ...metadata},
        content: draft.content,
        deps: draft.deps,
        navigation: draft.navigation,
        visibility: draft.visibility,
      })
      invalidateQueries([queryKeys.DRAFT, draftId])
      invalidateQueries([queryKeys.DRAFTS_LIST])
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT])
    },
  })
}

export type EmbedsContent = HMResourceFetchResult[]

export function useDocumentEmbeds(
  doc: HMDocument | undefined | null,
  enabled?: boolean,
  opts?: {skipCards: boolean},
): EmbedsContent {
  // todo: query for comments here as well
  const docRefs = useMemo(() => {
    return extractRefs(doc?.content || [], opts?.skipCards)
  }, [doc, enabled])
  const entities = useResources(docRefs.map((r) => r.refId))
  return entities
    .map((entity) => {
      return entity.data
    })
    .filter((e) => !!e)
}

// TODO: Duplicate (apps/site/server/routers/_app.ts#~187)
export function sortDocuments(a?: Timestamp, b?: Timestamp) {
  let dateA = a ? a.toDate().getTime() : 0
  let dateB = b ? b.toDate().getTime() : 1

  return dateB - dateA
}

export function getDefaultShortname(docTitle: string | undefined, docId: string) {
  const unpackedId = unpackHmId(docId)
  const idShortname = unpackedId ? unpackedId.uid.slice(0, 5).toLowerCase() : ''
  const kebabName = docTitle ? pathNameify(docTitle) : idShortname
  const shortName = kebabName.length > 40 ? kebabName.substring(0, 40) : kebabName
  return shortName
}

function useDraftDiagnosis() {
  const appendDraft = useMutation({
    mutationFn: (input: {draftId: string; event: unknown}) => client.diagnosis.appendDraftLog.mutate(input),
  })
  const completeDraft = useMutation({
    mutationFn: (input: {draftId: string; event: unknown}) => client.diagnosis.completeDraftLog.mutate(input),
  })
  return {
    append(draftId: string, event: unknown) {
      return appendDraft.mutateAsync({draftId, event})
    },
    complete(draftId: string, event: unknown) {
      return completeDraft.mutateAsync({draftId, event})
    },
  }
}

type PublishDraftInput = {
  draft: HMDraft
  destinationId: UnpackedHypermediaId
  accountId: string
  /**
   * Optional explicit path the user picked in the publish popover. When set,
   * it wins over the inline first-publish slug rename below.
   */
  pathOverride?: string[]
}
export function usePublishResource(
  editId: UnpackedHypermediaId | undefined | null,
  opts?: UseMutationOptions<HMDocument, unknown, PublishDraftInput>,
) {
  const accts = useMyAccountIds()
  // Never use the previous route's document as a publication baseline.
  const editEntity = useResource(editId, {keepPreviousData: false})
  const editDocument =
    editId && !editEntity.isPreviousData && editEntity.data?.type === 'document' ? editEntity.data.document : undefined
  const writeRecentSigner = useMutation({
    mutationFn: (signingKeyName: string) => client.recentSigners.writeRecentSigner.mutate(signingKeyName),
  })
  return useMutation<HMDocument, any, PublishDraftInput>({
    mutationFn: async ({draft, destinationId, accountId, pathOverride}: PublishDraftInput): Promise<HMDocument> => {
      const blocksMap = editId ? createBlocksMap(editDocument?.content || [], '') : {}
      let newContent = removeTrailingBlocks(draft.content || [])

      // Fill query blocks for new documents
      if (!editId) {
        newContent = fillEmptyQueryBlocks(newContent, destinationId)
      }

      const navigationChanges = getNavigationChanges(
        draft.navigation,
        editId ? editDocument?.detachedBlocks?.navigation : undefined,
      )

      if (accts.data?.length == 0) {
        throw new Error('Create an account before publishing')
      }

      try {
        if (accountId && draft.id) {
          // Probe whether a doc already exists at the original destination.
          // The result drives two things:
          //  1. Whether to apply the inline-first-publish slug rename below.
          //  2. Fallback base version for legacy drafts that have no deps.
          // Also probe legacy root drafts to distinguish a new space from an existing one.
          let existingDocVersion: string | null = null
          let destinationIsMissing = false
          // True when the destination path currently holds a redirect Ref (a republished or moved
          // document). Editing such a path is a takeover: the editor was seeded with the redirect
          // target's content, so the publish builds on the target's DAG and mints a fresh
          // generation, which supersedes the redirect Ref at this path.
          let takesOverRedirect = false
          if (editId || !destinationId.path?.length) {
            try {
              const latestDoc = await grpcClient.documents.getDocument({
                account: destinationId.uid,
                path: hmIdPathToEntityQueryPath(destinationId.path || []),
              })
              if (latestDoc?.version) {
                existingDocVersion = latestDoc.version
              }
            } catch (err) {
              destinationIsMissing = ConnectError.from(err).code === Code.NotFound
              try {
                const raw = await desktopUniversalClient.request('Resource', destinationId)
                takesOverRedirect = raw.type === 'redirect'
                // A successful resource probe takes precedence over a stale gRPC miss.
                destinationIsMissing = raw.type === 'not-found'
              } catch {
                // Raw resource probe is best-effort; fall through to first-publish handling.
              }
              if (takesOverRedirect && editDocument?.version) {
                existingDocVersion = editDocument.version
                console.log('[publish] destination is a redirect — taking over the path', {
                  destination: destinationId.id,
                  baseVersion: existingDocVersion,
                })
              } else {
                // Doc doesn't exist yet (first publish) — leave existingDoc null.
                console.log('[publish] getDocument(latest) failed — treating as first publish', err)
              }
            }
          }

          // Resolve the actual destination (slug rename for inline
          // first-publish, plus any explicit pathOverride from the publish
          // popover). See `resolvePublishPath` for the precedence rules.
          const resolvedPath = resolvePublishPath({
            currentPath: destinationId.path ?? [],
            draftId: draft.id,
            draftName: draft.metadata?.name || '',
            isPrivate: draft.visibility === 'PRIVATE',
            existsAtDestination: !!existingDocVersion,
            pathOverride,
            persistedPath: draft.publishPath ?? undefined,
          })
          const resolvedDestinationId =
            resolvedPath === destinationId.path ? destinationId : hmId(destinationId.uid, {path: resolvedPath})
          if (resolvedDestinationId !== destinationId) {
            console.log('[publish] resolved destination path', {
              from: destinationId.path,
              to: resolvedDestinationId.path,
              name: draft.metadata?.name,
              pathOverride,
            })
          }

          if (!existingDocVersion && draft.visibility !== 'PRIVATE' && resolvedPath.length) {
            const parent = await desktopUniversalClient.request(
              'Resource',
              hmId(destinationId.uid, {path: resolvedPath.slice(0, -1)}),
            )
            if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
              throw new Error('Publish the parent document before creating children')
          }
          if (!existingDocVersion) {
            newContent = retargetQueryBlockIncludesForPublish(newContent, destinationId, resolvedDestinationId)
          }
          const changes = compareBlocksWithMap(blocksMap, removeDraftCardsFromEditorBlocks(newContent), '')
          const deleteChanges = extractDeletes(blocksMap, changes.touchedBlocks)

          // A draft's working schemas are frozen into blobs here: the document's own
          // (`schemaDefinition`) and its children's (`childAttributesSchema`).
          const publishMetadata = await freezeSchemaDraft(
            desktopUniversalClient,
            editId ? {...editDocument?.metadata, ...draft.metadata} : draft.metadata,
            draft.schemaDraft,
            draft.bindingSchemaDrafts,
          )
          const allChanges = [
            ...navigationChanges,
            ...getDocAttributeChanges(
              expandObjectRemovals(publishMetadata, editId ? editDocument?.metadata : undefined),
            ),
            ...changes.changes,
            ...deleteChanges,
          ]

          let capabilityId = ''
          if (accountId !== resolvedDestinationId.uid) {
            const capabilities = await grpcClient.accessControl.listCapabilities({
              account: resolvedDestinationId.uid,
              path: hmIdPathToEntityQueryPath(resolvedDestinationId.path || []),
            })

            const capability = capabilities.capabilities.find((cap) => cap.delegate === accountId)
            if (!capability) throw new Error('Could not find capability for this draft signing account')
            capabilityId = capability.id
          }
          writeRecentSigner.mutateAsync(accountId).then(() => {
            invalidateQueries([queryKeys.RECENT_SIGNERS])
          })

          let visibility = ResourceVisibility.UNSPECIFIED

          // We only care to set the visibility if it's private.
          if (draft.visibility === 'PRIVATE') {
            visibility = ResourceVisibility.PRIVATE
          }

          // We must only specify the visibility if this is a first publish.
          // For subsequent publishes we set it to unspecified, to let the server decide.
          if (draft.deps?.length > 0) {
            visibility = ResourceVisibility.UNSPECIFIED
          }

          const docPath = hmIdPathToEntityQueryPath(resolvedDestinationId.path || [])

          // Publish from the draft's persisted base deps. Remote updates are
          // handled by the document-machine rebase flow; do not silently bump
          // deps to the newest head here, especially after a conflict was
          // ignored to keep the user's local editor content stable.
          let latestVersion = ''
          if (existingDocVersion) {
            latestVersion = existingDocVersion
            // console.log('[publish] using existing latest heads', {
            //   account: resolvedDestinationId.uid,
            //   path: docPath,
            //   latestVersion,
            // })
          }
          const draftDeps = draft.deps ?? []
          const baseVersion = draftDeps.length ? draftDeps.join('.') : latestVersion

          // console.log('[publish] computed baseVersion', {
          //   draftDeps,
          //   baseVersion,
          // })

          const publishInput = {
            signerAccountUid: accountId,
            account: resolvedDestinationId.uid,
            baseVersion,
            path: docPath,
            changes: allChanges,
            capability: capabilityId,
            visibility,
            genesis: baseVersion ? editDocument?.genesis : undefined,
            // Taking over a redirect needs a generation strictly above the redirect Ref's;
            // leaving it undefined lets signDocumentChange mint one from the change timestamp.
            generation: takesOverRedirect
              ? undefined
              : baseVersion
                ? editDocument?.generationInfo?.generation
                : undefined,
          }
          const inviteAfterPublication = () => {
            if (
              destinationIsMissing &&
              !takesOverRedirect &&
              !destinationId.path?.length &&
              !resolvedPath.length &&
              !baseVersion &&
              !editDocument?.version &&
              draft.visibility !== 'PRIVATE' &&
              !draft.metadata?.siteUrl
            ) {
              inviteToPublishDomain(hmId(resolvedDestinationId.uid))
            } else if (!resolvedPath.length) {
              // A later publish of Home shows an invitation its automatic first publish held back.
              releaseDomainPublishingInvitation(resolvedDestinationId.uid)
            }
          }
          let parentMaintenanceJobId: string | undefined
          if (!existingDocVersion && draft.visibility !== 'PRIVATE' && resolvedPath.length) {
            try {
              const queued = await client.documentCardCleanup.enqueue.mutate({
                operation: 'add',
                parentDocumentId: hmId(resolvedDestinationId.uid, {path: resolvedPath.slice(0, -1)}).id,
                targetDocumentId: resolvedDestinationId.id,
                childDraftId: draft.id,
                signingAccountUid: accountId,
                awaitingPrimary: {documentId: resolvedDestinationId.id, expectedType: 'document'},
              })
              parentMaintenanceJobId = queued.jobId
            } catch (error) {
              console.error('Could not persist first publication maintenance intent', error)
              toast.error(
                'Parent maintenance could not be saved. Publication will continue; please review parent links manually.',
              )
            }
          }
          const publication = await desktopUniversalClient.publishDocument!(publishInput)
          if (parentMaintenanceJobId)
            await client.documentCardCleanup.release.mutate({jobId: parentMaintenanceJobId}).catch((error) => {
              console.error('Published document maintenance awaits recovery', error)
            })

          let updatedDoc
          try {
            updatedDoc = await grpcClient.documents.getDocument({
              account: resolvedDestinationId.uid,
              path: docPath,
              ...(publication ? {version: publication.version} : {}),
            })
          } catch (error) {
            if (!publication) throw error
            // The signed publication is authoritative even while indexing is unavailable.
            // Use the actual submitted content and signed identifiers, never a synthetic version.
            console.warn('Document published; using its signed result while indexing catches up', error)
            inviteAfterPublication()
            return {
              ...editDocument,
              account: resolvedDestinationId.uid,
              path: docPath,
              version: publication.version,
              genesis: publication.genesis,
              generationInfo: {genesis: publication.genesis, generation: BigInt(publication.generation)},
              metadata: draft.metadata,
              content: editorBlocksToHMBlockNodes(newContent),
              visibility: draft.visibility === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC',
              detachedBlocks: editDocument?.detachedBlocks || {},
            } as HMDocument
          }
          // console.log('[publish] result', {
          //   requestedBaseVersion: baseVersion,
          //   resultVersion: updatedDoc.version,
          // })

          // Inspect the Change blob the server produced to verify deps.
          try {
            const changesResp = await grpcClient.documents.listDocumentChanges({
              account: resolvedDestinationId.uid,
              path: docPath,
              version: updatedDoc.version,
              pageSize: 10,
            })
            const newChange = changesResp.changes.find((c) => c.id === updatedDoc.version)
            // console.log('[publish] new change deps', {
            //   newChangeId: newChange?.id,
            //   deps: newChange?.deps,
            //   author: newChange?.author,
            //   expectedDeps: draftDeps,
            //   allChanges: changesResp.changes.map((c) => ({id: c.id, deps: c.deps})),
            // })
          } catch (err) {
            console.log('[publish] listDocumentChanges failed', err)
          }
          const resultDoc: HMDocument = prepareHMDocument(updatedDoc)
          inviteAfterPublication()
          return resultDoc
        } else {
          throw Error('PUBLISH ERROR: Please select an account to sign first')
        }
      } catch (error) {
        const connectErr = ConnectError.from(error)
        const msg = connectErr.rawMessage.toLowerCase()
        if (msg.includes('path already exists')) {
          throw new Error(
            'A document already exists at this path. Please choose a different path name before publishing.',
          )
        }
        throw new Error(`Failed to publish: ${connectErr.rawMessage}`)
      }
      throw new Error('Unhandled publish')
    },
    onSuccess: (result: HMDocument, variables: PublishDraftInput, context: unknown) => {
      const resultDocId = hmId(result.account, {
        path: entityQueryPathToHmIdPath(result.path),
      })
      opts?.onSuccess?.(result, variables, context)
      if (resultDocId) {
        // Shared core: setQueriesDataByKey + invalidate ENTITY/ACCOUNT/RESOLVED_ENTITY
        invalidateAfterPublish(resultDocId, result)
        // Desktop-specific: directory lists, citations, interaction summaries
        getParentPaths(resultDocId.path).forEach((path) => {
          const parentId = hmId(resultDocId.uid, {path})
          invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, parentId.id])
        })
        invalidateQueries([queryKeys.LIST_ROOT_DOCUMENTS])
        invalidateQueries([queryKeys.LIST_ACCOUNTS])
        invalidateQueries([queryKeys.DOC_CITATIONS])
        invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, resultDocId.id])
        getParentPaths(resultDocId.path).forEach((path) => {
          const parentId = hmId(resultDocId.uid, {path})
          invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, parentId.id])
        })
      }
    },
  })
}

export function useDocumentRead(id: UnpackedHypermediaId | undefined | false) {
  useEffect(() => {
    if (!id) return
    grpcClient.documents
      .updateDocumentReadStatus({
        account: id.uid,
        path: hmIdPathToEntityQueryPath(id.path),
        isRead: true,
      })
      .then(() => {
        invalidateQueries([queryKeys.LIST_ACCOUNTS])
      })
      .catch((error) => {
        console.error('Error updating document read status', error)
      })
  }, [id])
}

export function useMarkAsRead() {
  return async (ids: UnpackedHypermediaId[]) => {
    await Promise.all(
      ids.map(async (id) => {
        const path = hmIdPathToEntityQueryPath(id.path)
        await grpcClient.documents.updateDocumentReadStatus({
          account: id.uid,
          path,
          isRecursive: true,
          isRead: true,
        })
        invalidateQueries([queryKeys.LIST_ACCOUNTS])
      }),
    )
  }
}

export type EditorDraftState = {
  id: string
  children: Array<HMBlock>
  name: string
  changes: DraftChangesState
  webUrl: string
  updatedAt: any
}

type DraftChangesState = {
  moves: MoveBlockAction[]
  changed: Set<string>
  deleted: Set<string>
  webUrl?: string
}

type MoveBlockAction = {
  blockId: string
  leftSibling: string
  parent: string
}

export function queryDraft({
  draftId,
  diagnosis,
  ...options
}: {
  draftId?: string
  diagnosis?: ReturnType<typeof useDraftDiagnosis>
} & UseQueryOptions<HMDocument | null>): UseQueryOptions<HMDocument | null> {
  return {
    enabled: !!draftId,
    queryKey: [queryKeys.DRAFT, draftId],
    useErrorBoundary: false,
    queryFn: async () => {
      try {
        let serverDraft = null
        // const doc = serverDraft
        const doc = serverDraft ? toPlainMessage(serverDraft) : null

        diagnosis?.append(draftId!, {
          key: 'getDraft',
          value: doc,
        })

        return doc
      } catch (error) {
        diagnosis?.append(draftId!, {
          key: 'getDraftError',
          value: JSON.stringify(error),
        })
        return null
      }
    },
    ...options,
  }
}

export const findBlock = findParentNode((node) => node.type.name === 'blockContainer')

export function useDocTextContent(doc?: HMDocument | null) {
  return useMemo(() => {
    let res = ''
    function extractContent(blocks: Array<HMBlockNode>) {
      blocks.forEach((bn) => {
        if (res.length < 300) {
          res += extractBlockText(bn)
        }
      })

      return res
    }

    function extractBlockText({block, children}: HMBlockNode) {
      let content = ''
      if (!block) return content
      // @ts-expect-error
      if (block.text) content += block.text

      if (children?.length) {
        let nc = extractContent(children)
        content += nc
      }

      return content
    }

    if (doc?.content?.length) {
      res = extractContent(doc.content)
    }

    return res
  }, [doc])
}

export type BlocksMap = Record<string, BlocksMapItem>

export type BlocksMapItem = {
  parent: string
  left: string
  block: HMBlock
}

export async function pushResource(
  universalClient: UniversalClient,
  gwUrl: string,
  id: UnpackedHypermediaId,
  onlyPushToHost?: string,
  onStatusChange?: (status: PushResourceStatus) => void,
): Promise<boolean> {
  const resource = await universalClient.request('Resource', id)
  // step 1. find all the site IDs that will be affected by this resource.
  // console.log('== publish 1', id, resource, gwUrl)
  let destinationSiteUids = new Set<string>()

  function extractBNReferences(blockNodes: HMBlockNode[]) {
    blockNodes.forEach(async (node) => {
      node.children && extractBNReferences(node.children || [])
      if (node.block.type === 'Query') {
        const query = node.block.attributes.query
        query.includes.forEach((include) => {
          destinationSiteUids.add(include.space)
        })
      }
      if (node.block.type === 'Embed') {
        const id = unpackHmId(node.block.link)
        if (id) {
          destinationSiteUids.add(id.uid)
        }
      }
      const annotations = getAnnotations(node.block)
      annotations?.forEach((annotation: HMAnnotation) => {
        const id = unpackHmId(annotation.link)
        if (id) {
          destinationSiteUids.add(id.uid)
        }
      })
    })
  }

  // for documents:
  // - the site that the document is in
  // - each author of the document
  // - all the sites that the document directly references through embeds,links,mentions, and queries

  if (resource.type === 'document') {
    destinationSiteUids.add(resource.id.uid)
    resource.document.authors.forEach((authorUid: string) => {
      destinationSiteUids.add(authorUid)
    })
    extractBNReferences(resource.document.content)
  }

  // for comments:
  // - the site that the comment's target document is in
  // - the author of the comment
  // - all the sites that the comment's target document directly references through embeds,links,mentions, and queries

  if (resource.type === 'comment') {
    destinationSiteUids.add(resource.comment.targetAccount)

    // in theory, these two are the same, but we'll add both to be safe and because it doesn't cost anything:
    destinationSiteUids.add(resource.comment.author)
    destinationSiteUids.add(resource.id.uid)

    extractBNReferences(resource.comment.content)
  }

  // step 2. find all the hosts for these destination sites
  // console.log('== publish 2', destinationSiteUids)

  let destinationHosts = new Set<string>([
    // always push to the gateway url
    gwUrl,
  ])

  // An agent or an app, and what sits under it, is read by the app environment that runs it through
  // that environment's own Seed server. When that is not the gateway (staging, self-hosted), the
  // change has to be pushed there as well, or the agent keeps its old instructions and tools.
  if (resource.type === 'document' && !onlyPushToHost) {
    const seedHost = await appEnvironmentSeedHost(id, resource.document, {
      readDocument: async (parentId) => {
        const parent = await universalClient.request('Resource', parentId).catch(() => null)
        return parent?.type === 'document' ? parent.document : null
      },
      serverOf: (hostId, host) => resolveAppServerUrl(universalClient, hostId, host),
      seedHostOf: async (serverUrl) => (await getAgentServerHealth(serverUrl)).hmServerUrl,
    }).catch((error) => {
      // The push to the gateway and the sites must not wait on an app environment that is down.
      console.error('Could not resolve the app environment to push to', id.id, error)
      return null
    })
    if (seedHost && !hasHost(destinationHosts, seedHost)) destinationHosts.add(seedHost)
  }

  // when copying the URL, we don't need to push to every host. just the one whose URL we're copying.
  // TODO: skip the previous steps if onlyPushToHost is provided
  if (onlyPushToHost) {
    destinationHosts = new Set([onlyPushToHost])
  }

  await Promise.all(
    Array.from(destinationSiteUids).map(async (uid) => {
      try {
        const resource = await universalClient.request('Resource', hmId(uid))
        if (resource.type === 'document') {
          const siteUrl = resource.document.metadata?.siteUrl
          if (siteUrl) destinationHosts.add(siteUrl)
        }
      } catch (error) {
        console.error('Error loading site resource for pushing to the siteUrl', uid, error)
        reportError(error, {
          feature: 'push-resource',
          operation: 'resolve-site-host',
          uid,
          resourceId: id.id,
          onlyPushToHost,
        })
      }
    }),
  )

  // console.log('== publish 3 == destinationHosts', destinationHosts)

  let status: PushResourceStatus = {
    hosts: Array.from(destinationHosts).map((host) => ({
      host,
      status: 'pending',
      message: undefined,
    })),
  }

  onStatusChange?.(status)

  function updateHostStatus(
    host: string,
    newStatus: 'success' | 'error' | 'pending',
    message: string,
    peerId?: string,
  ) {
    const hostStatus = status.hosts.find((h) => h.host === host)
    if (hostStatus) {
      status = {
        ...status,
        hosts: status.hosts.map((h) => {
          if (h.host === host) {
            return {
              ...h,
              status: newStatus,
              message: message,
              peerId: peerId,
            }
          }
          return h
        }),
      }
    }
    onStatusChange?.(status)
  }
  function updatePeerStatus(peerId: string, newStatus: 'success' | 'error' | 'pending', message: string) {
    status = {
      ...status,
      hosts: status.hosts.map((h) => {
        if (h.peerId === peerId) {
          return {
            ...h,
            status: newStatus,
            message: message,
          }
        }
        return h
      }),
    }
    onStatusChange?.(status)
  }

  const addrsForPeer = new Map<string, string[]>()
  // step 3. gather all the peerIds for these sites.
  await Promise.all(
    Array.from(destinationHosts).map(async (host) => {
      try {
        updateHostStatus(host, 'pending', 'Connecting...')
        const config = await client.web.configOfHost.query({
          host,
          timeout: 10_000,
        })
        if (config.peerId) {
          addrsForPeer.set(config.peerId, config.addrs)
          // technically this is not connected via libp2p yet, but the user doesn't need to know that. If the peerId is found, we can assume that the connection is successful for UX purposes.
          updateHostStatus(host, 'pending', 'Pushing...', config.peerId)
        }
      } catch (error) {
        console.error('Error getting peerId for host', host, error)
        updateHostStatus(host, 'error', (error as Error).message)
        reportError(error, {
          feature: 'push-resource',
          operation: 'resolve-peer',
          host,
          resourceId: id.id,
          onlyPushToHost,
        })
      }
    }),
  )

  // step 4. push this resource to all the sites.
  // - the daemon will automatically connect, and will push all the relevant materials to the destination peers
  // console.log('== publish 4 == pushing to peers', peerIds)
  const resourceIdToPush = resource.type === 'comment' ? getCommentTargetId(resource.comment) : id
  if (!resourceIdToPush) {
    console.error('Could not determine resource ID to push', resource)
    throw new Error('Could not determine resource ID to push')
  }

  const peerIdsToPush = new Set<string>()
  status.hosts.forEach(({peerId}) => {
    if (peerId) peerIdsToPush.add(peerId)
  })

  if (!peerIdsToPush.size) {
    console.error('No peers found to push to', {
      resource,
      destinationHosts,
    })
    const hostStatuses = status.hosts.map(({host, status, message}) => ({host, status, message}))
    reportError(new Error('Failed to connect to any spaces.'), {
      feature: 'push-resource',
      operation: 'no-peers',
      resourceId: id.id,
      onlyPushToHost,
      destinationHosts: Array.from(destinationHosts),
      hostStatuses,
    })
    throw new Error('Failed to connect to any spaces.')
  }

  const pushResourceUrl = hmIdToURL({
    ...resourceIdToPush,
    blockRef: null,
    blockRange: null,
  })
  // console.log('== publish 4 == pushing to peers', pushResourceUrl, peerIds)

  await Promise.all(
    Array.from(peerIdsToPush).map(async (peerId, syncDebugId) => {
      let lastProgress: AnnounceBlobsProgress | undefined = undefined
      const addrs = addrsForPeer.get(peerId)
      if (!addrs) {
        updatePeerStatus(peerId, 'error', 'No addresses found for peer')
      }
      try {
        const pushProgress = grpcClient.resources.pushResourcesToPeer({
          addrs,
          recursive: true,
          resources: [pushResourceUrl],
        })
        for await (const progress of pushProgress) {
          // console.log(`== publish ${syncDebugId} == progress`, JSON.stringify(toPlainMessage(progress)))
          updatePeerStatus(peerId, 'pending', `Pushing ${progress.blobsProcessed}/${progress.blobsWanted}`)
          lastProgress = progress
        }
        // console.log(`== publish ${syncDebugId} == DONE =====`)
        updatePeerStatus(peerId, 'success', 'Done')
      } catch (error) {
        console.error(`== publish ${syncDebugId} == Error pushing to peer`, peerId, error)
        updatePeerStatus(peerId, 'error', (error as Error).message)
        const hostEntry = status.hosts.find((h) => h.peerId === peerId)
        reportError(error, {
          feature: 'push-resource',
          operation: 'push-to-peer',
          host: hostEntry?.host,
          peerId,
          resourceId: id.id,
          pushResourceUrl,
          onlyPushToHost,
        })
      }
      // console.log(`== publish ${syncDebugId} == lastProgress`, lastProgress)
      // if (lastProgress?.peersFailed ?? 0 > 0) {
      //   updatePeerStatus(peerId, 'error', 'Failed to push to site.')
      // }
    }),
  )

  return true
}

export function usePushResource() {
  const universalClient = useUniversalClient()
  const gwUrl = useGatewayUrl().data || DEFAULT_GATEWAY_URL
  return (id: UnpackedHypermediaId, onlyPushToHost?: string, onStatusChange?: (status: PushResourceStatus) => void) =>
    pushResource(universalClient, gwUrl, id, onlyPushToHost, onStatusChange)
}

// Auto-link helpers moved to ./auto-link-parent.ts so tests can import them
// without pulling in the editor bundle via documents.ts.
export {autoLinkParentAfterPublish, documentContainsLinkToChild, documentHasSelfQuery} from './auto-link-parent'
export type {AutoLinkParentResult} from './auto-link-parent'

export function useListSite(id?: UnpackedHypermediaId) {
  return useQuery({
    queryKey: [queryKeys.DOC_LIST_DIRECTORY, id?.uid, 'ALL'],
    queryFn: async () => {
      if (!id) return []
      const res = await grpcClient.documents.listDocuments({
        account: id.uid,
        pageSize: BIG_INT,
      })
      const docs = res.documents
        .map((d) => prepareHMDocumentInfo(d))
        .filter((doc) => {
          return doc.path.length > 0
        })
      return docs
    },
  })
}

function observeBlocks(
  editor: BlockNoteEditor,
  // @ts-expect-error
  blocks: Array<EditorBlock<typeof hmBlockSchema>>,
  onChange: () => void,
) {
  blocks.forEach((block, index) => {
    if (block.type == 'imagePlaceholder' && block.props.src) {
      editor.updateBlock(block, {
        type: 'image',
        props: {
          src: block.props.src,
          name: block.props.name,
        },
      })
      onChange()
    }

    if (block.children) {
      observeBlocks(editor, block.children, onChange)
    }
  })
}

export function useListProfileDocuments() {
  return useQuery({
    queryFn: async () => {
      const res = await grpcClient.documents.listRootDocuments({
        pageSize: BIG_INT,
      })
      return res.documents.map(toPlainMessage)
    },
    queryKey: [queryKeys.LIST_ROOT_DOCUMENTS],
  })
}

function fillEmptyQueryBlocks(blocks: EditorBlock[], destinationId: UnpackedHypermediaId): EditorBlock[] {
  return blocks.map((block) => {
    if (block.type === 'query') {
      const queryIncludes = JSON.parse(block.props.queryIncludes || '[{"space":"","path":"","mode":"Children"}]')

      // Fill empty space with destination
      if (!queryIncludes[0]?.space || queryIncludes[0]?.space === '') {
        queryIncludes[0] = {
          space: destinationId.uid,
          path: destinationId.path?.join('/') || '',
          mode: queryIncludes[0]?.mode || 'Children',
        }

        block = {
          ...block,
          props: {
            ...block.props,
            queryIncludes: JSON.stringify(queryIncludes),
          },
        }
      }
    }

    // Recursively process children
    if (block.children?.length) {
      block = {
        ...block,
        children: fillEmptyQueryBlocks(block.children, destinationId),
      }
    }

    return block
  })
}

function removeTrailingBlocks(blocks: Array<EditorBlock>) {
  let trailedBlocks = [...blocks]
  while (true) {
    let lastBlock = trailedBlocks[trailedBlocks.length - 1]
    if (!lastBlock) break
    if (lastBlock.type == 'paragraph' && lastBlock.content.length == 0 && lastBlock.children.length == 0) {
      trailedBlocks.pop()
    } else {
      break
    }
  }
  return trailedBlocks
}

export function useCreateDraft(
  draftParams: {
    locationUid?: HMDraftMeta['locationUid']
    locationPath?: HMDraftMeta['locationPath']
    editUid?: HMDraftMeta['editUid']
    editPath?: HMDraftMeta['editPath']
    deps?: HMDraftContent['deps']
  } = {},
) {
  const navigate = useNavigate('push')
  const selectedAccountId = useSelectedAccountId()

  return async ({
    visibility,
    initialMetadata,
    initialContent,
    initialSchemaDraft,
    location,
  }: {
    visibility?: HMResourceVisibility
    initialMetadata?: HMDraft['metadata']
    initialContent?: EditorBlock[]
    /** A working schema for a draft whose document defines a type (New Schema, Extend Schema). */
    initialSchemaDraft?: Record<string, any>
    /** Call-time location override, for flows that pick the destination in a dialog. */
    location?: {locationUid?: HMDraftMeta['locationUid']; locationPath?: HMDraftMeta['locationPath']}
  } = {}) => {
    const hasInitialData =
      initialMetadata !== undefined || initialContent !== undefined || initialSchemaDraft !== undefined
    const plan = computeNewDraftParams(
      visibility,
      location ? {...draftParams, ...location} : draftParams,
      selectedAccountId ?? undefined,
      () => nanoid(10),
      () => nanoid(21),
      hasInitialData,
    )
    if (!plan) return
    if (visibility !== 'PRIVATE' && plan.routeId.path?.length) {
      const parent = await desktopUniversalClient.request(
        'Resource',
        hmId(plan.routeId.uid, {path: plan.routeId.path.slice(0, -1)}),
      )
      if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
        throw new Error('Publish the parent document before creating children')
    }
    if (plan.shouldWrite) {
      if (visibility === 'PRIVATE') rememberDraftReturnParentId(plan.draftId, hmId(plan.routeId.uid))
      await client.drafts.write.mutate({
        ...plan.writeParams,
        signingAccount: selectedAccountId ?? undefined,
        metadata: initialMetadata ?? {},
        content: initialContent ?? [],
        schemaDraft: initialSchemaDraft,
        deps: plan.writeParams.deps ?? [],
      })
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, plan.routeId.uid])
      invalidateQueries([queryKeys.DRAFTS_LIST])
    } else {
      rememberReservedLazyDraftId(plan.draftId)
    }
    navigate({key: 'document', id: plan.routeId})
  }
}

export function useForkDocument() {
  const push = usePushResource()
  const universalClient = useUniversalClient()
  return useMutation({
    mutationFn: async ({
      from,
      to,
      signingAccountId,
      origin,
    }: {
      from: UnpackedHypermediaId
      to: UnpackedHypermediaId
      signingAccountId: string
      origin?: DocumentCardActionOrigin
    }) => {
      if (!universalClient.getSigner) throw new Error('Signing not available')
      // Follows redirects so a republished path can be forked: the fork points at the content
      // the path currently re-publishes. The fresh generation lets the fork supersede any
      // redirect Ref already sitting at the destination path.
      const {document: doc} = await followToDocument(universalClient as unknown as SeedClient, from)
      const signer = universalClient.getSigner(signingAccountId)
      const refInput = await createVersionRef(
        {
          space: to.uid,
          path: hmIdPathToEntityQueryPath(to.path),
          genesis: doc.generationInfo?.genesis ?? doc.genesis,
          version: doc.version,
          generation: Date.now(),
        },
        signer,
      )

      let pendingJobId: string | undefined
      if (to.path?.length) {
        const parentId = hmId(to.uid, {path: to.path.slice(0, -1)})
        const parent = await universalClient.request('Resource', parentId)
        if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
          throw new Error('Destination parent must be published and public')
        const queued = await client.documentCardCleanup.enqueue
          .mutate({
            operation: 'add',
            parentDocumentId: parentId.id,
            targetDocumentId: to.id,
            signingAccountUid: signingAccountId,
            awaitingPrimary: {
              documentId: to.id,
              expectedType: 'document',
              expectedVersion: doc.version,
              expectedGenesis: doc.genesis,
            },
          })
          .catch((error) => {
            console.error('Could not persist fork parent maintenance', error)
            toast.error('Parent maintenance could not be saved; please review the fork parent manually.')
          })
        pendingJobId = queued?.jobId
      }
      await universalClient.publish(refInput)
      if (pendingJobId) await client.documentCardCleanup.release.mutate({jobId: pendingJobId}).catch(console.error)

      push(from)
      push(to)
    },
  })
}

type PlannedMove = {
  from: UnpackedHypermediaId
  to: UnpackedHypermediaId
  isSubdocumentMove: boolean
}

type MoveRefBundle = {
  sourceId: UnpackedHypermediaId
  targetId: UnpackedHypermediaId
  isSubdocumentMove: boolean
  versionRefOperation: Record<string, unknown>
  versionRefInput: HMPublishBlobsInput
  redirectRefOperation: Record<string, unknown>
  redirectRefInput: HMPublishBlobsInput
}

function movePathLabel(id: UnpackedHypermediaId) {
  return id.path?.join('/') || '/'
}

function moveScopeLabel(isSubdocumentMove: boolean) {
  return isSubdocumentMove ? 'subdocument' : 'document'
}

function logMoveRefBlob({
  kind,
  sourceId,
  targetId,
  isSubdocumentMove,
  refInput,
  publishInput,
}: {
  kind: 'version' | 'redirect'
  sourceId: UnpackedHypermediaId
  targetId: UnpackedHypermediaId
  isSubdocumentMove: boolean
  refInput: Record<string, unknown>
  publishInput: HMPublishBlobsInput
}) {
  // const moveScope = moveScopeLabel(isSubdocumentMove)
  // console.groupCollapsed(
  //   `[move-document] created ${kind} ref blob for ${moveScope}: ${movePathLabel(sourceId)} -> ${movePathLabel(
  //     targetId,
  //   )}`,
  // )
  // console.log(`[move-document] move scope`, moveScope)
  // console.log(`[move-document] sourceId`, sourceId)
  // console.log(`[move-document] targetId`, targetId)
  // console.log(`[move-document] ref operation`, refInput)
  // console.log(`[move-document] publish input`, publishInput)
  // console.log(
  //   `[move-document] ref blob bytes`,
  //   publishInput.blobs.map((blob, index) => ({
  //     index,
  //     cid: blob.cid,
  //     data: blob.data,
  //     bytes: Array.from(blob.data),
  //   })),
  // )
  // console.groupEnd()
}

async function createDocumentMoveRefs({
  sourceId,
  targetId,
  isSubdocumentMove,
  doc,
  signer,
  sourceCapabilityId,
  targetCapabilityId,
  sourceRedirect,
  originalId,
}: {
  sourceId: UnpackedHypermediaId
  targetId: UnpackedHypermediaId
  isSubdocumentMove: boolean
  doc: HMDocument
  signer: HMSigner
  sourceCapabilityId?: string
  targetCapabilityId?: string
  /** The redirect (if any) currently at the source, from following it to `doc`. */
  sourceRedirect: {republish: boolean; target: UnpackedHypermediaId} | null
  /** The address `doc` really lives at — the republish target when the source is a republish. */
  originalId: UnpackedHypermediaId
}): Promise<MoveRefBundle> {
  // console.log(`[move-document] creating move refs`, {
  //   moveScope: moveScopeLabel(isSubdocumentMove),
  //   sourceId,
  //   targetId,
  //   doc,
  // })
  // The behavior — fork vs. move-a-republish, and the "already moved" guard — is a pure decision
  // extracted to document-relocation.ts so it can be unit-tested without signing/publishing.
  const {destination: versionRefOperation, sourceRedirect: redirectRefOperation} = getDocumentMoveRefOperations({
    sourceId,
    targetId,
    doc,
    sourceRedirect,
    originalId,
    sourceCapabilityId,
    targetCapabilityId,
  })
  const versionRefInput =
    versionRefOperation.kind === 'republish'
      ? await createRedirectRef(versionRefOperation, signer)
      : await createVersionRef(versionRefOperation, signer)
  logMoveRefBlob({
    kind: versionRefOperation.kind === 'republish' ? 'redirect' : 'version',
    sourceId,
    targetId,
    isSubdocumentMove,
    refInput: versionRefOperation,
    publishInput: versionRefInput,
  })

  const redirectRefInput = await createRedirectRef(redirectRefOperation, signer)
  logMoveRefBlob({
    kind: 'redirect',
    sourceId,
    targetId,
    isSubdocumentMove,
    refInput: redirectRefOperation,
    publishInput: redirectRefInput,
  })

  return {
    sourceId,
    targetId,
    isSubdocumentMove,
    versionRefOperation,
    versionRefInput,
    redirectRefOperation,
    redirectRefInput,
  }
}

export async function resolveWriteCapabilityId(signingAccountId: string, id: UnpackedHypermediaId) {
  if (signingAccountId === id.uid) return ''
  const capabilities = await grpcClient.accessControl.listCapabilities({
    account: id.uid,
    path: hmIdPathToEntityQueryPath(id.path || []),
    pageSize: BIG_INT,
  })
  const capability = capabilities.capabilities.find((cap) => cap.delegate === signingAccountId)
  if (!capability?.id) throw new Error('Could not find write capability for selected account')
  return capability.id
}

function getDocumentParentId(id: UnpackedHypermediaId) {
  const path = id.path || []
  if (!path.length) return null
  return hmId(id.uid, {path: path.slice(0, -1)})
}

function pathsEqual(left: string[] | null | undefined, right: string[] | null | undefined) {
  const a = left || []
  const b = right || []
  return a.length === b.length && a.every((segment, index) => segment === b[index])
}

async function retargetDraftAfterPublishedMove(from: UnpackedHypermediaId, to: UnpackedHypermediaId) {
  const existingDraft = await client.drafts.findByEdit.query({editUid: from.uid, editPath: from.path || []})
  if (!existingDraft?.id) return null
  const draft = await client.drafts.get.query(existingDraft.id)
  if (!draft) return null
  const fromParent = getDocumentParentId(from)
  const toParent = getDocumentParentId(to)
  const shouldMoveLocation =
    !!fromParent &&
    !!toParent &&
    draft.locationUid === fromParent.uid &&
    pathsEqual(draft.locationPath, fromParent.path || [])

  await client.drafts.write.mutate({
    ...draft,
    id: draft.id,
    locationUid: shouldMoveLocation ? toParent!.uid : draft.locationUid,
    locationPath: shouldMoveLocation ? toParent!.path || [] : draft.locationPath,
    editUid: to.uid,
    editPath: to.path || [],
    metadata: draft.metadata,
    content: draft.content,
    deps: draft.deps,
    navigation: draft.navigation,
    visibility: draft.visibility,
  })
  invalidateQueries([queryKeys.DRAFT, draft.id])
  invalidateQueries([queryKeys.DRAFTS_LIST])
  invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, from.uid])
  invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, to.uid])
  return draft.id
}

export function useMoveDraft() {
  return useMutation({
    mutationFn: async ({
      draftId,
      from,
      to,
      origin,
    }: {
      draftId: string
      from: UnpackedHypermediaId
      to: UnpackedHypermediaId
      signingAccountId: string
      origin?: DocumentCardActionOrigin
    }) => {
      const draft = await client.drafts.get.query(draftId)
      if (!draft) throw new Error(`Draft ${draftId} not found`)
      const toParent = getDocumentParentId(to)
      if (!toParent) throw new Error('Choose a destination location.')
      const fromParent = draft.locationUid
        ? hmId(draft.locationUid, {path: draft.locationPath || []})
        : getDocumentParentId(from)

      await client.drafts.write.mutate({
        ...draft,
        id: draft.id,
        locationUid: toParent.uid,
        locationPath: toParent.path || [],
        editUid: to.uid,
        editPath: to.path || [],
        metadata: draft.metadata,
        content: draft.content,
        deps: draft.deps,
        navigation: draft.navigation,
        visibility: draft.visibility,
      })

      await moveDraftCardBetweenParentDrafts({
        draftId,
        fromParentId: fromParent,
        toParentId: toParent,
        sourceBlockId: origin?.embedBlockId,
      })

      return {draftId, from, to, fromParent, toParent}
    },
    onSuccess: ({draftId, from, to, fromParent, toParent}) => {
      invalidateQueries([queryKeys.DRAFT, draftId])
      invalidateQueries([queryKeys.DRAFTS_LIST])
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, from.uid])
      invalidateQueries([queryKeys.DRAFTS_LIST_ACCOUNT, to.uid])
      if (fromParent) invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, fromParent.id])
      invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, toParent.id])
      invalidateQueries([queryKeys.ENTITY, from.id])
      invalidateQueries([queryKeys.ENTITY, to.id])
      invalidateQueries([queryKeys.RESOLVED_ENTITY, from.id])
      invalidateQueries([queryKeys.RESOLVED_ENTITY, to.id])
    },
  })
}

export function useMoveDocument() {
  const push = usePushResource()
  const universalClient = useUniversalClient()
  const broadcastWindowEvent = useBroadcastWindowEvent()
  return useMutation({
    mutationFn: async ({
      from,
      to,
      signingAccountId,
      origin,
    }: {
      from: UnpackedHypermediaId
      to: UnpackedHypermediaId
      signingAccountId: string
      origin?: DocumentCardActionOrigin
    }) => {
      if (!universalClient.getSigner) throw new Error('Signing not available')
      if (to.path?.length) {
        const parent = await universalClient.request('Resource', hmId(to.uid, {path: to.path.slice(0, -1)}))
        if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
          throw new Error('Destination parent must be published and public')
      }
      const signer = universalClient.getSigner(signingAccountId)
      const sourceCapabilityId = await resolveWriteCapabilityId(signingAccountId, from)
      const targetCapabilityId = await resolveWriteCapabilityId(signingAccountId, to)
      const fromPath = from.path || []
      const toPath = to.path || []
      const listedDocs = await grpcClient.documents.listDocuments({
        account: from.uid,
        pageSize: BIG_INT,
      })
      const childMoves: PlannedMove[] = listedDocs.documents
        .map((item) => prepareHMDocumentInfo(item))
        .filter((doc) => !doc.redirectInfo)
        .map((doc) => doc.path)
        .filter((path) => isChildDocumentPath(path, fromPath))
        .sort((a, b) => a.length - b.length)
        .map((path) => ({
          from: hmId(from.uid, {path}),
          to: hmId(to.uid, {path: getMovedChildPath(path, fromPath, toPath)}),
          isSubdocumentMove: true,
        }))
      const moves: PlannedMove[] = [{from, to, isSubdocumentMove: false}, ...childMoves]
      // Check every destination before publishing any part of a recursive move.
      await Promise.all(
        moves.map(async (move) => {
          const destination = await universalClient.request('Resource', hmId(move.to.uid, {path: move.to.path}))
          if (!canUseDocumentDestination(destination, move.from))
            throw new Error(`A document already exists at ${move.to.id}, or its availability could not be verified.`)
        }),
      )
      // console.log(`[move-document] planned subdocument moves`, {count: childMoves.length, childMoves})
      // console.log(`[move-document] recursive move plan`, {from, to, childMoves, moves})
      // console.log(`[move-document] loading source documents`, {count: moves.length, moves})
      const moveResources = await Promise.all(
        moves.map(async ({from: sourceId, to: targetId, isSubdocumentMove}) => {
          // console.log(`[move-document] loading source document`, {
          //   moveScope: moveScopeLabel(isSubdocumentMove),
          //   sourceId,
          //   targetId,
          // })
          // Follows redirects so a redirected source can be moved: the destination receives the
          // content the source currently presents. `redirect` tells us the source's kind (a
          // republish moves as a republish) and `targetId` is where that content really lives.
          const {
            document: doc,
            redirect,
            targetId: originalId,
          } = await followToDocument(universalClient as unknown as SeedClient, sourceId)
          if (!doc.generationInfo) throw new Error('No generation info for document')
          // console.log(`[move-document] loaded source document`, {
          //   moveScope: moveScopeLabel(isSubdocumentMove),
          //   sourceId,
          //   targetId,
          //   version: doc.version,
          //   generationInfo: doc.generationInfo,
          // })
          return {from: sourceId, to: targetId, isSubdocumentMove, doc, redirect, originalId}
        }),
      )

      // console.log(`[move-document] creating ref bundles`, {count: moveResources.length})
      const moveRefBundles = []
      for (const {from: sourceId, to: targetId, isSubdocumentMove, doc, redirect, originalId} of moveResources) {
        const moveRefs = await createDocumentMoveRefs({
          sourceId,
          targetId,
          isSubdocumentMove,
          doc,
          signer,
          sourceCapabilityId,
          targetCapabilityId,
          sourceRedirect: redirect,
          originalId,
        })
        moveRefBundles.push(moveRefs)
      }

      // console.log(`[move-document] publishing move ref bundles`, {
      //   count: moveRefBundles.length,
      //   moveRefBundles,
      // })
      const reconciliationInputs = getDocumentCardReconciliationInputsForMoves({
        moves: moveResources,
        signingAccountUid: signingAccountId,
        sourceCapabilityId,
        targetCapabilityId,
      })
      if (origin)
        reconciliationInputs.push({
          operation: 'remove',
          sourceDocumentId: from.id,
          parentDocumentId: origin.parentDocumentId.id,
          targetBlockId: origin.embedBlockId,
          signingAccountUid: signingAccountId,
        } as any)
      const pendingJobs: string[] = []
      for (const reconciliationInput of reconciliationInputs) {
        const movedDocument = moveResources.find((move) => move.from.id === reconciliationInput.sourceDocumentId)
        const queued = await client.documentCardCleanup.enqueue
          .mutate({
            ...reconciliationInput,
            awaitingPrimary: {
              documentId: movedDocument?.from.id || from.id,
              expectedType: 'redirect',
              targetDocumentId: movedDocument?.to.id || to.id,
              expectedGenesis: movedDocument?.doc.genesis || moveResources[0]?.doc.genesis,
            },
          } as any)
          .catch((error) => {
            console.error('Document saved, but parent maintenance could not be queued', error)
            toast.error('Document saved. Parent maintenance could not be saved; please review its parent links.')
          })
        if (queued?.jobId) pendingJobs.push(queued.jobId)
      }
      for (const moveRefs of moveRefBundles) {
        // const moveScope = moveScopeLabel(moveRefs.isSubdocumentMove)
        // console.groupCollapsed(
        //   `[move-document] publishing ${moveScope} move: ${movePathLabel(moveRefs.sourceId)} -> ${movePathLabel(
        //     moveRefs.targetId,
        //   )}`,
        // )
        // console.log(`[move-document] publishing version ref`, {
        //   moveScope,
        //   sourceId: moveRefs.sourceId,
        //   targetId: moveRefs.targetId,
        //   publishInput: moveRefs.versionRefInput,
        // })
        await universalClient.publish(moveRefs.versionRefInput)
        // console.log(`[move-document] published version ref`, {
        //   moveScope,
        //   sourceId: moveRefs.sourceId,
        //   targetId: moveRefs.targetId,
        //   versionRefOperation: moveRefs.versionRefOperation,
        // })
        // console.log(`[move-document] publishing redirect ref`, {
        //   moveScope,
        //   sourceId: moveRefs.sourceId,
        //   targetId: moveRefs.targetId,
        //   publishInput: moveRefs.redirectRefInput,
        // })
        await universalClient.publish(moveRefs.redirectRefInput)
        // console.log(`[move-document] published redirect ref`, {
        //   moveScope,
        //   sourceId: moveRefs.sourceId,
        //   targetId: moveRefs.targetId,
        //   redirectRefOperation: moveRefs.redirectRefOperation,
        // })
        // console.log(`[move-document] pushing moved source and target`, {
        //   moveScope,
        //   sourceId: moveRefs.sourceId,
        //   targetId: moveRefs.targetId,
        // })
        push(moveRefs.sourceId)
        push(moveRefs.targetId)
        // console.groupEnd()
      }
      await retargetDraftAfterPublishedMove(from, to).catch((error) => {
        console.error('Document moved, but its draft location needs review', error)
        toast.error('Document moved. Its local draft location needs manual review.')
      })

      for (const jobId of pendingJobs) await client.documentCardCleanup.release.mutate({jobId}).catch(console.error)
      // console.log(`[move-document] recursive move complete`, {moves})

      return moves
    },
    onSuccess: (moves, {from, to}) => {
      const idsToInvalidate = moves || [{from, to}]
      invalidateQueries([queryKeys.DOC_LIST_DIRECTORY], {refetchType: 'all'})
      idsToInvalidate.forEach(({from: sourceId, to: targetId}) => {
        invalidateQueries([queryKeys.ENTITY, sourceId.id])
        invalidateQueries([queryKeys.ENTITY, targetId.id])
        invalidateQueries([queryKeys.RESOLVED_ENTITY, sourceId.id])
        invalidateQueries([queryKeys.RESOLVED_ENTITY, targetId.id])
        invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, sourceId.id])
        invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, targetId.id])
        getParentPaths(sourceId.path).forEach((path) => {
          const parentId = hmId(sourceId.uid, {path})
          invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, parentId.id])
          invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, parentId.id])
        })
        getParentPaths(targetId.path).forEach((path) => {
          const parentId = hmId(targetId.uid, {path})
          invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, parentId.id])
          invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, parentId.id])
        })
      })
      invalidateQueries([queryKeys.SEARCH])
      invalidateQueries([queryKeys.LIST_ROOT_DOCUMENTS])
    },
  })
}

export function useRepublishDocument() {
  const push = usePushResource()
  const universalClient = useUniversalClient()
  const broadcastWindowEvent = useBroadcastWindowEvent()
  return useMutation({
    mutationFn: async ({
      from,
      to,
      signingAccountId,
      origin,
    }: {
      from: UnpackedHypermediaId
      to: UnpackedHypermediaId
      signingAccountId: string
      origin?: DocumentCardActionOrigin
    }) => {
      if (!universalClient.getSigner) throw new Error('Signing not available')
      if (to.path?.length) {
        const parent = await universalClient.request('Resource', hmId(to.uid, {path: to.path.slice(0, -1)}))
        if (parent.type !== 'document' || !parent.document.version || parent.document.visibility === 'PRIVATE')
          throw new Error('Destination parent must be published and public')
      }

      const signer = universalClient.getSigner(signingAccountId)
      // Follows redirects so an already-republished doc can be republished elsewhere too.
      const {document: doc} = await followToDocument(universalClient as unknown as SeedClient, from)
      if (!doc.generationInfo) throw new Error('No generation info for document')
      const capabilityId = await resolveWriteCapabilityId(signingAccountId, to)
      const refOperation = createRepublishRefOperation({
        sourceId: from,
        destinationId: to,
        sourceDocument: doc,
        capabilityId,
      })
      const refInput = await createRedirectRef(refOperation, signer)
      let pendingJobId: string | undefined
      const reconciliationInput = getDocumentCardReconciliationInputForRepublish({
        to,
        signingAccountUid: signingAccountId,
        capabilityId,
      })
      if (reconciliationInput) {
        const queued = await client.documentCardCleanup.enqueue
          .mutate({
            ...reconciliationInput,
            awaitingPrimary: {
              documentId: to.id,
              expectedType: 'redirect',
              targetDocumentId: from.id,
              expectedGenesis: doc.genesis,
            },
          } as any)
          .catch((error) => {
            console.error('Document saved, but parent maintenance could not be queued', error)
            toast.error('Document saved. Parent maintenance could not be saved; please review its parent links.')
          })
        pendingJobId = queued?.jobId
      }
      await universalClient.publish(refInput)
      push(from)
      push(to)
      if (pendingJobId) await client.documentCardCleanup.release.mutate({jobId: pendingJobId}).catch(console.error)
      return {from, to}
    },
    onSuccess: ({from, to}) => {
      invalidateQueries([queryKeys.ENTITY, from.id])
      invalidateQueries([queryKeys.ENTITY, to.id])
      invalidateQueries([queryKeys.RESOLVED_ENTITY, from.id])
      invalidateQueries([queryKeys.RESOLVED_ENTITY, to.id])
      invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, from.id])
      invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, to.id])
      getParentPaths(to.path).forEach((path) => {
        const parentId = hmId(to.uid, {path})
        invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, parentId.id])
        invalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, parentId.id])
      })
      invalidateQueries([queryKeys.SEARCH])
      invalidateQueries([queryKeys.LIST_ROOT_DOCUMENTS])
    },
  })
}

export function getDraftEditId(
  draftData?: {
    destinationUid: string | undefined
    destinationPath: string[] | undefined
    isNewChild: boolean | undefined
  } | null,
): UnpackedHypermediaId | undefined {
  if (!draftData) return undefined
  if (draftData.isNewChild) {
    return undefined
  } else if (!draftData.destinationUid) {
    return undefined
  } else {
    return hmId(draftData.destinationUid, {
      path: draftData.destinationPath,
    })
  }
}

export function useSiteNavigationItems(
  siteHomeEntity: HMResourceFetchResult | undefined | null,
): DocNavigationItem[] | null {
  if (!siteHomeEntity) return null
  const navNode = siteHomeEntity.document?.detachedBlocks?.navigation
  const navItems: DocNavigationItem[] = navNode
    ? navNode.children
        ?.map((itemBlock) => {
          if (itemBlock.block.type !== 'Link') return null
          const id = unpackHmId(itemBlock.block.link)
          return {
            key: itemBlock.block.id,
            id: id || undefined,
            webUrl: id ? undefined : itemBlock.block.link,
            isPublished: true,
            metadata: {
              name: itemBlock.block.text || '?',
            },
          } satisfies DocNavigationItem
        })
        .filter((b) => !!b) || []
    : []
  return navItems
}
