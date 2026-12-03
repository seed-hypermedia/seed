import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {
  getSpaceName,
  hmId,
  ListAccountsRequest,
  useRouteLink,
  useUniversalAppContext,
  useUniversalClient,
} from '@shm/shared'
import {IS_DESKTOP} from '@shm/shared/constants'
import {useSelectedAccountContacts} from '@shm/shared/models/contacts'
import {useDirectory, useSelectedAccountId, useSpacesHomeMetadata} from '@shm/shared/models/entity'
import {ACCOUNT_ACTIVITY_ORDER_QUERY_KEY} from '@shm/shared/models/query-keys'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ChevronsUpDown, Plus, Search} from 'lucide-react'
import {useEffect, useState, type ReactNode} from 'react'
import {Button} from './button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from './components/dropdown-menu'
import {CreateSpaceCallToAction, useOpenCreateSpace, useOwnSpaceMissing} from './create-space-context'
import {focusExploreSearch} from './explore-search-focus'
import {HMIcon} from './hm-icon'
import {SiteFileBrowser, type SiteFileBrowserProps} from './site-file-browser'
import {useNavRouteOrNull} from '@shm/shared/utils/navigation'
import {cn} from './utils'

// How often the web re-reads the activity order. The web has no signal for it yet: the change stream names
// resources a page watches, not the spaces an account has joined.
const WEB_ACTIVITY_ORDER_POLL_MS = 15_000
// How old the activity order may be before a window that regains the focus reads it again. Nothing is asked on a
// timer; this only covers a change the activity feed never reported.
const ACTIVITY_ORDER_STALE_MS = 60_000

/** Tells whether the user is working in this window. */
function useWindowFocused() {
  const [focused, setFocused] = useState(() => typeof document === 'undefined' || document.hasFocus())
  useEffect(() => {
    const update = () => setFocused(document.hasFocus())
    update()
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    return () => {
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
    }
  }, [])
  return focused
}

