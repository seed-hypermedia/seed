import {unpackHmId, type HMDocumentInfo, type UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getDocumentTitle, hmId, useRouteLink} from '@shm/shared'
import {findDraftForPath, useDraftsForAccountSafe} from '@shm/shared/draft-breadcrumb-context'
import {usePendingDocumentHighlight} from '@shm/shared/pending-document-highlight'
import {useDocumentActions} from '@shm/shared/document-actions-context'
import {useDirectory, useNavigationDocumentInfos} from '@shm/shared/models/entity'
import {MAX_REDIRECT_HOPS} from '@shm/shared/redirects'
import {isDraftPathSegment} from '@shm/shared/utils/breadcrumbs'
import {latestId, pinUrlForResource} from '@shm/shared/utils/entity-id-url'
import {filterDocumentsByTitle, listSpaceDocuments} from '@shm/shared/utils/all-documents-tree'
import {getIndexedCardNavigationTargets} from '@shm/shared/utils/card-navigation'
import {useNavRouteOrNull} from '@shm/shared/utils/navigation'
import {
  Blocks,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Grid3X3,
  Home,
  Layers,
  Link2,
  Pin,
  Lock,
  Plus,
  Search,
  Wrench,
  X,
} from 'lucide-react'
import {useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactElement} from 'react'
import {Button} from './button'
import {DocumentKindIcon, getDocumentKind} from './document-kind-icon'
import {DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger} from './components/dropdown-menu'
import {Input} from './components/input'
import {ScrollArea} from './components/scroll-area'
import {SitePinnedItems} from './site-pinned-items'
import type {MenuItemType} from './options-dropdown'
import {Spinner} from './spinner'
import {Tooltip} from './tooltip'
import {cn} from './utils'

/** Props for the shared site document browser. */
export type IncludeDocumentState = {disabled: boolean; pending: boolean; reason?: string}
export type IncludeDocumentContext = {parentId: UnpackedHypermediaId; signingAccountUid: string; capabilityId?: string}

export interface SiteFileBrowserProps {
  siteId: UnpackedHypermediaId
  activeDocumentId: UnpackedHypermediaId | null
  onAfterNavigate?: () => void
  onPrefetch?: (id: UnpackedHypermediaId) => void
  /** Shows the sidebar Documents heading with filter and creation actions. */
  showHeader?: boolean
  searchVisible?: boolean
  onSearchVisibleChange?: (visible: boolean) => void
  createMenuItem?: MenuItemType | null
  onCreate?: () => void
  onIncludeDocument?: (document: HMDocumentInfo, context: IncludeDocumentContext) => void
  getIncludeDocumentState?: (document: HMDocumentInfo, context?: IncludeDocumentContext) => IncludeDocumentState
}

function titleOf(doc: HMDocumentInfo) {
  const slug = doc.path?.at(-1)
  // An unpublished draft's slug is a placeholder id, not a readable name.
  if (isDraftPathSegment(slug)) return doc.metadata?.name || 'Untitled Document'
  return getDocumentTitle(doc, 'Untitled Document')
}

function DocumentLink({
  documentId,
  onAfterNavigate,
  ...props
}: ComponentProps<'a'> & {documentId: UnpackedHypermediaId; onAfterNavigate?: () => void}) {
  const {href, onClick} = useRouteLink({key: 'document', id: documentId}, {onClick: onAfterNavigate})
  return <a {...props} href={href} onClick={onClick} />
}

function SidebarPinButton({id, title, version}: {id: UnpackedHypermediaId; title: string; version?: string | null}) {
  const actions = useDocumentActions()
  if (!actions.onPinToggle) return null
  const pinUrl = pinUrlForResource(id, version)
  const pinned = actions.isPinned?.(pinUrl) ?? false
  return (
    <Tooltip content={pinned ? 'Unpin' : 'Pin'}>
      <Button
        variant="ghost"
        size="iconSm"
        aria-label={`${pinned ? 'Unpin' : 'Pin'} ${title}`}
        className="text-icon shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
        onClick={(event) => {
          event.stopPropagation()
          actions.onPinToggle?.(pinUrl, {title})
        }}
      >
        <Pin className={cn('size-3.5', pinned && 'fill-current')} />
      </Button>
    </Tooltip>
  )
}

