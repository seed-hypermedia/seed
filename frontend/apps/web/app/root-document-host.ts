import type {SiteDocumentPayload} from './loaders'
import {unwrap} from './wrapping'

export type RootDocumentPayload = SiteDocumentPayload & {
  panelParam?: string | null
  openComment?: string | null
  replyCommentId?: string | null
  commentVersion?: string | null
  accountUid?: string | null
}

/** Resolve plain document payloads for the shared index/splat layout. */
export function getRootDocumentPayload(matches: {id: string; data: unknown}[]): RootDocumentPayload | null {
  const match = matches.find(
    (candidate) => candidate.id === 'routes/_document._index' || candidate.id === 'routes/_document.$',
  )
  if (!match?.data) return null
  const payload = unwrap<RootDocumentPayload | string>(match.data)
  if (
    typeof payload !== 'object' ||
    !('id' in payload) ||
    !payload.id ||
    'kind' in payload ||
    ('isInspect' in payload && payload.isInspect) ||
    ('viewTerm' in payload && payload.viewTerm) ||
    ('discoveryPending' in payload && payload.discoveryPending) ||
    ('daemonError' in payload && payload.daemonError) ||
    ('agentView' in payload && payload.agentView) ||
    ('appView' in payload && payload.appView) ||
    ('toolCallId' in payload && payload.toolCallId)
  )
    return null
  return payload
}