/** Shared sidebar content for web and desktop; platform shells own its size and visibility. */
export function SiteSidebar({
  siteId,
  unreadNotificationsBySite = {},
  siteSelectorModal = false,
  onNavigate,
  onAfterNavigate,
  explore,
  children,
}: {
  siteId: UnpackedHypermediaId
  unreadNotificationsBySite?: Record<string, number>
  /** Keeps the portaled menu scrollable inside the mobile sidebar's modal dialog. */
  siteSelectorModal?: boolean
  onNavigate: (id: UnpackedHypermediaId) => void
  onAfterNavigate?: () => void
  explore?: ReactNode
  children: ReactNode
}) {
  const {isGateway} = useUniversalAppContext()
  const accountUid = useSelectedAccountId()
  const contacts = useSelectedAccountContacts()
  const siteUids = Array.from(
    new Set(
      accountUid
        ? [
            accountUid,
            ...(contacts.data?.filter((contact) => contact.subscribe?.site).map((contact) => contact.subject) ?? []),
          ]
        : [],
    ),
  )
  const client = useUniversalClient()
  // The desktop does not poll: its main process follows the activity feed and invalidates this query when a
  // document change, comment or profile arrives. Every window hears that, so only the one in use reads the order
  // again; the others keep what they have, stay invalidated, and catch up when they get the focus.
  const windowFocused = useWindowFocused()
  const hasActivityOrder = useQueryClient().getQueryData(ACCOUNT_ACTIVITY_ORDER_QUERY_KEY) !== undefined
  const activityOrder = useQuery({
    queryKey: ACCOUNT_ACTIVITY_ORDER_QUERY_KEY,
    enabled: (IS_DESKTOP || isGateway) && !!accountUid && !!client.listAccounts && (windowFocused || !hasActivityOrder),
    queryFn: async () => {
      const uids: string[] = []
      let pageToken = ''
      do {
        const response = await client.listAccounts!(new ListAccountsRequest({pageSize: 1000, pageToken}))
        uids.push(...response.accounts.map((account) => account.id))
        pageToken = response.nextPageToken
      } while (pageToken)
      return uids
    },
    staleTime: ACTIVITY_ORDER_STALE_MS,
    refetchInterval: IS_DESKTOP ? false : WEB_ACTIVITY_ORDER_POLL_MS,
  })
  const activityRanks = new Map(activityOrder.data?.map((uid, index) => [uid, index]))
  const spacesHomeMetadata = useSpacesHomeMetadata(siteUids)
  const sites = siteUids.map((uid, index) => ({uid, metadata: spacesHomeMetadata.data[index]}))
  sites.sort(
    (a, b) =>
      (activityRanks.get(a.uid) ?? Number.MAX_SAFE_INTEGER) - (activityRanks.get(b.uid) ?? Number.MAX_SAFE_INTEGER),
  )
  // An account without a home document has no space yet: offer to create one instead of listing it.
  const openCreateSpace = useOpenCreateSpace()
  const ownSpaceMissing = useOwnSpaceMissing()
  const showingMissingOwnSpace = ownSpaceMissing && siteId.uid === accountUid
  const ownSite = ownSpaceMissing ? undefined : sites.find((site) => site.uid === accountUid)
  const joinedSites = sites.filter((site) => site.uid !== accountUid)
  const renderSiteItem = ({uid, metadata}: (typeof sites)[number], isOwn: boolean) => {
    const unreadCount = accountUid ? unreadNotificationsBySite[uid] ?? 0 : 0
    const isCurrent = uid === siteId.uid
    return (
      <DropdownMenuItem
        key={uid}
        aria-current={isCurrent ? 'true' : undefined}
        className={cn(
          'gap-3 rounded-lg px-2 font-semibold',
          isOwn ? 'py-2' : 'py-1.5',
          isCurrent && 'bg-sidebar-accent focus:bg-sidebar-accent/80',
        )}
        onSelect={() => {
          onNavigate(hmId(uid))
          onAfterNavigate?.()
        }}
      >
        <HMIcon id={hmId(uid)} name={metadata?.name} icon={metadata?.icon} size={isOwn ? 40 : 24} />
        <span className="min-w-0 flex-1 truncate">{getSpaceName(metadata)}</span>
        {unreadCount > 0 && (
          <>
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-red-500" />
            <span className="sr-only">{unreadCount} unread notifications</span>
          </>
        )}
      </DropdownMenuItem>
    )
  }
  const currentHomeMetadata = useSpacesHomeMetadata([siteId.uid]).data[0]
  const directory = useDirectory(siteId, {mode: 'AllDescendants'})
  const route = useNavRouteOrNull()
  const exploreLink = useRouteLink(
    {key: 'explore', context: {type: 'site', id: siteId}},
    {
      onClick: () => {
        focusExploreSearch()
        onAfterNavigate?.()
      },
    },
  )
  return (
    <aside aria-label="Space sidebar" className="bg-background text-sidebar-foreground flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col px-2 py-4">
        {explore ?? (
          <Button
            asChild
            variant="ghost"
            className={cn(
              'h-10 w-full justify-start gap-3 rounded-xl px-3 text-sm font-semibold',
              route?.key === 'explore' &&
                'bg-sidebar-accent text-brand hover:bg-sidebar-accent/80 hover:text-brand dark:text-sidebar-accent-foreground dark:hover:bg-sidebar-accent/80 dark:hover:text-sidebar-accent-foreground',
            )}
          >
            <a {...exploreLink} aria-current={route?.key === 'explore' ? 'page' : undefined}>
              <Search className="size-4" />
              Explore
            </a>
          </Button>
        )}
        {(IS_DESKTOP || isGateway) && (
          <div className="mt-8 flex flex-col gap-2">
            <span className="text-icon px-1 text-xs font-semibold tracking-wide uppercase">Spaces</span>
            <DropdownMenu modal={siteSelectorModal}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  aria-label="Select space"
                  className="bg-card border-border hover:bg-card/80 text-card-foreground h-15 w-full justify-start gap-3 rounded-xl px-3 py-2 shadow-xs"
                >
                  {showingMissingOwnSpace ? null : (
                    <HMIcon id={siteId} name={currentHomeMetadata?.name} icon={currentHomeMetadata?.icon} size={36} />
                  )}
                  <span className="flex min-w-0 flex-1 flex-col items-start text-left">
                    <span className="w-full truncate text-sm font-semibold">
                      {showingMissingOwnSpace ? 'Select a space' : getSpaceName(currentHomeMetadata)}
                    </span>
                    {directory.data && !showingMissingOwnSpace && (
                      <span className="text-icon text-xs font-normal">
                        {directory.data.length} {directory.data.length === 1 ? 'document' : 'documents'}
                      </span>
                    )}
                  </span>
                  <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-96 w-(--radix-dropdown-menu-trigger-width) overflow-y-auto p-1.5"
              >
                {ownSite && (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-semibold">
                      My Space
                    </DropdownMenuLabel>
                    {renderSiteItem(ownSite, true)}
                  </DropdownMenuGroup>
                )}
                {ownSpaceMissing && openCreateSpace && (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-semibold">
                      My Space
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      className="gap-3 rounded-lg px-2 py-2 font-semibold"
                      onSelect={() => {
                        openCreateSpace()
                        onAfterNavigate?.()
                      }}
                    >
                      <Plus className="size-4" />
                      Create my space
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                )}
                {joinedSites.length > 0 && (
                  <DropdownMenuGroup className={ownSite || (ownSpaceMissing && openCreateSpace) ? 'mt-3' : undefined}>
                    <DropdownMenuLabel className="text-muted-foreground px-2 pt-2 pb-1 text-xs font-semibold">
                      Joined Spaces
                    </DropdownMenuLabel>
                    {joinedSites.map((site) => renderSiteItem(site, false))}
                  </DropdownMenuGroup>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {showingMissingOwnSpace && openCreateSpace ? (
          <CreateSpaceCallToAction className="px-2" onCreate={openCreateSpace} />
        ) : (
          children
        )}
      </div>
    </aside>
  )
}

/** File browser and filtering tools, shared by the sidebar's page and fallback content. */
export function SiteSidebarDocuments(props: SiteFileBrowserProps) {
  const route = useNavRouteOrNull()
  const [searchVisible, setSearchVisible] = useState(false)
  return (
    <SiteFileBrowser
      {...props}
      key={props.siteId.uid}
      activeDocumentId={route?.key === 'explore' ? null : props.activeDocumentId}
      showHeader
      searchVisible={searchVisible}
      onSearchVisibleChange={setSearchVisible}
    />
  )
}