/** Renders published Card navigation, with directory search and unpublished drafts. */
export function SiteFileBrowser({
  siteId,
  activeDocumentId,
  onAfterNavigate,
  onPrefetch,
  showHeader = false,
  searchVisible = false,
  onSearchVisibleChange,
  createMenuItem,
  onCreate,
}: SiteFileBrowserProps) {
  const pendingDocument = usePendingDocumentHighlight()
  const highlightedDocumentId = pendingDocument?.uid === siteId.uid ? pendingDocument : activeDocumentId
  const [query, setQuery] = useState('')
  // Only title search needs the whole space; navigation lists children per expanded row.
  const searching = query.trim().length > 0
  const directoryQuery = useDirectory(searching ? siteId : null, {mode: 'AllDescendants'})
  const draftsQuery = useDraftsForAccountSafe(siteId.uid)
  const directory = directoryQuery.data
  const drafts = draftsQuery.data ?? []
  const isLoading = directoryQuery.isInitialLoading || draftsQuery.isLoading
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (searchVisible) searchInputRef.current?.focus()
  }, [searchVisible])

  const {documents, unpublishedDraftIds} = useMemo(() => listSpaceDocuments(directory, drafts), [directory, drafts])
  const matches = useMemo(() => filterDocumentsByTitle(documents, query), [documents, query])
  const navigation: CardNavigationProps = {
    siteUid: siteId.uid,
    activeDocumentId: highlightedDocumentId,
    onAfterNavigate,
    onPrefetch,
  }
  const createItems = createMenuItem?.children?.filter((item) =>
    [
      'new-document',
      'new-document-collection',
      'new-collection',
      'new-agent',
      'new-app',
      'new-standalone-tool',
      'new-private-document',
    ].includes(item.key),
  )

  function closeSearch() {
    setQuery('')
    onSearchVisibleChange?.(false)
  }

  const homeId = latestId(hmId(siteId.uid))
  // Drafts start collapsed, and open when the active document is one of them.
  const activeIsDraft = !!highlightedDocumentId && unpublishedDraftIds.has(highlightedDocumentId.id)
  const [draftsExpanded, setDraftsExpanded] = useState(activeIsDraft)
  useEffect(() => {
    if (activeIsDraft) setDraftsExpanded(true)
  }, [activeIsDraft])
  const draftsListId = useId()
  // A new space's Home is a draft until its first publish, and has no navigation of its own yet.
  const homeIsDraft = !!findDraftForPath(drafts, siteId.uid, [])
  const route = useNavRouteOrNull()
  const isAllDocumentsRoute = route?.key === 'all-documents'
  const isHomeActive = !isAllDocumentsRoute && highlightedDocumentId?.id === homeId.id
  // The All documents count equals the page's All count: published non-home docs plus unpublished drafts.
  const countDirectory = useDirectory(siteId, {mode: 'AllDescendants'})
  const allDocumentsCount = useMemo(() => {
    if (countDirectory.isLoading || countDirectory.isInitialLoading) return null
    const {documents: allDocs} = listSpaceDocuments(countDirectory.data, drafts)
    return allDocs.length
  }, [countDirectory.data, countDirectory.isLoading, countDirectory.isInitialLoading, drafts])
  const allDocumentsLink = useRouteLink({key: 'all-documents', id: hmId(siteId.uid)}, {onClick: onAfterNavigate})
  const createButton = createItems?.length ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="iconSm" aria-label="Create root document" className="text-icon shrink-0">
          <Plus className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {createItems.map((item) => (
          <DropdownMenuItem
            key={item.key}
            onSelect={() => {
              item.onClick?.(undefined as never)
              onCreate?.()
            }}
          >
            {item.key === 'new-document' ? (
              <FileText className="size-4" />
            ) : item.key === 'new-document-collection' || item.key === 'new-collection' ? (
              <Grid3X3 className="size-4" />
            ) : item.key === 'new-agent' ? (
              <Bot className="size-4" />
            ) : item.key === 'new-app' ? (
              <Blocks className="size-4" />
            ) : item.key === 'new-standalone-tool' ? (
              <Wrench className="size-4" />
            ) : (
              <Lock className="size-4" />
            )}
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-transparent">
      {showHeader && (
        <div className="flex h-12 shrink-0 items-center gap-1 px-3 pt-2">
          <span className="text-icon min-w-0 flex-1 text-xs font-semibold tracking-wide uppercase">Documents</span>
          <Button
            variant="ghost"
            size="iconSm"
            aria-label="Filter documents"
            className="text-icon"
            onClick={() => onSearchVisibleChange?.(!searchVisible)}
          >
            <Search className="size-4" />
          </Button>
          {createButton}
        </div>
      )}
      {searchVisible ? (
        <div className="border-border border-b p-3">
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input
              ref={searchInputRef}
              aria-label="Filter documents"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.preventDefault()
                event.stopPropagation()
                closeSearch()
              }}
              placeholder="Filter documents…"
              className="pr-9 pl-9"
            />
            <Button
              variant="ghost"
              size="iconSm"
              aria-label="Close document search"
              className="absolute top-1/2 right-1 -translate-y-1/2"
              onClick={closeSearch}
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>
      ) : null}

      <ScrollArea className="scroll-area-full-height min-h-0 flex-1" viewportClassName="[&>div]:!block">
        <div className="px-2 pb-4">
          {!searching && (
            <SitePinnedItems
              key={siteId.uid}
              siteId={siteId}
              activeDocumentId={activeDocumentId}
              onAfterNavigate={onAfterNavigate}
            />
          )}
          <div
            className={cn(
              'flex min-w-0 items-center rounded-md',
              isAllDocumentsRoute && 'bg-accent text-accent-foreground',
            )}
          >
            <a
              {...allDocumentsLink}
              aria-current={isAllDocumentsRoute ? 'page' : undefined}
              className="hover:bg-accent/60 focus-visible:ring-ring flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 pl-5 text-left text-sm outline-none focus-visible:ring-2"
            >
              <Layers className="size-4 shrink-0" />
              <span className="truncate">Library</span>
              {allDocumentsCount !== null && (
                <span className="text-muted-foreground ml-auto shrink-0 text-xs">{allDocumentsCount}</span>
              )}
            </a>
          </div>
          <div
            className={cn('flex min-w-0 items-center rounded-md', isHomeActive && 'bg-accent text-accent-foreground')}
          >
            <DocumentLink
              documentId={homeId}
              onAfterNavigate={onAfterNavigate}
              aria-current={isHomeActive ? 'page' : undefined}
              className="hover:bg-accent/60 focus-visible:ring-ring flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 pl-5 text-left text-sm outline-none focus-visible:ring-2"
            >
              <Home className="size-4 shrink-0" />
              <span className="truncate">Home</span>
            </DocumentLink>{' '}
            {!showHeader && createButton}{' '}
          </div>
          {searching ? (
            isLoading ? (
              <div className="flex h-24 items-center justify-center" aria-label="Loading documents">
                <Spinner />
              </div>
            ) : matches.length === 0 ? (
              <p className="text-muted-foreground p-6 text-center text-sm">No documents found</p>
            ) : (
              <div role="list" aria-label="Space documents">
                {matches.map((doc) => {
                  const isActive = doc.id.id === highlightedDocumentId?.id
                  const navigationId = unpublishedDraftIds.has(doc.id.id) ? doc.id : latestId(doc.id)
                  const kind = getDocumentKind(doc)
                  return (
                    <div
                      key={doc.id.id}
                      role="listitem"
                      className={cn(
                        'group flex min-w-0 items-center rounded-md',
                        isActive && 'bg-accent text-accent-foreground',
                      )}
                    >
                      <span className="h-8 w-5 shrink-0" />
                      <DocumentLink
                        documentId={navigationId}
                        onAfterNavigate={onAfterNavigate}
                        aria-current={isActive ? 'page' : undefined}
                        onPointerEnter={() => onPrefetch?.(navigationId)}
                        onFocus={() => onPrefetch?.(navigationId)}
                        className="hover:bg-accent/60 focus-visible:ring-ring flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 text-left text-sm outline-none focus-visible:ring-2"
                      >
                        {kind === 'document' && unpublishedDraftIds.has(doc.id.id) ? (
                          <FileText aria-label="Unpublished draft" className="size-4 shrink-0 text-yellow-500" />
                        ) : (
                          <DocumentKindIcon kind={kind} className="size-4 shrink-0" />
                        )}
                        <span className="truncate">{titleOf(doc)}</span>
                      </DocumentLink>
                      {!unpublishedDraftIds.has(doc.id.id) && (
                        <SidebarPinButton id={navigationId} title={titleOf(doc)} version={doc.version} />
                      )}
                    </div>
                  )
                })}
              </div>
            )
          ) : (
            <>
              <div role="tree" aria-label="Space documents">
                <CardNavigationGroup
                  key={homeId.id}
                  ids={[homeId]}
                  ancestors={[]}
                  homeIsDraft={homeIsDraft}
                  {...navigation}
                />
              </div>
              {unpublishedDraftIds.size > 0 && (
                <div className="mt-3 border-t pt-2">
                  <button
                    type="button"
                    aria-expanded={draftsExpanded}
                    aria-controls={draftsListId}
                    className="text-icon hover:bg-accent/60 focus-visible:ring-ring flex h-8 w-full items-center gap-1 rounded-md pr-2 text-left text-sm outline-none focus-visible:ring-2"
                    onClick={() => setDraftsExpanded(!draftsExpanded)}
                  >
                    <span className="flex w-5 shrink-0 items-center justify-center">
                      {draftsExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    </span>
                    Drafts
                  </button>
                  {draftsExpanded && (
                    <div role="list" id={draftsListId} aria-label="Unpublished drafts">
                      {documents
                        .filter((doc) => unpublishedDraftIds.has(doc.id.id))
                        .map((doc) => (
                          <div key={doc.id.id} role="listitem">
                            <DocumentLink
                              documentId={doc.id}
                              onAfterNavigate={onAfterNavigate}
                              aria-current={doc.id.id === highlightedDocumentId?.id ? 'page' : undefined}
                              className={cn(
                                'hover:bg-accent/60 focus-visible:ring-ring flex h-8 w-full items-center gap-2 rounded-md pr-2 pl-5 text-left text-sm outline-none focus-visible:ring-2',
                                doc.id.id === highlightedDocumentId?.id && 'bg-accent text-accent-foreground',
                              )}
                            >
                              <FileText aria-label="Unpublished draft" className="size-4 shrink-0 text-yellow-500" />
                              <span className="truncate">{titleOf(doc)}</span>
                            </DocumentLink>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

type CardNavigationProps = Pick<SiteFileBrowserProps, 'activeDocumentId' | 'onAfterNavigate' | 'onPrefetch'> & {
  siteUid: string
}

/** How a row reached its document through redirects. */
type RedirectWalk = {
  /** Addresses visited so far, starting with the Card's own target. */
  visited: string[]
  /** The first republish address on the way, which keeps presenting the target's document. */
  republishedAt: UnpackedHypermediaId | null
}

type GroupProps = CardNavigationProps & {
  ancestors: string[]
  parent?: UnpackedHypermediaId
  isRootChild?: boolean
  /** Home has a draft. Without published info, that means home was never published. */
  homeIsDraft?: boolean
}

/** Whether `document` lives inside `parent`: in the same space, at a path below the parent's. */
function livesUnder(parent: UnpackedHypermediaId, document: UnpackedHypermediaId): boolean {
  if (parent.uid !== document.uid) return false
  const parentPath = parent.path ?? []
  const path = document.path ?? []
  return path.length > parentPath.length && parentPath.every((segment, index) => path[index] === segment)
}

/**
 * What to say about a row whose document does not live inside the document that shows its Card, or
 * null when it does. Navigation follows Cards, so a row under a document may be that document's own
 * child or a link to something that lives elsewhere, and the two look the same without this.
 */
function linkedFrom(parent: UnpackedHypermediaId | undefined, document: UnpackedHypermediaId): string | null {
  if (!parent || livesUnder(parent, document)) return null
  const path = document.path?.length ? `/${document.path.join('/')}` : null
  if (document.uid !== parent.uid) {
    return path
      ? `This is a link. The document lives in another space, at ${path}.`
      : 'This is a link to another space.'
  }
  return path ? `This is a link. The document lives at ${path}.` : 'This is a link to the home document.'
}

/** A slot keeps its original Card key, even if multiple Cards converge on one target. */
type Slot = {key: string; id: UnpackedHypermediaId; walk: RedirectWalk}

function LoadingNavigationRow() {
  return (
    <div
      role="status"
      aria-label="Loading navigation"
      className="text-muted-foreground flex h-8 items-center gap-2 pl-5 text-xs"
    >
      <Spinner /> Loading…
    </div>
  )
}

function CardNavigationGroup({ids, ...props}: GroupProps & {ids: UnpackedHypermediaId[]}) {
  const [revealed, setRevealed] = useState(false)
  const [redirectFrontiers, setRedirectFrontiers] = useState<UnpackedHypermediaId[][]>([])
  const infos = useNavigationDocumentInfos([ids, ...redirectFrontiers], revealed)
  const rows = new Map<string, ReactElement>()
  const neededFrontiers: UnpackedHypermediaId[][] = []
  let frontier: Slot[] = ids.map((id) => ({key: id.id, id, walk: {visited: [id.id], republishedAt: null}}))
  let loading = false
  while (frontier.length) {
    const next: Slot[] = []
    for (const slot of frontier) {
      const row = infos.get(slot.id.id)
      if (!row || row.isLoading) {
        loading = true
        rows.set(slot.key, <LoadingNavigationRow key={slot.key} />)
        continue
      }
      const {id, info, retry} = row
      if (!id) {
        rows.set(
          slot.key,
          <div key={slot.key} role="status" className="text-muted-foreground py-2 pl-5 text-xs">
            Could not resolve {slot.id.id}.
          </div>,
        )
        continue
      }
      if (info?.type === 'tombstone' && props.ancestors.length > 0) continue
      const {visited, republishedAt} = slot.walk
      const walk = id.id === slot.id.id ? slot.walk : {...slot.walk, visited: [...visited, id.id]}
      const document = info?.type === 'document' ? info : null
      const redirect = document?.redirectInfo
      if (redirect) {
        const target = unpackHmId(redirect.target)
        const dest = target?.uid ? latestId(hmId(target.uid, {path: target.path})) : null
        if (dest && !walk.visited.includes(dest.id) && visited.length <= MAX_REDIRECT_HOPS) {
          next.push({
            key: slot.key,
            id: dest,
            walk: {
              visited: [...walk.visited, dest.id],
              republishedAt: republishedAt ?? (redirect.republish ? id : null),
            },
          })
          continue
        }
      }
      rows.set(
        slot.key,
        <CardNavigationEntry
          key={slot.key}
          {...props}
          id={id}
          info={redirect ? null : document}
          walk={walk}
          onRetry={retry}
        />,
      )
    }
    // Keep first-open batches breadth-first. Once visible, a pending Card needn't stop a sibling.
    if ((!revealed && loading) || !next.length) break
    neededFrontiers.push(next.map((slot) => slot.id))
    frontier = next
  }
  // Query observers can gain or lose redirect targets as metadata changes, but the keyed rows
  // always have the same React parent. Discovering another redirect hop cannot remount them.
  if (
    neededFrontiers.length !== redirectFrontiers.length ||
    neededFrontiers.some(
      (needed, i) =>
        needed.length !== redirectFrontiers[i]!.length ||
        needed.some((id, j) => id.id !== redirectFrontiers[i]![j]!.id),
    )
  ) {
    setRedirectFrontiers(neededFrontiers)
  }
  if (!revealed) {
    if (loading) return <LoadingNavigationRow />
    setRevealed(true)
  }
  return <>{ids.map((id) => rows.get(id.id))}</>
}

function CardNavigationEntry({
  id,
  ancestors,
  walk,
  parent,
  info,
  onRetry,
  isRootChild,
  homeIsDraft,
  ...props
}: CardNavigationProps & {
  id: UnpackedHypermediaId
  ancestors: string[]
  walk: RedirectWalk
  parent?: UnpackedHypermediaId
  isRootChild?: boolean
  info: HMDocumentInfo | null
  onRetry: () => Promise<void>
  homeIsDraft?: boolean
}) {
  const [retrying, setRetrying] = useState(false)
  async function retry() {
    setRetrying(true)
    try {
      await onRetry()
    } finally {
      setRetrying(false)
    }
  }
  // A move opens its target; a republish keeps presenting its own address.
  const navigationId = walk.republishedAt ? latestId(walk.republishedAt) : id
  const branchIds = [...ancestors, ...walk.visited, navigationId.id]
  const navigationCards = info?.navigationCards
  const targets = useMemo(() => getIndexedCardNavigationTargets(navigationCards ?? []), [navigationCards])
  const children = targets.filter((target) => !branchIds.includes(target.id))
  const isRoot = ancestors.length === 0
  const active = props.activeDocumentId
  const containsActive = children.some((child) => child.id === active?.id)
  const [expanded, setExpanded] = useState(containsActive)
  useEffect(() => {
    if (containsActive) setExpanded(true)
  }, [containsActive])

  // A moved address can resolve back to an ancestor even when its written link differs.
  if (ancestors.includes(id.id) || ancestors.includes(navigationId.id)) return null

  const title = info ? info.metadata?.name || navigationId.path?.at(-1) || 'Untitled Document' : 'Unavailable page'
  const isActive = !!active && (active.id === navigationId.id || walk.visited.includes(active.id))
  const unavailable = !info
  const hasChildren = children.length > 0
  // `id` is where the document lives, after any move: a moved document is a link when it left its parent.
  const link = info ? linkedFrom(parent, id) : null
  const contents = (
    <>
      {isRoot && unavailable && homeIsDraft ? (
        <p className="text-muted-foreground px-5 py-2 text-xs">Categories you create on Home will appear here.</p>
      ) : unavailable ? (
        <div role="status" className="text-muted-foreground py-2 pl-5 text-xs">
          Could not load {isRoot ? 'navigation' : 'page'}.
          <button type="button" className="ml-1 underline disabled:no-underline" disabled={retrying} onClick={retry}>
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : (
        children.length > 0 && (
          <CardNavigationGroup ids={children} ancestors={branchIds} parent={id} {...props} isRootChild={isRoot} />
        )
      )}
      {isRoot && !unavailable && children.length === 0 ? (
        <p className="text-muted-foreground px-5 py-2 text-xs">No pages in navigation</p>
      ) : null}
    </>
  )
  if (isRoot) return contents
  return (
    <div role="treeitem" aria-expanded={hasChildren ? expanded : undefined} className={cn(isRootChild && 'ml-4')}>
      <div className={cn('group flex min-w-0 items-center rounded-md', isActive && 'bg-accent text-accent-foreground')}>
        {hasChildren ? (
          <button
            type="button"
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${title}`}
            className="hover:bg-accent/60 focus-visible:ring-ring flex h-8 w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>
        ) : (
          <span className="h-8 w-5 shrink-0" />
        )}
        <DocumentLink
          documentId={navigationId}
          onAfterNavigate={props.onAfterNavigate}
          aria-current={isActive ? 'page' : undefined}
          onPointerEnter={() => props.onPrefetch?.(navigationId)}
          onFocus={() => props.onPrefetch?.(navigationId)}
          className="hover:bg-accent/60 focus-visible:ring-ring flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 text-left text-sm outline-none focus-visible:ring-2"
        >
          <DocumentKindIcon
            kind={getDocumentKind({
              metadata: info?.metadata,
              visibility: info?.visibility,
              isCollection: info?.isCollection,
            })}
            className="size-4 shrink-0"
          />
          <span className="truncate">{title}</span>
          {link ? (
            // Balanced lines leave a two-line tooltip with an empty band on its right, so wrap plainly.
            <Tooltip content={link} side="right" contentClassName="text-wrap" asChild>
              <span
                role="img"
                aria-label={link}
                data-testid="navigation-link-marker"
                className="text-muted-foreground ml-auto flex shrink-0 items-center"
              >
                <Link2 aria-hidden className="size-3.5" />
              </span>
            </Tooltip>
          ) : null}
        </DocumentLink>
        {info && <SidebarPinButton id={navigationId} title={title} version={info.version} />}
      </div>
      {expanded && hasChildren ? (
        <div role="group" className="pl-4">
          {contents}
        </div>
      ) : null}
      {!hasChildren && unavailable ? <div className="pl-4">{contents}</div> : null}
    </div>
  )
}
