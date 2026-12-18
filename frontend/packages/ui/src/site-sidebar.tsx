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
import {useLeaveSite} from '@shm/shared/models/join-site'
import {ACCOUNT_ACTIVITY_ORDER_QUERY_KEY} from '@shm/shared/models/query-keys'
import {useQuery} from '@tanstack/react-query'
import {ChevronsUpDown, Link, LogOut, MoreHorizontal, Search} from 'lucide-react'
import {useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode} from 'react'
import {Button} from './button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './components/alert-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './components/dropdown-menu'
import {getWebCopyLinkHostname} from './copy-link-menu'
import {CreateSpaceCallToAction, useOpenCreateSpace, useOwnSpaceMissing} from './create-space-context'
import {focusExploreSearch} from './explore-search-focus'
import {HMIcon} from './hm-icon'
import {SiteFileBrowser, type SiteFileBrowserProps} from './site-file-browser'
import {SpacePrivateBadge} from './space-private-badge'
import {toast} from './toast'
import {useCopyHmLink} from './use-copy-hm-link'
import {useNavRouteOrNull} from '@shm/shared/utils/navigation'
import {cn} from './utils'

// How often the sidebar re-reads the activity order where nothing tells it of changes: on the web, whose change
// stream names the resources a page watches, not the spaces an account has joined.
const ACTIVITY_ORDER_POLL_MS = 15_000
// How old the activity order may be before a window that is shown again reads it once more. Nothing is asked on a
// timer; this only covers a change the activity feed never reported.
const ACTIVITY_ORDER_STALE_MS = 60_000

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
  const {isGateway, origin, onPushReference} = useUniversalAppContext()
  const copyHmLink = useCopyHmLink()
  const [leaveTarget, setLeaveTarget] = useState<{uid: string; name: string} | null>(null)
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false)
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
  // The desktop does not poll: its main process follows the activity feed, invalidates this query in every window
  // when a document change, comment or profile arrives, and reads the order once for all of them.
  const {listAccounts, listAccountActivityOrder} = client
  const activityOrder = useQuery({
    queryKey: ACCOUNT_ACTIVITY_ORDER_QUERY_KEY,
    enabled: (IS_DESKTOP || isGateway) && !!accountUid && !!(listAccountActivityOrder || listAccounts),
    queryFn: async () => {
      if (listAccountActivityOrder) return listAccountActivityOrder()
      const uids: string[] = []
      let pageToken = ''
      do {
        const response = await listAccounts!(new ListAccountsRequest({pageSize: 1000, pageToken}))
        uids.push(...response.accounts.map((account) => account.id))
        pageToken = response.nextPageToken
      } while (pageToken)
      return uids
    },
    staleTime: ACTIVITY_ORDER_STALE_MS,
    refetchInterval: listAccountActivityOrder ? false : ACTIVITY_ORDER_POLL_MS,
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
    const name = getSpaceName(metadata)
    return (
      <SpaceRow
        key={uid}
        uid={uid}
        name={name}
        icon={metadata?.icon}
        iconName={metadata?.name}
        isOwn={isOwn}
        isCurrent={uid === siteId.uid}
        unreadCount={accountUid ? unreadNotificationsBySite[uid] ?? 0 : 0}
        onSelect={() => {
          onNavigate(hmId(uid))
          onAfterNavigate?.()
        }}
        onCopyLink={() => void copySpaceLink(uid, metadata?.siteUrl)}
        onLeave={
          isOwn
            ? undefined
            : () => {
                setLeaveTarget({uid, name})
                setLeaveDialogOpen(true)
              }
        }
      />
    )
  }
  // Copy space's own address, or a gateway URL if none.
  async function copySpaceLink(uid: string, siteUrl: string | undefined) {
    const id = hmId(uid)
    await copyHmLink({id: {...id, hostname: siteUrl || null}, gatewayUrl: getWebCopyLinkHostname(origin)})
    onPushReference?.(id)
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
                    <span className="w-full min-w-0 truncate text-sm font-semibold">
                      {showingMissingOwnSpace ? 'Select a space' : getSpaceName(currentHomeMetadata)}
                    </span>
                    {directory.data && !showingMissingOwnSpace && (
                      <span className="text-icon text-xs font-normal">
                        {directory.data.length} {directory.data.length === 1 ? 'document' : 'documents'}
                      </span>
                    )}
                  </span>
                  {showingMissingOwnSpace ? null : <SpacePrivateBadge uid={siteId.uid} size="sm" />}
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
                      className="border-brand mx-1 my-1 justify-center rounded-lg border bg-transparent px-2 py-2.5"
                      onSelect={() => {
                        openCreateSpace()
                        onAfterNavigate?.()
                      }}
                    >
                      Create space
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
      <LeaveSpaceDialog space={leaveTarget} open={leaveDialogOpen} onOpenChange={setLeaveDialogOpen} />
    </aside>
  )
}

const SPACE_OPTIONS_ATTRIBUTE = 'data-space-options'

