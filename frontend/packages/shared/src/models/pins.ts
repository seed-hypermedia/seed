import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {z} from 'zod'
import type {DocumentRoute, NavRoute, SiteSettingsTab} from '../routes'
import {parseAllDocumentsSearchParams} from '../utils/all-documents-view'
import {
  activitySlugToFilter,
  extractViewTermFromUrl,
  hmId,
  unpackHmId,
  viewTermToRouteKey,
  type ViewTerm,
} from '../utils/entity-id-url'

export const pinCommentSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    targetUrl: z.string(),
    authorAccountId: z.string(),
  })
  .strict()

export const pinRecordSchema = z
  .object({
    key: z.string(),
    url: z.string(),
    spaceUid: z.string(),
    createdAt: z.string(),
    order: z.number(),
    title: z.string().optional(),
    comment: pinCommentSchema.optional(),
  })
  .strict()

export const pinsStateSchema = z
  .object({
    pins: z.array(pinRecordSchema),
  })
  .strict()

export type PinComment = z.infer<typeof pinCommentSchema>
export type PinRecord = z.infer<typeof pinRecordSchema>
export type PinsState = z.infer<typeof pinsStateSchema>

type PinItemBase = {
  identityKey: string
  url: string
  spaceUid: string
  createdAt: string
  order: number
  title?: string
}

export type ResourcePinItem = PinItemBase & {
  type: 'document' | 'profile'
  id: UnpackedHypermediaId
  /** Resource whose URL carried the view wrapper. For site profiles this is the containing space. */
  contextId: UnpackedHypermediaId
  viewTerm: ViewTerm | null
  siteProfileAccountUid?: string
  attribute?: string
  activityFilter?: string
  feedTab?: string
  openCommentId?: string
  settingsTab?: string
  settingsDomain?: string
  agentView?: DocumentRoute['agentView']
  appView?: DocumentRoute['appView']
  toolCallId?: string
  agentSessionId?: string
  agentRunId?: string
  agentTriggerId?: string
  agentMemoryPath?: string
  allDocuments?: ReturnType<typeof parseAllDocumentsSearchParams>
}

export type CommentPinItem = PinItemBase & {
  type: 'comment'
  id: UnpackedHypermediaId
  viewTerm: null
  commentId: string
  commentTitle: string
  targetId: UnpackedHypermediaId
  authorAccountId: string
}

export type PinItem = ResourcePinItem | CommentPinItem

function stripVersionAndLatestParams(url: string): string {
  const hashStart = url.indexOf('#')
  const beforeHash = hashStart === -1 ? url : url.slice(0, hashStart)
  const hash = hashStart === -1 ? '' : url.slice(hashStart)
  const queryStart = beforeHash.indexOf('?')
  if (queryStart === -1) return url
  const base = beforeHash.slice(0, queryStart)
  const query = beforeHash.slice(queryStart + 1)
  const retained = query.split('&').filter((part) => {
    if (!part) return false
    const key = part.split('=')[0]
    return key !== 'v' && key !== 'l'
  })
  return `${base}${retained.length ? `?${retained.join('&')}` : ''}${hash}`
}

function searchParamsFromUrl(url: string): URLSearchParams {
  const hashStart = url.indexOf('#')
  const beforeHash = hashStart === -1 ? url : url.slice(0, hashStart)
  const queryStart = beforeHash.indexOf('?')
  return new URLSearchParams(queryStart === -1 ? '' : beforeHash.slice(queryStart + 1))
}

/** Stable pin identity: the exact target/view serialization without version/latest navigation state. */
export function pinKeyFromUrl(url: string): string | null {
  const extracted = extractViewTermFromUrl(url)
  if (extracted.isInspect) return null
  const id = unpackHmId(extracted.url)
  if (!id?.uid) return null
  return stripVersionAndLatestParams(url)
}

