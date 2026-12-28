import {
  parentPlacementStatus,
  TRIGGER_OUTSIDE_HOST_ERROR,
  DocumentPlacementRefusedError,
} from '@seed-hypermedia/client/document-placement'
import {HM_TRIGGER_TYPE} from '@seed-hypermedia/client/app-types'
import {followRedirects} from '@seed-hypermedia/client/document-state'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from './entity-id-url'
import type {UniversalClient} from '../universal-client'

/** Read-only preflight; write permission belongs to the worker only if it actually mutates the parent. */
export async function preflightPublicationPlacement(
  client: Pick<UniversalClient, 'request'>,
  childId: UnpackedHypermediaId,
  childType?: unknown,
) {
  const path = childId.path ?? []
  if (!path.length) {
    if (childType === HM_TRIGGER_TYPE) throw new DocumentPlacementRefusedError(TRIGGER_OUTSIDE_HOST_ERROR)
    return 'none' as const
  }
  const parentId = hmId(childId.uid, {path: path.slice(0, -1)})
  const parent = await followRedirects(client, {...parentId, latest: true})
  if (parent.resource.type !== 'document') {
    if (childType === HM_TRIGGER_TYPE) throw new DocumentPlacementRefusedError(TRIGGER_OUTSIDE_HOST_ERROR)
    // Keep the existing missing-parent behavior: publication can proceed with durable maintenance.
    return 'missing' as const
  }
  return parentPlacementStatus(parent.resource.document, parent.targetId, childId, childType)
}