/** Arrow keys handling for the space dropdown. */
function moveFocusFromSpaceRow(event: KeyboardEvent<HTMLElement>, row: HTMLElement | null) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const menu = row?.closest('[role="menu"]')
  if (!row || !menu) return
  event.preventDefault()
  const items = Array.from(
    menu.querySelectorAll<HTMLElement>(`[role="menuitem"]:not([data-disabled]):not([${SPACE_OPTIONS_ATTRIBUTE}])`),
  )
  const index = items.indexOf(row)
  const next =
    event.key === 'Home'
      ? items[0]
      : event.key === 'End'
        ? items.at(-1)
        : items[index + (event.key === 'ArrowDown' ? 1 : -1)]
  next?.focus()
}

/**
 * A space in the space menu, with its options button and menu. The options button sits over the row's right end,
 * where the unread dot gives way to it on hover and focus. Touch screens have no hover, so there it is always shown.
 */
function SpaceRow({
  uid,
  name,
  icon,
  iconName,
  isOwn,
  isCurrent,
  unreadCount,
  onSelect,
  onCopyLink,
  onLeave,
}: {
  uid: string
  name: string
  icon?: string
  iconName?: string
  isOwn: boolean
  isCurrent: boolean
  unreadCount: number
  onSelect: () => void
  onCopyLink: () => void
  onLeave?: () => void
}) {
  const [optionsOpen, setOptionsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  // The row is the container's first child; the menu item component does not pass on refs.
  const getRow = () => (containerRef.current?.firstElementChild as HTMLElement | null) ?? null
  return (
    <div ref={containerRef} className="group/space relative">
      <DropdownMenuItem
        aria-current={isCurrent ? 'true' : undefined}
        className={cn(
          'gap-3 rounded-lg px-2 font-semibold [@media(hover:none)]:pr-10',
          isOwn ? 'py-2' : 'py-1.5',
          isCurrent && 'bg-sidebar-accent focus:bg-sidebar-accent/80',
        )}
        onSelect={onSelect}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            setOptionsOpen(true)
          } else {
            moveFocusFromSpaceRow(event, getRow())
          }
        }}
      >
        <HMIcon id={hmId(uid)} name={iconName} icon={icon} size={isOwn ? 40 : 24} />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        <SpacePrivateBadge uid={uid} size="sm" />
        {unreadCount > 0 && (
          <>
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-red-500 group-focus-within/space:invisible group-hover/space:invisible [@media(hover:none)]:visible!"
            />
            <span className="sr-only">{unreadCount} unread notifications</span>
          </>
        )}
      </DropdownMenuItem>
      <DropdownMenuSub open={optionsOpen} onOpenChange={setOptionsOpen}>
        <DropdownMenuSubTrigger
          hideChevron
          aria-label={`${name} options`}
          {...{[SPACE_OPTIONS_ATTRIBUTE]: ''}}
          className="data-[state=open]:bg-accent absolute top-1/2 right-1.5 size-7 -translate-y-1/2 justify-center rounded-md p-0 opacity-0 group-focus-within/space:opacity-100 group-hover/space:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
          onKeyDown={(event) => moveFocusFromSpaceRow(event, getRow())}
        >
          <MoreHorizontal />
        </DropdownMenuSubTrigger>
        <SpaceOptionsContent
          onCopyLink={onCopyLink}
          onLeave={onLeave}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft') return
            event.preventDefault()
            setOptionsOpen(false)
            getRow()?.focus()
          }}
        />
      </DropdownMenuSub>
    </div>
  )
}

/** The options menu of a space. */
function SpaceOptionsContent({
  onCopyLink,
  onLeave,
  onKeyDown,
}: {
  onCopyLink: () => void
  onLeave?: () => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  return (
    <DropdownMenuSubContent className="min-w-48 p-1.5" onKeyDown={onKeyDown}>
      <DropdownMenuItem className="gap-3 rounded-lg px-2 py-2" onSelect={onCopyLink}>
        <Link />
        Copy link
      </DropdownMenuItem>
      {onLeave ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" className="gap-3 rounded-lg px-2 py-2" onSelect={onLeave}>
            <LogOut />
            Leave space…
          </DropdownMenuItem>
        </>
      ) : null}
    </DropdownMenuSubContent>
  )
}

function LeaveSpaceDialog({
  space,
  open,
  onOpenChange,
}: {
  space: {uid: string; name: string} | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const {leaveSite, isPending} = useLeaveSite({siteUid: space?.uid ?? ''})
  async function leave(event: MouseEvent) {
    // Stay open until the contacts are saved, so a failure is reported where the action started.
    event.preventDefault()
    if (!space) return
    try {
      await leaveSite()
      toast.success(`You left ${space.name}`)
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Could not leave ${space.name}`)
    }
  }
  return (
    <AlertDialog open={open} onOpenChange={(next) => (isPending ? undefined : onOpenChange(next))}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave {space?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            It will be removed from your Joined Spaces and you’ll stop being a member.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={isPending} onClick={leave}>
            {isPending ? 'Leaving…' : 'Leave space'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