/** Infer the owning/filtering space encoded by a legacy bookmark URL. */
export function inferPinSpaceUidFromUrl(url: string, commentTargetUrl?: string): string | null {
  if (commentTargetUrl) {
    const targetId = unpackHmId(commentTargetUrl)
    return targetId?.uid || null
  }
  const extracted = extractViewTermFromUrl(url)
  if (extracted.isInspect) return null
  const id = unpackHmId(extracted.url)
  return id?.uid || null
}

function isProfileViewTerm(viewTerm: ViewTerm | null) {
  return viewTerm === ':profile' || viewTerm === ':membership' || viewTerm === ':followers' || viewTerm === ':following'
}

/** Build the storage input for a new pin, applying ownership and contextual-profile space rules. */
export function pinInputFromUrl(
  url: string,
  currentSpaceUid?: string | null,
  metadata?: {title?: string; comment?: PinComment},
): Omit<PinRecord, 'createdAt' | 'order'> | null {
  const key = pinKeyFromUrl(url)
  if (!key) return null
  const storedUrl = metadata?.comment ? stripVersionAndLatestParams(url) : url
  const extracted = extractViewTermFromUrl(storedUrl)
  let spaceUid = inferPinSpaceUidFromUrl(storedUrl, metadata?.comment?.targetUrl)
  if (!metadata?.comment && isProfileViewTerm(extracted.viewTerm) && currentSpaceUid) spaceUid = currentSpaceUid
  if (!spaceUid) return null
  return {
    key,
    url: storedUrl,
    spaceUid,
    ...(metadata?.comment ? {comment: metadata.comment} : metadata?.title ? {title: metadata.title} : {}),
  }
}

function baseItem(record: PinRecord) {
  return {
    identityKey: record.key,
    url: record.url,
    spaceUid: record.spaceUid,
    createdAt: record.createdAt,
    order: record.order,
    ...(record.title ? {title: record.title} : {}),
  }
}

/** Parse persisted pin records into typed navigation items. Invalid records are omitted. */
export function pinItemsFromStored(pins: PinRecord[]): PinItem[] {
  return pins
    .map((pin): PinItem | null => {
      if (pin.comment) {
        const id = unpackHmId(pin.url)
        const targetId = unpackHmId(pin.comment.targetUrl)
        if (!id?.uid || !targetId?.uid) return null
        return {
          ...baseItem(pin),
          type: 'comment',
          id,
          viewTerm: null,
          commentId: pin.comment.id,
          commentTitle: pin.comment.title,
          targetId,
          authorAccountId: pin.comment.authorAccountId,
        }
      }

      const extracted = extractViewTermFromUrl(pin.url)
      if (extracted.isInspect) return null
      const contextId = unpackHmId(extracted.url)
      if (!contextId?.uid) return null
      const profileAccountUid = extracted.accountUid ? decodeURIComponent(extracted.accountUid) : undefined
      const id = profileAccountUid ? hmId(profileAccountUid) : contextId
      const type = isProfileViewTerm(extracted.viewTerm) ? 'profile' : 'document'
      const params = searchParamsFromUrl(pin.url)
      const memoryFile = params.get('file')
      const item: ResourcePinItem = {
        ...baseItem(pin),
        type,
        id,
        contextId,
        viewTerm: extracted.viewTerm,
      }
      if (profileAccountUid) item.siteProfileAccountUid = profileAccountUid
      if (extracted.attributeKey) item.attribute = extracted.attributeKey
      if (extracted.activityFilter) item.activityFilter = extracted.activityFilter
      if (extracted.feedTab) item.feedTab = extracted.feedTab
      if (extracted.commentId) item.openCommentId = extracted.commentId
      if (extracted.settingsTab) item.settingsTab = extracted.settingsTab
      if (extracted.settingsDomain) item.settingsDomain = extracted.settingsDomain
      if (extracted.agentView) item.agentView = extracted.agentView
      if (extracted.appView) item.appView = extracted.appView
      if (extracted.toolCallId) item.toolCallId = extracted.toolCallId
      if (extracted.agentSessionId) item.agentSessionId = extracted.agentSessionId
      if (extracted.agentRunId) item.agentRunId = extracted.agentRunId
      if (extracted.agentTriggerId) item.agentTriggerId = extracted.agentTriggerId
      if (memoryFile) item.agentMemoryPath = memoryFile
      if (extracted.viewTerm === ':all-documents') item.allDocuments = parseAllDocumentsSearchParams(params)
      return item
    })
    .filter((pin): pin is PinItem => pin !== null)
}

