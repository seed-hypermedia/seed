import {Outlet, useMatches} from '@remix-run/react'
import {createDocumentNavRoute} from '@shm/shared'
import {WebSiteProvider} from '@/providers'
import {WebResourcePage} from '@/web-resource-page'
import {WebCommenting} from '@/client-lazy'
import {getRootDocumentPayload} from '@/root-document-host'

export default function DocumentLayout() {
  const matches = useMatches()
  // Keep document chrome above both index and splat routes on custom hosts.
  const payload = getRootDocumentPayload(matches)
  if (payload) {
    return (
      <WebSiteProvider
        origin={payload.origin}
        originHomeId={payload.originHomeId}
        siteHost={payload.siteHost}
        dehydratedState={payload.dehydratedState}
        initialRoute={createDocumentNavRoute(
          payload.id,
          null,
          payload.panelParam,
          payload.openComment,
          payload.accountUid,
          payload.commentVersion,
          payload.replyCommentId,
        )}
      >
        <WebResourcePage docId={payload.id} CommentEditor={WebCommenting} ssrContentHTML={payload.ssrContentHTML} />
      </WebSiteProvider>
    )
  }
  return <Outlet />
}
