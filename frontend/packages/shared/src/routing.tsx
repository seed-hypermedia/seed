import type {DomainResolverFn} from '@seed-hypermedia/client'
import type {HMContactRecord, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {pageParamsQuery} from '@seed-hypermedia/client/page-input'
import {createContext, useCallback, useContext} from 'react'
import z from 'zod'
import {DAEMON_FILE_URL} from './constants'
import type {NavRoute} from './routes'
import type {LanguagePack} from './translation'
import type {UniversalClient} from './universal-client'
import {
  activityFilterToSlug,
  encodeAttributeKey,
  getRoutePanelParam,
  getRouteReplyCommentId,
  hypermediaUrlToRoute,
  isViewTermPath,
  routeToHmUrl,
  routeToUrl,
  serializeBlockRange,
  unpackHmId,
  mountedAgentRoute,
} from './utils'
import type {StateStream} from './utils/stream'
import {resolveDomainHmUrl} from './utils/resolve-domain-hm-url'
import {allDocumentsQueryString} from './utils/all-documents-view'

export type OptimizedImageSize = 'S' | 'M' | 'L' | 'XL'

export type {UniversalClient}

export const appExperimentsSchema = z
  .object({
    hosting: z.boolean().optional(),
    webImporting: z.boolean().optional(),
    webBrowser: z.boolean().optional(),
    nostr: z.boolean().optional(),
    developerTools: z.boolean().optional(),
    /** Dev tools sub-toggle: the block-hover prediction cone overlay in editors. */
    predictionConeDebug: z.boolean().optional(),
    /** Dev tools sub-toggle: floating document state-machine status pill + debug drawer. */
    documentMachineDebug: z.boolean().optional(),
    /** Dev tools sub-toggle: floating editable/readOnly toggle pill in the editor. */
    editorEditableDebug: z.boolean().optional(),
    pubContentDevMenu: z.boolean().optional(),
    newLibrary: z.boolean().optional(),
    embeddingEnabled: z.boolean().optional(),
    notifications: z.boolean().optional(),
    advancedCopyLinkOptions: z.boolean().optional(),
    /** Surfaces experimental building-block features (blob editor, schemas, …) in regular menus. */
    developerMode: z.boolean().optional(),
    /** Dev tools sub-toggle: expose Hypermedia Schema features (New > Schema, schema building blocks). */
    hypermediaSchemas: z.boolean().optional(),
  })
  .strict()
export type AppExperiments = z.infer<typeof appExperimentsSchema>

type UniversalAppContextValue = {
  ipfsFileUrl?: string
  getOptimizedImageUrl?: (cid: string, size?: OptimizedImageSize) => string
  openRoute?: null | ((route: NavRoute, replace?: boolean) => void)
  openRouteNewWindow?: null | ((route: NavRoute) => void)
  /** Whether the current web hostname serves a gateway rather than a single site. */
  isGateway?: boolean
  originHomeId?: UnpackedHypermediaId | undefined

  // the web URL in the current context. If null, the hm URL should be used.
  // on desktop its the gateway URL, on mobile its the web site host.
  origin?: string | null

  openUrl: (url: string, newWindow?: boolean) => void
  onCopyReference?: (hmId: UnpackedHypermediaId) => Promise<void>
  /** Optional platform-specific push trigger fired AFTER a link has already
   * been copied by the caller. On desktop this delegates to the
   * pushOnCopy-gated push flow with toast feedback. Web/mobile may leave it
   * undefined. */
  onPushReference?: (hmId: UnpackedHypermediaId) => void
  /** Optional platform-specific push trigger fired after locally publishing a
   * blob that must reach the document's site fast (e.g. a capability grant —
   * same need as comments). On desktop this delegates to the
   * pushOnPublish-gated push flow with toast feedback; web/mobile may leave it
   * undefined because they already publish through the site. */
  onPushPublished?: (hmId: UnpackedHypermediaId) => void

  // set this to true if you want all <a href="" values to be full hm:// hypermedia urls. otherwise, web URLs will be prepared
  // you must be confused at this point, because I wrote this and I got confused! Here's why we do it:
  // when you copy content from the desktop app, you want to copy the <a> tags with full hm:// URLs, so they can be properly copy-pasted in an offline context.
  // ask Eric if you have questions.
  hmUrlHref?: boolean

  languagePack?: LanguagePack
  selectedIdentity?: StateStream<string | null>
  setSelectedIdentity?: (keyId: string | null) => void
  // The UID of the key that actually signs blobs. On desktop this equals
  // selectedIdentity. On web with vault accounts the signing key differs
  // from the vault account identity, so both must be checked for authorship.
  signingIdentity?: StateStream<string | null>
  universalClient: UniversalClient

  experiments?: AppExperiments
  contacts?: HMContactRecord[]
  broadcastEvent?: (event: AppEvent) => void
  saveCidAsFile?: (cid: string, name: string) => Promise<void>
  /** Resolves a site's hostname to the account it serves, from a platform store (the desktop's
   * domain store: cached, works offline). Pasted web links resolve through it first. */
  domainResolver?: DomainResolverFn
}

export const UniversalAppContext = createContext<UniversalAppContextValue>({
  ipfsFileUrl: DAEMON_FILE_URL,
  openUrl: () => {
    console.error('UniversalAppContext not set. Can not openUrl')
  },
  universalClient: {
    request: (async () => {
      throw new Error(
        'universalClient not found in UniversalAppContext. Ensure your platform sets universalClient in UniversalAppProvider.',
      )
    }) as UniversalClient['request'],
    publish: (async () => {
      throw new Error(
        'universalClient not found in UniversalAppContext. Ensure your platform sets universalClient in UniversalAppProvider.',
      )
    }) as UniversalClient['publish'],
  },
})

export type AppEvent =
  | {
      type: 'hypermediaHoverIn'
      id: UnpackedHypermediaId
    }
  | {
      type: 'hypermediaHoverOut'
      id: UnpackedHypermediaId
    }

export function UniversalAppProvider(props: {
  children: React.ReactNode
  /** Whether the current web hostname is a gateway. */
  isGateway?: boolean
  originHomeId?: UnpackedHypermediaId
  origin?: string | null
  ipfsFileUrl?: string
  openUrl: (url: string, newWindow?: boolean) => void
  getOptimizedImageUrl?: (cid: string, size?: OptimizedImageSize) => string
  openRoute: null | ((route: NavRoute, replace?: boolean) => void)
  openRouteNewWindow?: null | ((route: NavRoute) => void)
  onCopyReference?: (hmId: UnpackedHypermediaId) => Promise<void>
  onPushReference?: (hmId: UnpackedHypermediaId) => void
  onPushPublished?: (hmId: UnpackedHypermediaId) => void
  hmUrlHref?: boolean
  languagePack?: LanguagePack
  selectedIdentity?: StateStream<string | null>
  setSelectedIdentity?: (keyId: string | null) => void
  signingIdentity?: StateStream<string | null>
  universalClient: UniversalClient
  experiments?: AppExperiments
  contacts?: HMContactRecord[]
  broadcastEvent?: (event: AppEvent) => void
  saveCidAsFile?: (cid: string, name: string) => Promise<void>
  domainResolver?: DomainResolverFn
}) {
  const {openUrl: hostOpenUrl, domainResolver, universalClient} = props
  // A link to `hm://<domain>/...` is resolved to its account before the host opens it; on a
  // failed resolution the host still gets the link as written and shows its own error.
  const openUrl = useCallback(
    (url: string, newWindow?: boolean) => {
      const resolving = resolveDomainHmUrl(url, {domainResolver, universalClient})
      if (!resolving) return hostOpenUrl(url, newWindow)
      resolving.then(
        (resolved) => hostOpenUrl(resolved, newWindow),
        (error) => {
          console.error('Could not resolve the domain in', url, error)
          hostOpenUrl(url, newWindow)
        },
      )
    },
    [hostOpenUrl, domainResolver, universalClient],
  )
  return (
    <UniversalAppContext.Provider
      value={{
        isGateway: props.isGateway,
        originHomeId: props.originHomeId,
        origin: props.origin,
        ipfsFileUrl: props.ipfsFileUrl,
        getOptimizedImageUrl: props.getOptimizedImageUrl,
        openUrl,
        openRoute: props.openRoute,
        openRouteNewWindow: props.openRouteNewWindow,
        onCopyReference: props.onCopyReference,
        onPushReference: props.onPushReference,
        onPushPublished: props.onPushPublished,
        hmUrlHref: props.hmUrlHref,
        languagePack: props.languagePack,
        selectedIdentity: props.selectedIdentity,
        setSelectedIdentity: props.setSelectedIdentity,
        signingIdentity: props.signingIdentity,
        universalClient: props.universalClient,
        experiments: props.experiments,
        contacts: props.contacts,
        broadcastEvent: props.broadcastEvent,
        saveCidAsFile: props.saveCidAsFile,
        domainResolver: props.domainResolver,
      }}
    >
      {props.children as any}
    </UniversalAppContext.Provider>
  )
}

export function useUniversalAppContext() {
  const context = useContext(UniversalAppContext)
  if (!context) {
    throw new Error('useUniversalAppContext must be used within a UniversalAppProvider')
  }
  return context
}

export function useUniversalClient() {
  return useUniversalAppContext().universalClient
}

export function useOpenUrl() {
  const context = useContext(UniversalAppContext)
  if (!context) throw new Error('useOpenUrl must be used in a UniversalRoutingProvider')
  return context.openUrl
}

export function useRouteLinkHref(href: string, opts?: UseRouteLinkOpts) {
  const route = hypermediaUrlToRoute(href)
  const hmId = unpackHmId(href)
  return useRouteLink(route || (hmId ? {key: 'document', id: hmId} : href), opts)
}

type UseRouteLinkOpts = {
  replace?: boolean
  onClick?: React.MouseEventHandler<HTMLElement>
  origin?: string | null
  originHomeId?: UnpackedHypermediaId
  newWindow?: boolean
}

export function routeToHref(
  route: NavRoute | string,
  options?: {
    hmUrlHref?: boolean
    originHomeId?: UnpackedHypermediaId
    origin?: string | null
  },
) {
  if (typeof route !== 'string') route = mountedAgentRoute(route)
  if (typeof route !== 'string' && route.key === 'site-profile') {
    const docId = route.id
    const siteBase = options?.originHomeId?.uid === docId.uid ? '' : `/hm/${docId.uid}`
    const accountSuffix = route.accountUid && route.accountUid !== docId.uid ? `/${route.accountUid}` : ''
    return `${siteBase}/:${route.tab}${accountSuffix}`
  }
  if (typeof route !== 'string' && route.key == 'profile') {
    const tab = route.tab || 'profile'
    return `/:${tab}/${route.id.uid}`
  }
  if (typeof route !== 'string' && route.key == 'contact') {
    return `/hm/contact/${route.id.uid}`
  }
  if (typeof route !== 'string' && route.key === 'drafts') {
    return '/hm/drafts'
  }
  if (typeof route !== 'string' && route.key === 'agent') {
    const query: string[] = []
    if (route.serverUrl) query.push(`server=${encodeURIComponent(route.serverUrl)}`)
    if (route.tab) query.push(`tab=${route.tab}`)
    if (route.triggerId) query.push(`trigger=${encodeURIComponent(route.triggerId)}`)
    if (route.memoryPath) query.push(`file=${encodeURIComponent(route.memoryPath)}`)
    return `/hm/agents/agent/${encodeURIComponent(route.agentId)}${query.length ? `?${query.join('&')}` : ''}`
  }
  if (typeof route !== 'string' && route.key === 'agent-session') {
    const query: string[] = []
    if (route.serverUrl) query.push(`server=${encodeURIComponent(route.serverUrl)}`)
    if (route.agentId) query.push(`agent=${encodeURIComponent(route.agentId)}`)
    return `/hm/agents/session/${encodeURIComponent(route.sessionId)}${query.length ? `?${query.join('&')}` : ''}`
  }
  if (typeof route !== 'string' && route.key === 'agent-run') {
    const query: string[] = []
    if (route.serverUrl) query.push(`server=${encodeURIComponent(route.serverUrl)}`)
    if (route.agentId) query.push(`agent=${encodeURIComponent(route.agentId)}`)
    return `/hm/agents/run/${encodeURIComponent(route.runId)}${query.length ? `?${query.join('&')}` : ''}`
  }
  if (typeof route !== 'string' && route.key === 'site-settings') {
    return options?.hmUrlHref
      ? routeToHmUrl(route)
      : routeToUrl(route, {hostname: null, originHomeId: options?.originHomeId})
  }
  if (typeof route !== 'string' && route.key === 'site-settings-emails') {
    const siteBase =
      !route.accountUid || options?.originHomeId?.uid === route.accountUid ? '' : `/hm/${route.accountUid}`
    return `${siteBase}/:settings/email-subscribers`
  }

  if (typeof route !== 'string' && route.key === 'inspect') {
    if (options?.hmUrlHref) {
      return routeToHmUrl(route)
    }
    const docId = route.id
    let basePath = ''
    if (options?.originHomeId?.uid === docId.uid) {
      basePath = '/inspect'
      if (docId.path?.length) {
        basePath += `/${docId.path.join('/')}`
      }
    } else {
      basePath = `/hm/inspect/${docId.uid}${docId.path?.length ? `/${docId.path.join('/')}` : ''}`
    }

    let suffix = ''
    if (route.targetView === 'activity') {
      const filterSlug = activityFilterToSlug(route.targetActivityFilter)
      suffix = filterSlug ? `/:activity/${filterSlug}` : '/:activity'
    } else if (route.targetView === 'comments') {
      suffix = route.targetOpenComment ? `/:comments/${route.targetOpenComment}` : '/:comments'
    } else if (
      route.targetView === 'profile' ||
      route.targetView === 'membership' ||
      route.targetView === 'followers' ||
      route.targetView === 'following'
    ) {
      suffix = `/:${route.targetView}${route.targetAccountUid ? `/${route.targetAccountUid}` : ''}`
    } else if (route.targetView) {
      suffix = `/:${route.targetView}`
    }

    let href = `${basePath}${suffix}`
    const query: string[] = []
    if (route.id.version) {
      query.push(`v=${route.id.version}`)
      if (route.id.latest) query.push('l')
    }
    if (route.inspectTab && route.inspectTab !== 'document') {
      query.push(`tab=${route.inspectTab}`)
    }
    if (query.length) {
      href += `?${query.join('&')}`
    }
    if (route.id.blockRef) {
      href += `#${route.id.blockRef}${serializeBlockRange(route.id.blockRange)}`
    }
    return href
  }

  if (typeof route !== 'string' && route.key === 'inspect-ipfs') {
    if (options?.hmUrlHref) {
      return routeToHmUrl(route)
    }
    const basePath = options?.originHomeId ? '/inspect' : '/hm/inspect'
    const query = route.editField
      ? `?editField=${encodeURIComponent(route.editField.field)}&editDoc=${encodeURIComponent(route.editField.docUrl)}`
      : ''
    return `${basePath}/ipfs/${route.ipfsPath}${query}`
  }

  if (typeof route !== 'string' && route.key === 'explore') {
    return routeToUrl(route, {
      hostname: options?.hmUrlHref ? undefined : null,
      originHomeId: options?.originHomeId,
    })
  }

  // The full-page schema browser. With a defining document, the URL is that
  // document's URL suffixed with /:schema; a bare CID keeps the reserved form.
  if (typeof route !== 'string' && route.key === 'schema') {
    if (route.id) {
      const docId = route.id
      const basePath =
        options?.originHomeId?.uid === docId.uid
          ? docId.path?.length
            ? `/${docId.path.join('/')}`
            : ''
          : `/hm/${docId.uid}${docId.path?.length ? `/${docId.path.join('/')}` : ''}`
      return `${basePath}/:schema`
    }
    return `/hm/schema/${route.cid}`
  }

  // Handle view routes (activity, comments, directory, collaborators, feed, all-documents, metadata)
  if (
    typeof route !== 'string' &&
    (route.key === 'activity' ||
      route.key === 'comments' ||
      route.key === 'directory' ||
      route.key === 'collaborators' ||
      route.key === 'feed' ||
      route.key === 'all-documents' ||
      route.key === 'metadata')
  ) {
    const docId = route.id
    // Build path with view term
    let basePath = ''
    if (options?.originHomeId?.uid === docId.uid) {
      // Same as origin, use relative path
      basePath = docId.path?.length ? `/${docId.path.join('/')}` : ''
    } else {
      basePath = `/hm/${docId.uid}${docId.path?.length ? `/${docId.path.join('/')}` : ''}`
    }
    // Add view term - need a / separator between path and view term.
    // The 'metadata' route is surfaced in URLs as `:attributes` (the `:metadata`
    // term is still parsed for backward compat). Keep this in sync with the URL
    // builders in `entity-id-url.ts`.
    let viewTerm = route.key === 'metadata' ? ':attributes' : `:${route.key}`
    // Append activity filter slug to view term path
    if (route.key === 'activity') {
      const filterSlug = activityFilterToSlug(route.filterEventType)
      if (filterSlug) viewTerm += `/${filterSlug}`
    }
    if (route.key === 'feed' && route.tab === 'to-you') viewTerm += '/to-you'
    // Append openComment to view term path for comments
    if (route.key === 'comments' && route.openComment) {
      viewTerm += `/${route.openComment}`
    }
    if (route.key === 'metadata' && route.attribute) {
      viewTerm += `/${encodeAttributeKey(route.attribute)}`
    }
    let href = basePath ? `${basePath}/${viewTerm}` : `/${viewTerm}`
    // On comment permalinks, ?v pins the comment version (not the document version)
    if (route.key === 'comments' && route.openComment && route.openCommentVersion) {
      href += `?v=${route.openCommentVersion}`
    }
    // Append panel query param if present
    const panelParam = getRoutePanelParam(route)
    if (panelParam) {
      const separator = href.includes('?') ? '&' : '?'
      href += `${separator}panel=${panelParam}`
    }
    const replyCommentId = getRouteReplyCommentId(route)
    if (replyCommentId) {
      href += `${href.includes('?') ? '&' : '?'}reply=${replyCommentId}`
    }
    if (route.key === 'comments' && route.targetBlockId) {
      href += `${href.includes('?') ? '&' : '?'}quote=${encodeURIComponent(route.targetBlockId)}`
      if (route.blockRange && 'start' in route.blockRange && 'end' in route.blockRange) {
        href += `&quoteRange=${route.blockRange.start}:${route.blockRange.end}`
      }
    }
    const pageInput = pageParamsQuery(route.id.pageParams)
    if (pageInput) href += `${href.includes('?') ? '&' : '?'}${pageInput}`
    // Append all-documents view state as query params (omitting defaults).
    if (route.key === 'all-documents') {
      const query = allDocumentsQueryString(route)
      if (query) href += `${href.includes('?') ? '&' : '?'}${query}`
    }
    // Append block fragment if present
    if (route.id.blockRef) {
      href += `#${route.id.blockRef}${serializeBlockRange(route.id.blockRange)}`
    }
    return href
  }

  const docRoute = typeof route !== 'string' && route.key == 'document' ? route : null
  const docId = typeof route === 'string' ? null : route.key == 'document' ? route.id : null
  let href: string | undefined = undefined
  if (typeof route == 'string') {
    href = route
  } else if (docRoute && docId) {
    href = options?.hmUrlHref
      ? routeToHmUrl(docRoute) ?? undefined
      : routeToUrl(docRoute, {
          hostname: options?.origin || null,
          originHomeId: options?.originHomeId,
        }) ?? undefined
  }
  return href
}

export function useRouteLink(route: NavRoute | string | null, opts?: UseRouteLinkOpts) {
  const context = useContext(UniversalAppContext)

  if (!route)
    return {
      onClick: undefined,
      href: undefined,
      tag: 'a',
    }
  if (!context) throw new Error('useRouteLink must be used in a UniversalRoutingProvider')

  if (typeof route !== 'string') route = mountedAgentRoute(route)

  const href = routeToHref(route, {
    hmUrlHref: context.hmUrlHref,
    originHomeId: opts?.originHomeId || context.originHomeId,
    origin: opts?.origin,
  })

  const onClick = context.openRoute
    ? (e: React.MouseEvent<HTMLElement>) => {
        e?.stopPropagation()
        const openInNewWindow = opts?.newWindow || e.metaKey || e.ctrlKey || e.shiftKey
        if (openInNewWindow) {
          if (opts?.newWindow) opts.onClick?.(e)
          if (context.openRouteNewWindow) {
            e.preventDefault()
            if (typeof route === 'string') {
              context.openUrl(route.startsWith('http') ? route : `https://${route}`, true)
            } else {
              context.openRouteNewWindow(route)
            }
          }
          return // default behavior will not be stopped on web
        }
        e.preventDefault()
        opts?.onClick?.(e)
        if (typeof route === 'string') {
          context.openUrl(route.startsWith('http') ? route : `https://${route}`)
        } else if (context.openRoute) {
          // A click is a new navigation even when its URL and route object are unchanged.
          context.openRoute({...route}, opts?.replace)
        } else {
          console.error('No openRoute function in UniversalAppContext. Cannot open route', route)
        }
      }
    : undefined

  return {
    href: href || '/',
    tag: 'a',
    onClick,
    // Panels multiply every document and account into many URLs; keep crawlers on the documents.
    ...(href && isViewTermPath(href) ? {rel: 'nofollow'} : {}),
    ...(opts?.newWindow ? {target: '_blank', rel: 'noopener noreferrer'} : {}),
  }
}