function profileTabFromViewTerm(viewTerm: ViewTerm | null): 'profile' | 'membership' | 'followers' | 'following' {
  switch (viewTerm) {
    case ':membership':
      return 'membership'
    case ':followers':
      return 'followers'
    case ':following':
      return 'following'
    default:
      return 'profile'
  }
}

/** Reconstruct the navigation destination represented by a parsed pin. */
export function pinRoute(pin: PinItem): NavRoute | null {
  if (pin.type === 'comment') {
    return {key: 'comments', id: pin.targetId, openComment: pin.commentId}
  }

  if (pin.type === 'profile') {
    const tab = profileTabFromViewTerm(pin.viewTerm)
    if (pin.siteProfileAccountUid && pin.siteProfileAccountUid !== pin.contextId.uid) {
      return {key: 'site-profile', id: pin.contextId, accountUid: pin.siteProfileAccountUid, tab}
    }
    return {key: 'profile', id: pin.id, tab}
  }

  if (pin.agentView || pin.appView || pin.toolCallId) {
    return {
      key: 'document',
      id: pin.id,
      ...(pin.agentView ? {agentView: pin.agentView} : {}),
      ...(pin.appView ? {appView: pin.appView} : {}),
      ...(pin.toolCallId ? {toolCallId: pin.toolCallId} : {}),
      ...(pin.agentSessionId ? {agentSessionId: pin.agentSessionId} : {}),
      ...(pin.agentRunId ? {agentRunId: pin.agentRunId} : {}),
      ...(pin.agentTriggerId ? {agentTriggerId: pin.agentTriggerId} : {}),
      ...(pin.agentMemoryPath ? {agentMemoryPath: pin.agentMemoryPath} : {}),
    }
  }

  const viewKey = viewTermToRouteKey(pin.viewTerm)
  switch (viewKey) {
    case 'activity':
      return {
        key: 'activity',
        id: pin.id,
        ...(pin.activityFilter ? {filterEventType: activitySlugToFilter(pin.activityFilter)} : {}),
      }
    case 'comments':
      return {key: 'comments', id: pin.id, ...(pin.openCommentId ? {openComment: pin.openCommentId} : {})}
    case 'collaborators':
      return {key: 'collaborators', id: pin.id}
    case 'directory':
      return {key: 'directory', id: pin.id}
    case 'feed':
      return {key: 'feed', id: pin.id, ...(pin.feedTab === 'to-you' ? {tab: 'to-you' as const} : {})}
    case 'all-documents':
      return {key: 'all-documents', id: pin.id, ...(pin.allDocuments || {})}
    case 'explore':
      return {key: 'explore', context: {type: 'site', id: pin.id}}
    case 'site-settings':
      return {
        key: 'site-settings',
        id: pin.id,
        ...(pin.settingsTab ? {tab: pin.settingsTab as SiteSettingsTab} : {}),
        ...(pin.settingsDomain ? {domain: pin.settingsDomain} : {}),
      }
    case 'metadata':
      return {key: 'metadata', id: pin.id, panel: null, ...(pin.attribute ? {attribute: pin.attribute} : {})}
    case 'schema':
      return {key: 'schema', id: pin.id}
    default:
      return {key: 'document', id: pin.id}
  }
}
