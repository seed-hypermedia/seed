import {DEFAULT_AGENT_SERVER_URL} from '@/agents-defaults'
import {useAppContext} from '@/app-context'
import {domainResolver} from '@/grpc-client'
import {useForceVaultSync, useLogout, useMyAccountIds, useVaultStatus, useVaultEmail} from '@/models/daemon'
import {useExistingDraft} from '@/models/drafts'
import {readWebBrowserEnabled, useExperiments} from '@/models/experiments'
import {useGatewayUrl} from '@/models/gateway-settings'
import {useUnreadNotificationsBySpace} from '@/models/notification-inbox'
import {
  agentRunUrl,
  agentSessionUrl,
  agentTriggerUrl,
  agentUrl,
  isOmnibarRouteUrlShareable,
  parseBrowserAddress,
  resolveOmnibarNavigation,
  selectValidatedOmnibarSiteUrl,
} from '@/omnibar-url'
import {useRecentAccountIds, useSelectedAccount, useSelectedAccountId} from '@/selected-account'
import {SidebarContext} from '@/sidebar-context'
import {queryDevtoolsOpen, RouteDialog, setQueryDevtoolsOpen} from '@/utils/navigation-container'
import {pathNameify} from '@/utils/path'
import {useNavigate} from '@/utils/useNavigate'
import {useListenAppEvent} from '@/utils/window-events'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useUniversalAppContext, getProfileName, getSpaceName} from '@shm/shared'
import {VaultBackendMode, VaultConnectionStatus} from '@shm/shared/client/.generated/daemon/v1alpha/daemon_pb'
import {DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import {useIsSiteOwner, useSelectedAccountCapability} from '@shm/shared/models/capabilities'
import {useSelectedAccountContacts} from '@shm/shared/models/contacts'
import {
  AccountMenuIdentity,
  AccountMenuSwitcher,
  AccountMenuSection,
  accountMenuContentClassName,
} from '@shm/ui/account-menu'
import {useAccount, useAccounts, useDomain, useResource} from '@shm/shared/models/entity'
import {
  createInspectNavRouteFromRoute,
  getActivityBellTarget,
  getRouteSpaceUid,
  isActivityOpen,
  NavRoute,
} from '@shm/shared/routes'
import {useStream} from '@shm/shared/use-stream'
import {createWebHMUrl, hmId, routeToUrl, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {useNavigationDispatch, useNavigationState, useNavRoute} from '@shm/shared/utils/navigation'
import {AccountAvatar} from '@shm/ui/account-avatar'
import {useCollapseActivity} from '@shm/ui/activity-panel'
import {useSelectedAccountId as useSelectedAgentsAccountId} from '@shm/ui/agents/account'
import {AgentActivityLiveUpdates, useAgentReadBaseline} from '@shm/ui/agents/activity'
import {
  agentRouteServerUrl,
  isLocalAgentServer,
  LOCAL_AGENT_SERVER_LABEL,
  useAgentServerUrls,
  useAgentSession,
  useLocalAgentServerUrl,
} from '@shm/ui/agents/models'
import {useAdoptLegacyAgents} from '@shm/ui/agents/adopt-agents'
import {ASSISTANT_TOGGLE_LABEL, useAssistantPanelToggle} from '@shm/ui/assistant-panel-toggle'
import {Button} from '@shm/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@shm/ui/components/dropdown-menu'
import {LogoutVaultDialog} from '@shm/ui/components/logout-vault-dialog'
import {Popover, PopoverContent, PopoverTrigger} from '@shm/ui/components/popover'
import {focusExploreSearch} from '@shm/ui/explore-search-focus'
import {SpaceSettingsButton} from '@shm/ui/space-settings-button'
import {HMIcon} from '@shm/ui/hm-icon'
import {Back, Forward} from '@shm/ui/icons'
import {Spinner} from '@shm/ui/spinner'
import {TitlebarSection} from '@shm/ui/titlebar'
import {toast} from '@shm/ui/toast'
import {Tooltip} from '@shm/ui/tooltip'
import {useAppDialog} from '@shm/ui/universal-dialog'
import {cn} from '@shm/ui/utils'
import {
  Bell,
  Bot,
  Bookmark,
  ContactRound,
  Globe,
  KeyRound,
  PanelsTopLeft,
  SquarePen,
  ChevronRight,
  Database,
  FileCode2,
  Lock,
  LogIn,
  LogOut,
  PanelLeftClose,
  PanelRightClose,
  Plus,
  Route,
  Search,
  Settings,
  User,
} from 'lucide-react'
import {ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react'
import {BookmarkButton} from './bookmarking'
import {useBookmarksPanel} from './bookmarks-panel'
import {useCreateSpaceDialog} from './create-space-dialog'
import {CopyReferenceButton} from './copy-reference-button'
import {useCreateAccountDialog} from './create-account'
import {useDesktopAuthDialog} from './desktop-auth-dialog'
import {usePublishSite} from './publish-site'
import {SearchInput, SearchInputHandle} from './search-input'
import {ShapeHomeAccountTag, useShapeHomeNeedsShaping} from './shape-home-account-tag'
const OMNIBAR_DOMAIN_STALE_TIME_MS = 3 * 60 * 60 * 1000

function getUrlHostname(url?: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname || null
  } catch {
    return null
  }
}

// The bell belongs to a space, so it only shows on pages inside one.
function NotificationButton() {
  const accountUid = useSelectedAccountId()
  const spaceUid = getRouteSpaceUid(useNavRoute())
  if (!accountUid || !spaceUid) return null
  return <NotificationButtonForAccount accountUid={accountUid} spaceUid={spaceUid} />
}

function NotificationButtonForAccount({accountUid, spaceUid}: {accountUid: string; spaceUid: string}) {
  const navigate = useNavigate()
  const route = useNavRoute()
  const isActive = isActivityOpen(route)
  const collapse = useCollapseActivity(hmId(spaceUid), route.key === 'feed' ? route.tab : 'to-you')
  const unreadCount = useUnreadNotificationsBySpace(accountUid)[spaceUid] ?? 0

  return (
    <Tooltip content="Activity" asChild>
      <Button
        variant="ghost"
        className={cn(
          'window-no-drag relative h-8 rounded-full border-1 p-0',
          isActive
            ? 'border-black/15 bg-black/10 shadow-xs hover:border-black/20 hover:bg-black/15 dark:border-white/15 dark:bg-white/10 dark:hover:border-white/20 dark:hover:bg-white/15'
            : 'border-transparent',
        )}
        aria-label="Activity"
        aria-pressed={isActive}
        onClick={() => {
          const target = getActivityBellTarget(route)
          if (target === 'collapse') collapse()
          else if (target) navigate(target)
        }}
      >
        <Bell className="size-4" />
        {unreadCount > 0 ? (
          <>
            <span aria-hidden="true" className="absolute top-1 right-1 size-2 rounded-full bg-red-500" />
            <span className="sr-only">{unreadCount} unread notifications</span>
          </>
        ) : null}
      </Button>
    </Tooltip>
  )
}

/** Account menu with identity switching, settings, drafts, and personal sites. */
export function AccountProfileButton() {
  const navigate = useNavigate()
  const accountUid = useSelectedAccountId()
  const selectedAccount = useSelectedAccount()
  const {selectedIdentity, setSelectedIdentity} = useUniversalAppContext()
  const selectedIdentityValue = useStream(selectedIdentity)
  const myAccountIds = useMyAccountIds()
  const accountQueries = useAccounts(myAccountIds.data || [])
  const shapeHomeUids = useShapeHomeNeedsShaping()
  const recentAccountIds = useRecentAccountIds()
  const vaultStatus = useVaultStatus()
  const {isPending: isForceVaultSyncPending, mutate: forceVaultSync} = useForceVaultSync()
  const remoteVaultConnected = vaultStatus.data?.connectionStatus === VaultConnectionStatus.CONNECTED
  const vaultEmail = useVaultEmail({enabled: remoteVaultConnected})
  const createSpaceDialog = useCreateSpaceDialog()
  const accountHome = useResource(accountUid ? hmId(accountUid) : undefined)
  const canLogOut = vaultStatus.data?.backendMode === VaultBackendMode.REMOTE
  const [menuOpen, setMenuOpen] = useState(false)
  const requestedSyncForMenuOpen = useRef(false)
  const route = useNavRoute()
  const spaceUid = getRouteSpaceUid(route)
  const capability = useSelectedAccountCapability(spaceUid ? hmId(spaceUid) : undefined)
  const {isSiteOwner} = useIsSiteOwner(spaceUid ?? undefined)
  const contacts = useSelectedAccountContacts()
  const isMember =
    !!spaceUid && contacts.data?.some((contact) => contact.subject === spaceUid && contact.subscribe?.site)
  const role =
    capability?.role === 'owner'
      ? 'Owner'
      : capability?.role === 'writer'
        ? 'Writer'
        : capability?.role === 'agent'
          ? 'Agent'
          : isMember
            ? 'Member'
            : undefined
  const {data: experiments} = useExperiments()
  const queryDevtoolsIsOpen = useStream(queryDevtoolsOpen)
  const routeDialog = useAppDialog(RouteDialog)
  const inspectRoute = useMemo(
    () => (route.key === 'inspect' || route.key === 'inspect-ipfs' ? null : createInspectNavRouteFromRoute(route)),
    [route],
  )
  const createAccountDialog = useCreateAccountDialog()
  const authDialog = useDesktopAuthDialog()
  const [logoutOpen, setLogoutOpen] = useState(false)
  const logout = useLogout({
    onSuccess: () => {
      setLogoutOpen(false)
      toast.success('Logged out')
      authDialog.close()
      setSelectedIdentity?.(null)
      navigate({key: 'onboarding'})
    },
    onError: (error) => {
      toast.error('Failed to log out: ' + (error instanceof Error ? error.message : String(error)))
    },
  })

  const accountOptions = myAccountIds.data?.map((uid, index) => {
    const accountData = accountQueries[index]?.data
    // Fall back to a bare id-only entry so un-onboarded keys (no profile
    // metadata yet) still appear and remain selectable in the switcher,
    // instead of being filtered out and stranding a valid daemon key.
    return accountData ?? {id: hmId(uid), metadata: null}
  })
  accountOptions?.sort((a, b) => {
    const aRecent = recentAccountIds.indexOf(a.id.uid)
    const bRecent = recentAccountIds.indexOf(b.id.uid)
    if (aRecent !== bRecent) {
      if (aRecent === -1) return 1
      if (bRecent === -1) return -1
      return aRecent - bRecent
    }
    return (
      (a.metadata?.name || 'Account').localeCompare(b.metadata?.name || 'Account') || a.id.uid.localeCompare(b.id.uid)
    )
  })
  const hasAccounts = !!myAccountIds.data?.length

  useEffect(() => {
    if (myAccountIds.data?.length === 0 && selectedIdentityValue) {
      setSelectedIdentity?.(null)
    }
  }, [myAccountIds.data, selectedIdentityValue, setSelectedIdentity])

  useEffect(() => {
    if (!menuOpen) {
      requestedSyncForMenuOpen.current = false
      return
    }
    if (!remoteVaultConnected || isForceVaultSyncPending || requestedSyncForMenuOpen.current) return

    requestedSyncForMenuOpen.current = true

    forceVaultSync(undefined, {
      onError: () => {
        // Best-effort refresh when the account switcher opens.
      },
    })
  }, [forceVaultSync, isForceVaultSyncPending, menuOpen, remoteVaultConnected])

  if (!hasAccounts) {
    return (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              aria-label="Account menu"
              className="window-no-drag relative size-8 overflow-hidden rounded-full border-1 border-transparent p-0"
            >
              <div className="bg-muted flex size-8 items-center justify-center rounded-full">
                <User className="text-muted-foreground size-4" />
              </div>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end" className="w-[320px] rounded-2xl p-0">
            <DropdownMenuItem
              className="cursor-pointer gap-3 rounded-none px-4 py-3"
              onClick={() => authDialog.open({initialSubmit: {type: 'login'}})}
            >
              <div className="flex size-11 items-center justify-center rounded-full border border-black/10 bg-white dark:border-white/10 dark:bg-black/10">
                <LogIn className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm leading-tight font-medium">Sign in</p>
                <p className="text-muted-foreground mt-1 text-sm leading-tight">I already have a Hypermedia identity</p>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-0 bg-black/10 dark:bg-white/10" />
            <DropdownMenuItem
              className="cursor-pointer gap-3 rounded-none px-4 py-3"
              onClick={() => authDialog.open({initialSubmit: {type: 'register'}})}
            >
              <div className="bg-muted flex size-11 items-center justify-center rounded-full dark:bg-black/20">
                <Plus className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm leading-tight font-medium">Create my identity</p>
                <p className="text-muted-foreground mt-1 text-sm leading-tight">New to Seed Hypermedia</p>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-0 bg-black/10 dark:bg-white/10" />
            <DropdownMenuItem
              className="text-muted-foreground cursor-pointer rounded-none px-4 py-3 text-sm"
              onClick={() => authDialog.open({initialStep: 'custom-identity'})}
            >
              I have a different identity domain
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-0 bg-black/10 dark:bg-white/10" />
            <DropdownMenuItem
              className="cursor-pointer gap-3 rounded-none px-4 py-3 text-sm"
              onClick={() => navigate({key: 'settings'})}
            >
              <Settings className="size-4" />
              App settings
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {authDialog.content}
      </>
    )
  }

  return (
    <>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label="Account menu"
            className="window-no-drag relative size-8 overflow-hidden rounded-full border-1 border-transparent p-0"
          >
            {accountUid ? (
              <HMIcon
                id={hmId(accountUid)}
                name={getProfileName(selectedAccount?.metadata)}
                icon={selectedAccount?.metadata?.icon}
                size={32}
              />
            ) : (
              <div className="bg-muted flex size-8 items-center justify-center rounded-full">
                <User className="text-muted-foreground size-4" />
              </div>
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="end" className={accountMenuContentClassName}>
          <AccountMenuSwitcher
            identity={
              <AccountMenuIdentity
                avatar={
                  accountUid ? (
                    <HMIcon
                      id={hmId(accountUid)}
                      name={getProfileName(selectedAccount?.metadata)}
                      icon={selectedAccount?.metadata?.icon}
                      size={40}
                    />
                  ) : (
                    <User className="size-10" />
                  )
                }
                name={getProfileName(selectedAccount?.metadata)}
                role={role}
                email={remoteVaultConnected ? vaultEmail.data : undefined}
                tag={accountUid && shapeHomeUids.includes(accountUid) ? <ShapeHomeAccountTag /> : undefined}
              />
            }
          >
            {accountOptions?.map((option) =>
              option && option.id.uid !== selectedIdentityValue ? (
                <DropdownMenuItem
                  key={option.id.uid}
                  onSelect={() => {
                    setMenuOpen(false)
                    setSelectedIdentity?.(option.id.uid)
                    navigate({key: 'document', id: hmId(option.id.uid)})
                  }}
                >
                  <AccountAvatar id={option.id} name={option.metadata?.name} icon={option.metadata?.icon} size={24} />
                  <span className="min-w-0 flex-1 truncate">{getProfileName(option.metadata)}</span>
                  {shapeHomeUids.includes(option.id.uid) ? <ShapeHomeAccountTag /> : null}
                </DropdownMenuItem>
              ) : null,
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                setMenuOpen(false)
                createAccountDialog.open({})
              }}
            >
              <Plus className="size-4" />
              Create account
            </DropdownMenuItem>
          </AccountMenuSwitcher>
          <AccountMenuSection>Settings</AccountMenuSection>
          {accountUid && (
            <DropdownMenuItem
              onClick={() => {
                navigate({key: 'profile', id: hmId(accountUid)})
              }}
            >
              <ContactRound className="size-5" />
              My profile
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => navigate({key: 'account-settings'})}>
            <KeyRound className="size-5" />
            Manage accounts
          </DropdownMenuItem>
          {spaceUid && isSiteOwner ? (
            <DropdownMenuItem onSelect={() => navigate({key: 'site-settings', id: hmId(spaceUid)})}>
              <PanelsTopLeft className="size-5" />
              Space settings
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => navigate({key: 'drafts'})}>
            <SquarePen className="size-5" />
            Drafts
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => navigate({key: 'settings'})}>
            <Settings className="size-4" />
            App settings
          </DropdownMenuItem>
          {experiments?.developerTools ? (
            <>
              <DropdownMenuSeparator className="bg-black/10 dark:bg-white/10" />
              <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">DEVELOPERS</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => setQueryDevtoolsOpen(!queryDevtoolsIsOpen)}>
                <Database className="size-4" />
                {queryDevtoolsIsOpen ? 'Hide React Query Devtools' : 'Show React Query Devtools'}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => routeDialog.open(route)}>
                <Route className="size-4" />
                View Route
              </DropdownMenuItem>
              {inspectRoute ? (
                <DropdownMenuItem onClick={() => navigate(inspectRoute)}>
                  <Search className="size-4" />
                  Inspect
                </DropdownMenuItem>
              ) : null}
            </>
          ) : null}
          <DropdownMenuSeparator />
          <AccountMenuSection>My spaces</AccountMenuSection>
          {accountHome.data?.type === 'document' ? (
            <DropdownMenuItem
              onSelect={() => {
                if (accountUid) navigate({key: 'document', id: hmId(accountUid)})
              }}
            >
              <Globe className="size-5" />
              <span className="truncate">
                {accountHome.data.document.metadata.siteUrl
                  ? getUrlHostname(accountHome.data.document.metadata.siteUrl)
                  : getSpaceName(accountHome.data.document.metadata)}
              </span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              disabled={!accountUid || accountHome.isLoading || accountHome.isError}
              className="font-normal text-green-600 focus:text-green-600 dark:text-green-500 dark:focus:text-green-500"
              onSelect={() => createSpaceDialog.open()}
            >
              <Plus className="size-5 text-green-600 dark:text-green-500" />
              Create space
            </DropdownMenuItem>
          )}
          {canLogOut ? (
            <>
              <DropdownMenuSeparator className="bg-black/10 dark:bg-white/10" />
              <DropdownMenuItem
                className="font-normal"
                variant="destructive"
                onClick={() => {
                  setMenuOpen(false)
                  setLogoutOpen(true)
                }}
              >
                <LogOut className="size-4" />
                Log out
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <LogoutVaultDialog
        open={logoutOpen}
        onOpenChange={setLogoutOpen}
        busy={logout.isLoading}
        onLogOut={() => logout.mutate()}
      />
      {authDialog.content}
      {createAccountDialog.content}
      {createSpaceDialog.content}
      {routeDialog.content}
    </>
  )
}

/**
 * Title bar toggle for the assistant chat panel. Opening it restores the most recently used
 * agent/session (the panel resolves that itself). Styled like the bookmarks button while open.
 */
function AssistantChatButton() {
  const toggle = useAssistantPanelToggle()
  const agentsAccountUid = useSelectedAgentsAccountId()
  // First run on this device: what already happened counts as read, so the panel's unread marks
  // start from now.
  const agentServerUrls = useAgentServerUrls()
  useAgentReadBaseline(agentServerUrls.data, agentsAccountUid)
  // Agents from before agents were documents get a document in the account's own space, in the
  // background. This button is in every window, so this is where that runs.
  useAdoptLegacyAgents(agentsAccountUid)
  if (!toggle) return null
  const isActive = toggle.isOpen
  return (
    <Tooltip content={ASSISTANT_TOGGLE_LABEL} asChild>
      <Button
        variant="ghost"
        className={cn(
          'window-no-drag relative h-8 w-8 rounded-full border p-0',
          isActive
            ? 'border-black/15 bg-black/10 shadow-xs hover:border-black/20 hover:bg-black/15 dark:border-white/15 dark:bg-white/10 dark:hover:border-white/20 dark:hover:bg-white/15'
            : 'border-transparent',
        )}
        aria-pressed={isActive}
        aria-label="Agents"
        onClick={toggle.toggle}
      >
        <Bot className="size-4" />
      </Button>
    </Tooltip>
  )
}

/** Space header toggle for the global bookmarks side panel. */
export function BookmarksButton() {
  const bookmarksPanel = useBookmarksPanel()
  const isActive = bookmarksPanel.isOpen
  return (
    <Tooltip content="Bookmarks" asChild>
      <Button
        variant="ghost"
        className={cn(
          'window-no-drag relative h-8 w-8 rounded-full border p-0',
          isActive
            ? 'border-black/15 bg-black/10 shadow-xs hover:border-black/20 hover:bg-black/15 dark:border-white/15 dark:bg-white/10 dark:hover:border-white/20 dark:hover:bg-white/15'
            : 'border-transparent',
        )}
        aria-label="Bookmarks"
        aria-pressed={isActive}
        onClick={isActive ? bookmarksPanel.close : bookmarksPanel.open}
      >
        <Bookmark className="size-4" />
      </Button>
    </Tooltip>
  )
}
export function PageActionButtons() {
  return (
    <TitlebarSection>
      <AgentActivityConnection />
      <AccountProfileButton />
    </TitlebarSection>
  )
}

/** The space's own tools in its header: Agents, Bookmarks, the Activity bell, and the owner's settings gear. */
export function SpaceHeaderTools() {
  return (
    <div className="flex items-center gap-1">
      <AssistantChatButton />
      <BookmarksButton />
      <NotificationButton />
      <SpaceSettingsGear />
    </div>
  )
}

function SpaceSettingsGear() {
  const route = useNavRoute()
  const navigate = useNavigate()
  const spaceUid = getRouteSpaceUid(route)
  const {isSiteOwner} = useIsSiteOwner(spaceUid ?? undefined)
  if (!spaceUid || !isSiteOwner) return null
  return (
    <SpaceSettingsButton
      spaceUid={spaceUid}
      className="window-no-drag border border-transparent"
      isActive={route.key === 'site-settings'}
      onOpen={() => navigate({key: 'site-settings', id: hmId(spaceUid)})}
    />
  )
}

// Keeps the Agents unread dot live with one connection per app environment. It stays in the window bar, which outlives
// every page, while the Agents button itself is only in the space header.
function AgentActivityConnection() {
  const agentsAccountUid = useSelectedAgentsAccountId()
  const agentServerUrls = useAgentServerUrls()
  return <AgentActivityLiveUpdates serverUrls={agentServerUrls.data} accountUid={agentsAccountUid} />
}

/** Opens Explore across the whole node, independent of the selected site. */
export function ExploreButton({className}: {className?: string}) {
  const route = useNavRoute()
  const navigate = useNavigate()
  const isActive = route.key === 'explore'
  return (
    <Tooltip content="Explore" asChild>
      <Button
        variant="ghost"
        className={cn(
          'window-no-drag h-10 w-full justify-start gap-3 rounded-xl border-0 px-3 text-sm font-semibold',
          isActive
            ? 'bg-sidebar-accent text-brand hover:bg-sidebar-accent/80 hover:text-brand dark:text-sidebar-accent-foreground dark:hover:bg-sidebar-accent/80 dark:hover:text-sidebar-accent-foreground'
            : 'border-transparent',
          className,
        )}
        aria-current={isActive ? 'page' : undefined}
        onClick={() => {
          focusExploreSearch()
          navigate({key: 'explore', context: {type: 'node'}})
        }}
      >
        <Search className="size-4" />
        Explore
      </Button>
    </Tooltip>
  )
}

export function NavigationButtons() {
  const state = useNavigationState()
  const dispatch = useNavigationDispatch()
  if (!state) return null
  return (
    <div className="no-window-drag flex shrink-0 items-center">
      <Button
        size="iconSm"
        onClick={() => dispatch({type: 'pop'})}
        variant="ghost"
        disabled={state.routeIndex <= 0}
        className="rounded-tl-0 rounded-bl-0 shrink-0 has-[>svg]:px-0.5"
      >
        <Back className="size-4.5" />
      </Button>

      <Button
        variant="ghost"
        size="iconSm"
        onClick={() => dispatch({type: 'forward'})}
        disabled={state.routeIndex >= state.routes.length - 1}
        className="rounded-tr-0 rounded-br-0 shrink-0 has-[>svg]:px-0.5"
      >
        <Forward className="size-4.5" />
      </Button>
    </div>
  )
}

export function NavMenuButton({left}: {left?: ReactNode}) {
  const ctx = useContext(SidebarContext)
  const isLocked = useStream(ctx?.isLocked)
  const icon = isLocked ? <PanelLeftClose className="size-4" /> : <PanelRightClose className="size-4" />
  let tooltip = 'Lock Sidebar Open'
  let onPress = ctx?.onLockSidebarOpen
  let key = 'lock'

  if (isLocked) {
    tooltip = 'Close Sidebar'
    onPress = ctx?.onCloseSidebar
    key = 'close'
  }

  // Add a state to track the last click time to debounce clicks
  const lastClickTime = useRef(0)

  const handleClick = () => {
    if (onPress) {
      const now = Date.now()
      // Only process click if it's been more than 300ms since the last click
      if (now - lastClickTime.current > 300) {
        onPress()
        lastClickTime.current = now
      }
    }
  }

  return (
    <div className="flex shrink-0 items-center">
      {left || <div />}
      {ctx && (
        <div className="no-window-drag relative z-10">
          <Tooltip
            content={tooltip}
            key={key} // use this key to make sure the component is unmounted when changes, to blur the button and make tooltip disappear
          >
            <Button
              variant="ghost"
              size="icon"
              key={key}
              aria-label={tooltip}
              className="shrink-0"
              onClick={handleClick}
            >
              {icon}
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  )
}

export function TitlebarTitle() {
  const route = useNavRoute()
  if (route.key !== 'document') return null
  return (
    // @ts-expect-error
    <View userSelect="none" minWidth={100}>
      {/* @ts-expect-error */}
      <DocumentTitle
        id={hmId(route.id.uid, {
          path: route.id.path,
        })}
      />
      {/* @ts-expect-error */}
    </View>
  )
}

// =============================================================================
// OMNIBAR COMPONENT
// =============================================================================

type OmnibarMode = 'idle' | 'focused' | 'search'

/** Label for non-document routes */
function getRouteLabel(route: NavRoute): string | null {
  switch (route.key) {
    case 'onboarding':
      return 'Welcome to Seed Hypermedia'
    case 'library':
      return 'Library'
    case 'drafts':
      return 'Drafts'
    case 'contacts':
      return 'Contacts'
    case 'bookmarks':
      return 'Bookmarks'
    case 'settings':
      return 'Settings'
    case 'api-inspector':
      return 'API Inspector'
    case 'query-documents':
      return 'Query Documents'
    case 'explore':
      return 'Explore'
    case 'draft':
      return 'Draft'
    default:
      return null
  }
}

const ACCOUNT_SETTINGS_TAB_LABELS: Record<string, string> = {
  devices: 'Devices',
  notifications: 'Notifications',
}

/**
 * Breadcrumb shown in the omnibar for the Account Settings page: "Identity
 * Settings" for the vault view, or "<Account name> › <Tab>" when an account is
 * selected.
 */
function AccountSettingsOmnibarLabel({
  accountUid,
  tab,
  isVault,
}: {
  accountUid?: string
  tab?: string
  isVault: boolean
}) {
  const account = useAccount(isVault ? undefined : accountUid)

  if (isVault || !accountUid) {
    return <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">Identity Settings</span>
  }

  const name = getProfileName(account.data?.metadata)
  const tabLabel = ACCOUNT_SETTINGS_TAB_LABELS[tab ?? 'devices'] ?? 'Devices'
  return (
    <span className="text-muted-foreground flex min-w-0 flex-1 items-center gap-1 truncate text-xs">
      <span className="truncate">{name}</span>
      <ChevronRight className="size-3 shrink-0 opacity-60" />
      <span className="shrink-0">{tabLabel}</span>
    </span>
  )
}

/**
 * Token shown instead of a URL for agents routes on the desktop-managed local server.
 *
 * The local server's address is an implementation detail whose port is reassigned every launch, so
 * there is nothing meaningful to display, select, or copy — the route gets a named place instead.
 */
function LocalAgentsOmnibarToken() {
  return (
    <div className="flex min-w-0 flex-1 items-center">
      <div className="bg-muted text-muted-foreground no-select flex items-center gap-1 rounded-full px-2 py-0.5 text-xs">
        <Bot className="size-3" />
        <span>{LOCAL_AGENT_SERVER_LABEL}</span>
      </div>
    </div>
  )
}

/** The omnibar for a BARE-CID schema page: a "Schema" tag followed by the CID. A schema reached
 * from its defining document is a document route (`id` set) and shows the normal /:schema URL. */
function SchemaOmnibarToken({cid}: {cid?: string}) {
  const label = cid
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2" data-testid="schema-omnibar-token">
      <div className="bg-muted text-muted-foreground no-select flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs">
        <FileCode2 className="size-3" />
        <span>Schema</span>
      </div>
      <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs">{label}</span>
    </div>
  )
}

/**
 * Hook to construct displayable URL from current route
 * Priority: validated custom siteUrl > gatewayUrl (never hm://)
 * Returns displayUrl (always shown) and copyableUrl (null for new doc drafts)
 */
function useCurrentRouteUrl(): {
  displayUrl: string | null
  copyableUrl: string | null
} {
  const route = useNavRoute()
  const gwUrl = useGatewayUrl().data || DEFAULT_GATEWAY_URL
  const accountUid = useSelectedAccountId()
  const localAgentServerUrl = useLocalAgentServerUrl()
  // Agents routes on the desktop-managed server have no usable URL: the port is reassigned every
  // launch, so displaying or copying "localhost:<port>/agents/…" only misleads. The omnibar shows
  // the LOCAL_AGENT_SERVER_LABEL token instead.
  const isLocalAgentsRoute = isLocalAgentServer(agentRouteServerUrl(route) || '', localAgentServerUrl.data)
  const agentSession = useAgentSession(
    route.key === 'agent-session' ? route.serverUrl || DEFAULT_AGENT_SERVER_URL : undefined,
    accountUid,
    route.key === 'agent-session' ? route.sessionId : undefined,
  )

  // Get account entity to check for siteUrl
  const routeId = getRouteId(route)

  // Resolve draft (if any) attached to this route. `useExistingDraft` matches
  // listed drafts against the document route id (post-DraftRouteRedirect every
  // route is `key: 'document'`).
  const existingDraft = useExistingDraft(route)
  const draft = existingDraft || null

  // Resolve uid for siteUrl lookup: route > draft fields
  const lookupUid = routeId?.uid || draft?.editUid || draft?.locationUid
  const accountEntity = useResource(lookupUid ? hmId(lookupUid) : null)
  const entitySiteUrl = accountEntity.data?.type === 'document' ? accountEntity.data.document?.metadata?.siteUrl : null
  // Entity metadata is authoritative; otherwise consider the hostname from the current route.
  const candidateSiteUrl = entitySiteUrl || routeId?.hostname || null
  const candidateSiteHostname = getUrlHostname(candidateSiteUrl)
  const shouldValidateSiteUrl = !!candidateSiteHostname && !!lookupUid
  const domainInfo = useDomain(shouldValidateSiteUrl ? candidateSiteHostname : null, {
    enabled: shouldValidateSiteUrl,
    forceCheck: true,
    retry: false,
    staleTime: OMNIBAR_DOMAIN_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  })
  const validatedSiteUrl = selectValidatedOmnibarSiteUrl({
    candidateSiteUrl,
    accountUid: lookupUid,
    registeredAccountUid: domainInfo.data?.registeredAccountUid,
    domainStatus: domainInfo.data?.status,
    isDomainLoading: domainInfo.isLoading,
  })

  // Resource lookup for the current route id. The resource type tells us
  // whether a published document actually exists at this path — anything other
  // than `'document'` means the URL must not be copyable yet.
  const routeResource = useResource(routeId)
  const hasPublishedResource = routeResource.data?.type === 'document'

  // Location-only draft (no `editUid`) = unpublished new doc. We use this even
  // while `useResource` is still loading so the copy button never flashes on
  // for a placeholder path.
  const isLocationOnlyDraft = !!draft && !draft.editUid

  const draftTitle = draft?.metadata?.name

  return useMemo(() => {
    if (route.key === 'web') return {displayUrl: route.url, copyableUrl: route.url}
    if (route.key === 'draft') {
      const hostname = validatedSiteUrl || gwUrl
      if (route.editUid) {
        const url = createWebHMUrl(route.editUid, {
          path: route.editPath,
          hostname,
          originHomeId: validatedSiteUrl ? hmId(route.editUid) : undefined,
        })
        return {displayUrl: url, copyableUrl: url}
      }
      if (route.locationUid) {
        const pathSegment = draftTitle?.trim() ? pathNameify(draftTitle) : route.id
        const newPath = [...(route.locationPath || []), pathSegment]
        const url = createWebHMUrl(route.locationUid, {
          path: newPath,
          hostname,
          originHomeId: validatedSiteUrl ? hmId(route.locationUid) : undefined,
        })
        return {displayUrl: url, copyableUrl: null}
      }
      return {displayUrl: null, copyableUrl: null}
    }

    if (route.key === 'agent') {
      if (isLocalAgentsRoute) return {displayUrl: null, copyableUrl: null}
      const url =
        route.tab === 'triggers' && route.triggerId
          ? agentTriggerUrl(route.serverUrl || DEFAULT_AGENT_SERVER_URL, route.agentId, route.triggerId)
          : agentUrl(route.serverUrl || DEFAULT_AGENT_SERVER_URL, route.agentId, route.tab, route.memoryPath)
      return {displayUrl: url, copyableUrl: url}
    }

    if (route.key === 'agent-session') {
      if (isLocalAgentsRoute) return {displayUrl: null, copyableUrl: null}
      const agentId = route.agentId || agentSession.data?.session.agentId
      if (agentId) {
        const url = agentSessionUrl(route.serverUrl || DEFAULT_AGENT_SERVER_URL, agentId, route.sessionId)
        return {displayUrl: url, copyableUrl: url}
      }
      return {displayUrl: null, copyableUrl: null}
    }

    if (route.key === 'agent-run') {
      if (isLocalAgentsRoute || !route.agentId) return {displayUrl: null, copyableUrl: null}
      const url = agentRunUrl(route.serverUrl || DEFAULT_AGENT_SERVER_URL, route.agentId, route.runId)
      return {displayUrl: url, copyableUrl: url}
    }

    if (routeId) {
      // Unpublished new doc with a location-only draft attached — show
      // slugified preview URL, never copyable.
      if (!hasPublishedResource && isLocationOnlyDraft && draft) {
        const hostname = validatedSiteUrl || gwUrl
        const pathSegment = draftTitle?.trim() ? pathNameify(draftTitle) : draft.id
        const parentPath = routeId.path?.slice(0, -1) ?? []
        const newPath = [...parentPath, pathSegment]
        const url = createWebHMUrl(routeId.uid, {
          path: newPath,
          hostname,
          originHomeId: validatedSiteUrl ? hmId(routeId.uid) : undefined,
        })
        return {displayUrl: url, copyableUrl: null}
      }

      // Standard route URL. Shareable once a published document is confirmed, or once the draft
      // lookup has settled with no draft attached — a document still being discovered (or not
      // found) is still the address the user navigated to. Waiting for the draft lookup guards
      // against copying an unpublished new doc's placeholder path while it is still loading.
      const url = routeToUrl(route, {
        hostname: validatedSiteUrl || gwUrl,
        originHomeId: validatedSiteUrl ? hmId(routeId.uid) : undefined,
      })
      const shareable = isOmnibarRouteUrlShareable({resourceType: routeResource.data?.type, existingDraft})
      return {displayUrl: url, copyableUrl: shareable ? url : null}
    }

    if (route.key === 'inspect-ipfs') {
      // Editing a blob in a document field's context: the logical location is
      // the document's Attributes tab, at that field.
      if (route.editField) {
        const docId = unpackHmId(route.editField.docUrl)
        if (docId) {
          const attributesUrl = routeToUrl({key: 'metadata', id: docId}, {hostname: validatedSiteUrl || gwUrl})
          const url = `${attributesUrl}/${route.editField.field}`
          return {displayUrl: url, copyableUrl: attributesUrl}
        }
      }
      const url = routeToUrl(route, {hostname: validatedSiteUrl || gwUrl})
      return {displayUrl: url, copyableUrl: url}
    }

    if (route.key === 'schema') {
      // Bare-CID form only (the doc form matched routeId above): shown as the Schema token;
      // copying yields the schema blob's ipfs URL.
      const url = `ipfs://${route.cid}`
      return {displayUrl: url, copyableUrl: url}
    }

    return {displayUrl: null, copyableUrl: null}
  }, [
    routeId,
    route,
    validatedSiteUrl,
    gwUrl,
    draftTitle,
    draft,
    isLocationOnlyDraft,
    hasPublishedResource,
    routeResource.data?.type,
    existingDraft,
    agentSession.data,
    isLocalAgentsRoute,
  ])
}

/**
 * Extract ID from route if applicable. After `DraftRouteRedirect`, drafts are
 * served on the `document` route, so we no longer special-case `key: 'draft'`
 * here; unpublished drafts surface via `useResource(routeId)` being not-found.
 */
function getRouteId(route: NavRoute): UnpackedHypermediaId | null {
  if (
    route.key === 'document' ||
    route.key === 'feed' ||
    route.key === 'inspect' ||
    route.key === 'activity' ||
    route.key === 'directory' ||
    route.key === 'collaborators' ||
    route.key === 'comments' ||
    route.key === 'all-documents' ||
    route.key === 'metadata' ||
    route.key === 'profile' ||
    route.key === 'contact' ||
    route.key === 'site-profile' ||
    route.key === 'site-settings'
  ) {
    return route.id
  }
  if (route.key === 'schema') {
    return route.id ?? null
  }
  if (route.key === 'explore') {
    return route.context.type === 'site' ? route.context.id : null
  }
  if (route.key === 'site-settings-emails') {
    return route.accountUid ? hmId(route.accountUid) : null
  }
  return null
}

/**
 * Hook to manage omnibar state machine
 */
function useOmnibarState(currentUrl: string | null) {
  const [mode, setMode] = useState<OmnibarMode>('idle')
  const [inputValue, setInputValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const focus = useCallback(
    (selectAll: boolean = true) => {
      if (currentUrl) {
        setInputValue(currentUrl)
        setMode('focused')
        // Select all text after a tick
        setTimeout(() => {
          if (inputRef.current && selectAll) {
            inputRef.current.select()
          }
        }, 0)
      } else {
        setInputValue('')
        setMode('search')
      }
    },
    [currentUrl],
  )

  const focusSearch = useCallback(() => {
    setInputValue('')
    setMode('search')
    setTimeout(() => {
      inputRef.current?.focus()
    }, 0)
  }, [])

  const blur = useCallback(() => {
    setMode('idle')
    setInputValue('')
  }, [])

  const handleInputChange = useCallback(
    (value: string) => {
      setInputValue(value)
      // If user clears URL content and starts typing non-URL text, switch to search
      if (mode === 'focused' && value !== currentUrl) {
        // Check if it looks like a URL
        const looksLikeUrl =
          value.startsWith('http://') ||
          value.startsWith('https://') ||
          value.startsWith('hm://') ||
          value.startsWith('ipfs://') ||
          (value.includes('.') && !value.includes(' '))

        if (!looksLikeUrl) {
          setMode('search')
        }
      }
    },
    [mode, currentUrl],
  )

  return {
    mode,
    setMode,
    inputValue,
    setInputValue,
    inputRef,
    focus,
    focusSearch,
    blur,
    handleInputChange,
  }
}

/**
 * Main Omnibar component - browser-like address/search bar
 */
export function Omnibar() {
  const route = useNavRoute()
  const {experiments} = useUniversalAppContext()
  const {externalOpen} = useAppContext()
  const navigate = useNavigate()
  const {displayUrl, copyableUrl} = useCurrentRouteUrl()
  const localAgentServerUrl = useLocalAgentServerUrl()
  // Mirrors useCurrentRouteUrl: these routes yield no URL, so the idle bar shows a token instead.
  const isLocalAgentsRoute = isLocalAgentServer(agentRouteServerUrl(route) || '', localAgentServerUrl.data)
  const publishSite = usePublishSite()
  const searchInputRef = useRef<SearchInputHandle>(null)
  const [isSearchLoading, setIsSearchLoading] = useState(false)

  const routeId = getRouteId(route)
  const existingDraft = useExistingDraft(route)
  // Location-only draft (no `editUid`) means an unpublished new doc.
  const isNewDraft = !!(existingDraft && !existingDraft.editUid)
  const isUnsharable = !copyableUrl || isNewDraft

  // Pass null to the omnibar state when the URL isn't shareable so the focused
  // input doesn't prefill with it.
  const {mode, inputValue, inputRef, focus, focusSearch, blur, handleInputChange} = useOmnibarState(
    isUnsharable ? null : copyableUrl,
  )

  // Listen for keyboard shortcuts
  useListenAppEvent('focus_omnibar', (event) => {
    if (event.mode === 'url') {
      focus(true)
    } else {
      focusSearch()
    }
  })

  // Also listen for legacy open_launcher event
  useListenAppEvent('open_launcher', () => {
    focusSearch()
  })

  // Handle URL navigation - returns true if navigation was synchronous
  const handleUrlNavigation = useCallback(
    async (url: string): Promise<boolean> => {
      const target = await resolveOmnibarNavigation(url, {domainResolver, isWebBrowserEnabled: readWebBrowserEnabled})
      if (!target) return false
      if ('route' in target) navigate(target.route)
      else externalOpen(target.externalUrl)
      return true
    },
    [navigate, externalOpen],
  )

  // Handle keyboard events
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        blur()
      } else if (e.key === 'Enter') {
        const webAddress = experiments?.webBrowser ? parseBrowserAddress(inputValue) : null
        if (webAddress) {
          e.preventDefault()
          void handleUrlNavigation(webAddress).then(() => blur())
          return
        }
        if (mode === 'focused') {
          e.preventDefault()
          const url = inputValue.trim()
          if (url) {
            // Check if it's an HTTP URL that needs async resolution
            const isHttpUrl = url.startsWith('http://') || url.startsWith('https://')
            const unpacked = unpackHmId(url)

            if (unpacked || url.startsWith('ipfs://')) {
              // Sync navigation - blur immediately
              handleUrlNavigation(url)
              blur()
            } else if (isHttpUrl) {
              // Async resolution - blur after navigation completes
              handleUrlNavigation(url).then(() => blur())
            } else {
              blur()
            }
          } else {
            blur()
          }
        } else if (mode === 'search') {
          e.preventDefault()
          searchInputRef.current?.handleEnter()
        }
      } else if (e.key === 'ArrowUp' && mode === 'search') {
        e.preventDefault()
        searchInputRef.current?.handleArrowUp()
      } else if (e.key === 'ArrowDown' && mode === 'search') {
        e.preventDefault()
        searchInputRef.current?.handleArrowDown()
      }
    },
    [blur, mode, inputValue, handleUrlNavigation, experiments?.webBrowser],
  )

  // Handle click on idle state to focus
  const handleContainerClick = useCallback(() => {
    if (mode === 'idle') {
      focus(true)
    }
  }, [mode, focus])

  // Handle blur for focused URL mode only
  const handleInputBlur = useCallback(() => {
    // Small delay to allow clicks to register
    setTimeout(() => {
      if (mode === 'focused') {
        blur()
      }
    }, 150)
  }, [mode, blur])

  // Private drafts surface via the existing draft record, not the route schema —
  // post-DraftRouteRedirect the route is `document` even for unpublished drafts.
  const isPrivate = !!(existingDraft && existingDraft.visibility === 'PRIVATE')
  const routeLabel = getRouteLabel(route)
  const displayText = displayUrl || routeLabel || ''

  // Render indicators on the right
  const indicators = isPrivate ? (
    <div className="flex shrink-0 items-center gap-1 px-2">
      <div className="bg-muted text-muted-foreground flex items-center gap-1 rounded-full px-2 py-0.5 text-xs">
        <Lock className="size-3" />
        <span>Private</span>
      </div>
    </div>
  ) : null

  // Idle state - show URL
  if (mode === 'idle') {
    return (
      <div
        className={cn(
          'no-window-drag border-border flex min-w-0 flex-1 cursor-text items-center gap-2 overflow-hidden rounded-full border-2 pl-2',
          'hover:border-border hover:bg-muted/50 bg-white dark:bg-black',
          'transition-colors',
          'max-w-2xl',
          routeId ? 'py-0' : 'py-1',
        )}
        onClick={handleContainerClick}
      >
        <div className="flex min-w-0 flex-1 items-center overflow-hidden">
          {isLocalAgentsRoute ? (
            <LocalAgentsOmnibarToken />
          ) : route.key === 'schema' && !route.id ? (
            <SchemaOmnibarToken cid={route.cid} />
          ) : route.key === 'account-settings' ? (
            <AccountSettingsOmnibarLabel
              accountUid={route.accountUid}
              tab={route.tab}
              isVault={route.view === 'vault'}
            />
          ) : (
            <span
              className={cn(
                'text-muted-foreground min-w-0 flex-1 truncate text-xs',
                // Drafts that haven't been published yet have no shareable URL
                isUnsharable && 'select-none',
              )}
              style={isUnsharable ? {userSelect: 'none', WebkitUserSelect: 'none'} : undefined}
              onCopy={
                isUnsharable
                  ? (e) => {
                      e.preventDefault()
                      e.stopPropagation()
                    }
                  : undefined
              }
            >
              {displayText}
            </span>
          )}
          {indicators}
        </div>
        {routeId ? (
          <div className="mr-1 flex shrink-0 items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            <BookmarkButton id={routeId} className="size-6 min-w-6" />
            {/* Hide copy-reference when
                the doc's URL isn't shareable */}
            {!isUnsharable && (
              <CopyReferenceButton docId={routeId} isBlockFocused={false} latest className="size-6 min-w-6" />
            )}
          </div>
        ) : null}
        {publishSite.content}
      </div>
    )
  }

  // Focused URL state - show editable URL input
  if (mode === 'focused') {
    return (
      <div
        className={cn(
          'no-window-drag flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-full border px-2 py-1',
          'border-primary bg-white dark:bg-black',
          'focus-within:ring-primary focus-within:ring-1',
          'max-w-2xl',
        )}
      >
        <Search className="text-muted-foreground size-3.5 shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={handleInputBlur}
          className={cn(
            'min-w-0 flex-1 truncate border-none! bg-transparent text-xs outline-none',
            'placeholder:text-muted-foreground',
          )}
          autoFocus
        />
        {indicators}
      </div>
    )
  }

  // Search state - input in titlebar, results in dropdown
  return (
    <Popover open={true} onOpenChange={(open) => !open && blur()}>
      <PopoverTrigger asChild>
        <div
          className={cn(
            'no-window-drag flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-full border px-2 py-1',
            'border-primary bg-white dark:bg-black',
            'focus-within:ring-primary focus-within:ring-1',
            'max-w-2xl',
          )}
        >
          <Search className="text-muted-foreground size-3.5 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={inputValue}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            className={cn(
              'min-w-0 flex-1 truncate border-none! bg-transparent text-xs outline-none',
              'placeholder:text-muted-foreground',
            )}
            placeholder="Search documents or paste a URL…"
            autoFocus
          />
          {isSearchLoading ? <Spinner className="text-muted-foreground size-3.5 shrink-0" /> : null}
          {indicators}
        </div>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="no-window-drag w-[var(--radix-popover-trigger-width)] min-w-[400px] border-0 bg-transparent p-0 shadow-none"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="dark:bg-background border-border max-h-[280px] overflow-hidden rounded-md border bg-white p-2 shadow-2xl">
          <SearchInput
            ref={searchInputRef}
            onClose={blur}
            externalSearch={inputValue}
            onExternalSearchChange={handleInputChange}
            hideInput={true}
            onLoadingChange={setIsSearchLoading}
            onSelect={({id, route: selectedRoute}) => {
              if (selectedRoute) {
                navigate(selectedRoute)
              } else if (id) {
                toast.error('Failed to open selected item: ' + id)
              }
              blur()
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
