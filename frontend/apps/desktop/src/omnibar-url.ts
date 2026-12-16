import {normalizeAgentServerUrl} from '@shm/ui/agents/client'
import {resolveHypermediaUrl, type ResolveOptions} from '@seed-hypermedia/client'
import {
  agentRouteSchema,
  createDocumentNavRoute,
  createInspectIpfsNavRoute,
  createInspectNavRoute,
  type NavRoute,
} from '@shm/shared/routes'
import {CID} from 'multiformats/cid'
import {
  activitySlugToFilter,
  extractViewTermFromUrl,
  isSiteProfileTab,
  routeToHmUrl,
  viewTermToRouteKey,
} from '@shm/shared/utils/entity-id-url'
import {appRouteOfId} from '@shm/shared/utils/navigation'
import {hypermediaUrlToRoute} from '@shm/shared/utils/url-to-route'

function getUrlHostname(url?: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname || null
  } catch {
    return null
  }
}

/** Parses a typed web address, allowing bare domains while leaving search text and other schemes alone. */
export function parseBrowserAddress(input: string): string | null {
  const value = input.trim()
  const explicitHttp = /^https?:\/\//i.test(value)
  if (!explicitHttp && (/\s/.test(value) || (!value.includes('.') && !/^localhost(?::|\/|$)/.test(value)))) return null
  if (!explicitHttp && /^[a-z][a-z\d+.-]*:/i.test(value) && !/^localhost:\d/.test(value)) return null
  try {
    const url = new URL(explicitHttp ? value : `${/^localhost(?::|\/|$)/.test(value) ? 'http' : 'https'}://${value}`)
    return url.hostname && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/**
 * Selects the site's URL for the desktop omnibar, including a gateway's own
 * home space. A successful domain check must resolve to the current account.
 */
export function selectValidatedOmnibarSiteUrl(params: {
  candidateSiteUrl?: string | null
  accountUid?: string | null
  registeredAccountUid?: string | null
  domainStatus?: string | null
  isDomainLoading?: boolean
}): string | null {
  const candidateHostname = getUrlHostname(params.candidateSiteUrl)

  if (!params.candidateSiteUrl || !candidateHostname) return null

  // Domain check still in flight — optimistically show what the user typed.
  if (params.isDomainLoading) return params.candidateSiteUrl

  // Domain check did not succeed (error, unreachable, unknown, or query
  // returned null). Keep showing the candidate — we only rewrite to gateway
  // when the check *successfully* resolves to the wrong account.
  if (params.domainStatus !== 'success') return params.candidateSiteUrl

  // Domain check succeeded. Verify the account matches.
  if (!params.accountUid || !params.registeredAccountUid) return null
  if (params.registeredAccountUid !== params.accountUid) return null

  return params.candidateSiteUrl
}

/** Multicodec code for DAG-CBOR. */
const DAG_CBOR_CODE = 0x71

/**
 * Resolves an ipfs:// URL to a route. DAG-CBOR blobs open in the raw blob
 * JSON editor; anything else (other codecs, or CIDs with sub-paths) opens in
 * the raw IPFS inspector. Invalid CIDs resolve to null.
 */
export function ipfsUrlToRoute(input: string): NavRoute | null {
  const match = input.trim().match(/^ipfs:\/\/([A-Za-z0-9]+)(\/[^?#]*)?$/)
  if (!match) return null
  const [, cidString, subPath] = match
  try {
    CID.parse(cidString!)
  } catch {
    return null
  }
  // Every ipfs:// reference opens in the inspector — the one blob page (viewer + editor).
  return createInspectIpfsNavRoute(`${cidString}${subPath || ''}`)
}

/**
 * Whether the omnibar may offer a document route's URL for selection and copying.
 *
 * A confirmed published document is always shareable. Before the resource has loaded — while the
 * node is still discovering it, or after discovery came up empty — the address is still the one
 * the user navigated to, and they should be able to select and copy it like any browser lets them
 * copy a URL that is still loading. The one thing that must never be copied is the placeholder
 * path of an unpublished new-doc draft, so until the draft lookup has settled (`existingDraft`
 * undefined) nothing is shareable, and once it has, only a route with no draft attached is.
 */
export function isOmnibarRouteUrlShareable(params: {
  resourceType: string | undefined
  /** `useExistingDraft`'s result: the draft, `false` for none, `undefined` while still loading. */
  existingDraft: {id: string} | false | undefined
}): boolean {
  if (params.resourceType === 'document') return true
  if (params.existingDraft === undefined) return false
  return params.existingDraft === false
}

/**
 * Resolves a URL using the same routing rules as the desktop omnibar.
 */
export async function resolveOmnibarUrlToRoute(url: string, opts?: ResolveOptions): Promise<NavRoute | null> {
  const siteSettingsEmailsRoute = await siteSettingsEmailsUrlToRoute(url, opts)
  if (siteSettingsEmailsRoute) return siteSettingsEmailsRoute

  const ipfsRoute = ipfsUrlToRoute(url)
  if (ipfsRoute) return ipfsRoute

  const directRoute = hypermediaUrlToRoute(url)
  if (directRoute) return directRoute

  const agentRoute = agentUrlToRoute(url)
  if (agentRoute) return agentRoute

  const {
    url: cleanUrl,
    isInspect,
    viewTerm,
    activityFilter,
    commentId,
    attributeKey,
    accountUid,
    agentView,
    agentSessionId,
    agentRunId,
    agentTriggerId,
    settingsTab,
  } = extractViewTermFromUrl(url)
  const routeKey = viewTermToRouteKey(viewTerm)

  if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
    return null
  }

  try {
    const result = await resolveHypermediaUrl(cleanUrl, opts)
    if (!result?.hmId) return null
    // `/:settings/<site tab>` is the site's settings even under a path, as in url-to-route.
    if (agentView || (viewTerm === ':settings' && result.hmId.path?.length && !settingsTab)) {
      const query = new URL(url).searchParams
      return {
        key: 'document',
        id: result.hmId,
        agentView: agentView || 'settings',
        agentSessionId,
        agentRunId,
        agentTriggerId: agentTriggerId || query.get('trigger') || undefined,
        agentMemoryPath: query.get('file') || undefined,
      }
    }

    const replyCommentId = new URL(cleanUrl).searchParams.get('reply')
    const baseRoute = result.panel
      ? createDocumentNavRoute(result.hmId, null, result.panel, null, null, null, replyCommentId)
      : appRouteOfId(result.hmId)
    if (!baseRoute) return null

    return applyResolvedViewTerm(
      baseRoute,
      routeKey,
      activityFilter,
      commentId,
      accountUid,
      isInspect,
      replyCommentId,
      attributeKey,
    )
  } catch {
    return null
  }
}

/** Where an address typed into the omnibar goes: a Seed route, the integrated browser, or the system browser. */
export type OmnibarNavigation = {route: NavRoute} | {externalUrl: string} | null

/**
 * Hypermedia addresses always resolve to a route. Any other website opens in the integrated browser
 * while it is on, which the caller answers from the main process, and in the system browser otherwise.
 */
export async function resolveOmnibarNavigation(
  url: string,
  opts: ResolveOptions & {isWebBrowserEnabled: () => Promise<boolean>},
): Promise<OmnibarNavigation> {
  const {isWebBrowserEnabled, ...resolveOpts} = opts
  const route = await resolveOmnibarUrlToRoute(url, resolveOpts)
  if (route) return {route}
  if (!/^https?:\/\//.test(url)) return null
  return (await isWebBrowserEnabled()) ? {route: {key: 'web', url}} : {externalUrl: url}
}

/**
 * Resolves a URL using omnibar routing rules and returns the hm:// URL form.
 */
export async function resolveOmnibarUrlToHypermediaUrl(url: string, opts?: ResolveOptions): Promise<string | null> {
  const route = await resolveOmnibarUrlToRoute(url, opts)
  if (!route) return null
  return routeToHmUrl(route)
}

type AgentTab = NonNullable<Extract<NavRoute, {key: 'agent'}>['tab']>

// Derived from the route schema so a tab added there is representable in agent URLs
// without anyone remembering this file exists.
const AGENT_TABS = agentRouteSchema.shape.tab.unwrap().options

export function agentUrl(serverUrl: string, agentId: string, tab?: AgentTab, memoryPath?: string): string {
  const base = `${normalizeAgentServerUrl(serverUrl)}/agents/${encodeURIComponent(agentId)}`
  // Sessions is the default tab, so its URL is the bare agent URL.
  if (!tab || tab === 'sessions') return base
  if (tab === 'memory' && memoryPath) {
    const filePath = memoryPath.split('/').map(encodeURIComponent).join('/')
    return `${base}/:memory/${filePath}`
  }
  return `${base}/:${tab}`
}

export function agentSessionUrl(serverUrl: string, agentId: string, sessionId: string): string {
  return `${agentUrl(serverUrl, agentId)}/sessions/${encodeURIComponent(sessionId)}`
}

export function agentRunUrl(serverUrl: string, agentId: string, runId: string): string {
  return `${agentUrl(serverUrl, agentId)}/runs/${encodeURIComponent(runId)}`
}

export function agentTriggerUrl(serverUrl: string, agentId: string, triggerId: string): string {
  return `${agentUrl(serverUrl, agentId)}/:triggers/${encodeURIComponent(triggerId)}`
}

/**
 * Resolves <siteUrl>/:settings/email-subscribers (or the gateway form
 * <gatewayUrl>/hm/<uid>/:settings/email-subscribers) to the
 * site-settings-emails route.
 */
async function siteSettingsEmailsUrlToRoute(input: string, opts?: ResolveOptions): Promise<NavRoute | null> {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (
      segments.length === 4 &&
      segments[0] === 'hm' &&
      segments[2] === ':settings' &&
      segments[3] === 'email-subscribers'
    ) {
      return {key: 'site-settings-emails', accountUid: segments[1]}
    }
    if (segments.length !== 2 || segments[0] !== ':settings' || segments[1] !== 'email-subscribers') return null
    url.pathname = '/'
    url.search = ''
    url.hash = ''
    const result = await resolveHypermediaUrl(url.toString(), opts)
    if (!result?.hmId) return null
    return {key: 'site-settings-emails', accountUid: result.hmId.uid}
  } catch {
    return null
  }
}

export function agentUrlToRoute(input: string): NavRoute | null {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (segments[0] !== 'agents') return null
    // A bare `/agents` names the server, not a place in the app: there is no server page.
    if (segments.length === 1) return null
    const agentId = segments[1]
    url.pathname = '/'
    url.search = ''
    url.hash = ''
    const serverUrl = normalizeAgentServerUrl(url.toString())
    if (segments.length === 2) return {key: 'agent', serverUrl, agentId}
    if (segments.length === 4 && segments[2] === 'sessions') {
      return {key: 'agent-session', serverUrl, agentId, sessionId: segments[3]}
    }
    if (segments.length === 4 && segments[2] === 'runs') {
      return {key: 'agent-run', serverUrl, agentId, runId: segments[3]}
    }
    // Legacy trigger URL form, before triggers moved to the /:triggers tab suffix.
    if (segments.length === 4 && segments[2] === 'triggers') {
      return {key: 'agent', serverUrl, agentId, tab: 'triggers', triggerId: segments[3]}
    }
    if (segments[2]?.startsWith(':')) {
      const tab = AGENT_TABS.find((candidate) => candidate === segments[2].slice(1))
      if (!tab) return null
      const rest = segments.slice(3)
      if (tab === 'memory' && rest.length) {
        return {key: 'agent', serverUrl, agentId, tab, memoryPath: rest.join('/')}
      }
      if (tab === 'triggers' && rest.length === 1) {
        return {key: 'agent', serverUrl, agentId, tab, triggerId: rest[0]}
      }
      if (rest.length === 0) return {key: 'agent', serverUrl, agentId, tab}
      return null
    }
    return null
  } catch {
    return null
  }
}

function applyResolvedViewTerm(
  route: NavRoute,
  routeKey: ReturnType<typeof viewTermToRouteKey>,
  activityFilter?: string,
  commentId?: string,
  accountUid?: string,
  isInspect?: boolean,
  replyCommentId?: string | null,
  attributeKey?: string,
): NavRoute {
  if (route.key !== 'document') return route

  if (isInspect) {
    return createInspectNavRoute(
      route.id,
      routeKey,
      routeKey === 'activity' && activityFilter ? `activity/${activityFilter}` : null,
      commentId,
      accountUid,
    )
  }

  if (!routeKey) return route

  if (routeKey === 'comments' && commentId) {
    // On comment permalinks, ?v pins the comment version, not the document version
    return {
      key: 'comments',
      id: {...route.id, version: null, latest: true},
      openComment: commentId,
      openCommentVersion: route.id.version || undefined,
      replyCommentId: replyCommentId || undefined,
    }
  }

  if (isSiteProfileTab(routeKey)) {
    return {key: 'site-profile', id: route.id, accountUid: accountUid || undefined, tab: routeKey}
  }

  if (routeKey === 'activity') {
    return {
      key: 'activity',
      id: route.id,
      filterEventType: activityFilter ? activitySlugToFilter(activityFilter) : undefined,
    }
  }

  if (routeKey === 'explore') {
    return {key: 'explore', context: {type: 'site', id: route.id}}
  }

  if (routeKey === 'schema') {
    return {key: 'schema', id: route.id}
  }

  if (routeKey === 'metadata') {
    return {key: 'metadata', id: route.id, ...(attributeKey ? {attribute: attributeKey} : {})}
  }

  return {key: routeKey, id: route.id}
}
