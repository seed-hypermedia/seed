import {HMDocument, HMDocumentInfo, HMDocumentInfoResult, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {invalidateQueries, setQueriesDataByKey, updateQueriesDataByKey} from './query-client'
import {documentInfoQueryKey, isDocumentInfoQueryKey, queryKeys} from './query-keys'

/**
 * Core cache invalidation after a successful document publish.
 * Shared between web and desktop — both platforms call this to update
 * TanStack Query cache so the UI reflects the new document immediately.
 *
 * Desktop extends this with additional invalidations (parent directories,
 * citations, interaction summaries) via its own onSuccess handler.
 */
export function invalidateAfterPublish(docId: UnpackedHypermediaId, newDocument: HMDocument) {
  const resultId = {...docId, version: newDocument.version}
  // Write the freshly published document straight into the ENTITY cache (this
  // matches all ENTITY queries for the doc, including the "latest" one). The
  // document's indexed info shares the prefix but isn't a resource, so it's
  // refetched instead of overwritten.
  setQueriesDataByKey(
    [queryKeys.ENTITY, docId.id],
    {
      type: 'document' as const,
      document: newDocument,
      id: resultId,
    },
    (key) => !isDocumentInfoQueryKey(key),
  )
  // The sidebar reads navigation from the info, so carry the published Cards over
  // now instead of waiting for the refetch.
  if (newDocument.navigationCards) {
    const navigationCards = newDocument.navigationCards
    updateQueriesDataByKey(documentInfoQueryKey(docId.id), (info) => {
      const typed = info as HMDocumentInfoResult | undefined
      return typed && typed.type === 'document' ? {...(typed as HMDocumentInfo), navigationCards} : typed
    })
  }
  invalidateQueries(documentInfoQueryKey(docId.id))
  // Deliberately DO NOT invalidate the ENTITY query for this doc: it would
  // refetch "latest" from the daemon whose latest pointer can still lag right
  // after publish (especially on web against a remote daemon), returning the
  // pre-publish version and clobbering the fresh document we just wrote — which
  // made views that don't navigate on publish (e.g. :metadata) show stale values
  // and an "older version" warning until a manual refresh. The setQueriesDataByKey
  // above already provides the up-to-date document.
  invalidateQueries([queryKeys.ACCOUNT, docId.uid])
  invalidateQueries([queryKeys.RESOLVED_ENTITY, docId.id])
  invalidateQueries([queryKeys.ACTIVITY_FEED])
  // Collection tables are backed by the combined QueryBlock endpoint rather
  // than directory queries. Refetch inactive entries too so a collection that
  // is open in another window cannot remount with stale child metadata.
  invalidateQueries([queryKeys.QUERY_BLOCK], {refetchType: 'all'})
}
