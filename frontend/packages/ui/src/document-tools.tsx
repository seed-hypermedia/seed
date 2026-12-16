import {HMListDocumentCollaboratorsOutput, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import type {ResourceTab} from './apps/tabs'
import {
  hmId,
  activityFilterToSlug,
  activitySlugToFilter,
  createInspectNavRoute,
  DocumentPanelRoute,
  InspectRoute,
  NavRoute,
} from '@shm/shared'
import type {InspectTab} from '@shm/shared/routes'
import type {DocumentRoute} from '@shm/shared/routes'
import {isAgentSettingsPage} from '@shm/shared/utils/entity-id-url'
import {useIsomorphicLayoutEffect} from '@shm/shared/utils/use-isomorphic-layout-effect'
import {
  MessageCircle,
  FileCode2,
  FileText,
  Folder,
  GitGraph,
  History,
  Info,
  LucideIcon,
  MessagesSquare,
  House,
  Newspaper,
  Quote,
  Route,
  Shield,
  Users,
  Bot,
  Settings,
  Zap,
  Brain,
} from 'lucide-react'
import {cloneElement, isValidElement, useRef, useState} from 'react'
import {PageTab} from './page-tabs'
import {useMedia} from './use-media'
import {cn} from './utils'
import {HMIcon} from './hm-icon'
import {getCommentAudienceAccountUids} from './members-facepile'

/** Opens a document tool in a panel while preserving the current document or draft. */
export function getDocumentToolRoute(
  currentRoute: NavRoute | undefined,
  id: UnpackedHypermediaId,
  panel: DocumentPanelRoute,
): NavRoute {
  if (currentRoute?.key === 'document' || currentRoute?.key === 'draft' || currentRoute?.key === 'feed') {
    return {...currentRoute, panel}
  }
  if (currentRoute?.key === panel.key) {
    const {
      panel: _panel,
      width: _width,
      ...selection
    } = currentRoute as DocumentPanelRoute & {width?: number; panel?: DocumentPanelRoute | null}
    panel = {...selection, ...panel}
  }
  return {
    key: 'document',
    id:
      currentRoute && 'id' in currentRoute && typeof currentRoute.id !== 'string' && currentRoute.id
        ? currentRoute.id
        : {...id, version: null, latest: true},
    panel,
  }
}

/** Document tools open right panels; inspector tabs keep their own navigation. */
export function DocumentTools({
  id,
  activeTab,
  commentsCount = 0,
  citationsCount = 0,
  collabsCount = 0,
  collaborators,
  metadataCount = 0,
  schemaCid = null,
  activeTabAction,
  currentRoute,
  currentPanel,
  mode = 'document',
  inspectRoute,
  inspectTabs,
  layoutProps,
  hasAgent,
  agentHome,
  activeAgentView,
  resourceTabs,
}: {
  id: UnpackedHypermediaId
  /** A typed resource's own tabs (an app's or a tool's); they replace the document tabs like an agent's. */
  resourceTabs?: ResourceTab[]
  hasAgent?: boolean
  /** Agent resources display their identity home instead of mount content. */
  agentHome?: boolean
  activeAgentView?: DocumentRoute['agentView']
  activeTab?: 'draft' | 'content' | 'comments' | 'collaborators' | 'citations' | 'metadata' | 'schema'
  commentsCount?: number | null
  citationsCount?: number | null
  collabsCount?: number
  /** Existing People-list data for the avatar preview. */
  collaborators?: HMListDocumentCollaboratorsOutput | null
  /** Number of custom (non-built-in) metadata fields shown on the always-visible Attributes tab. */
  metadataCount?: number
  /** The schema CID the document defines (`schemaDefinition`); carried on the `schema` route. */
  schemaCid?: string | null
  /** Rendered immediately to the right of the active tab pill. When no tab is active, rendered as last sibling. */
  activeTabAction?: React.ReactNode
  /** Current page route, retained when opening a panel from a document or draft. */
  currentRoute?: NavRoute
  /** Current panel route, used for active state and existing thread selection. */
  currentPanel?: DocumentPanelRoute | null
  mode?: 'document' | 'inspect'
  inspectRoute?: InspectRoute | null
  inspectTabs?: {
    tab: InspectTab
    label: string
    tooltip: string
    icon: LucideIcon
    count?: number
  }[]
  /** When provided, renders tabs in the same three-segment layout as main content */
  layoutProps?: {
    wrapperProps: React.HTMLAttributes<HTMLDivElement>
    sidebarProps: React.HTMLAttributes<HTMLDivElement>
    mainContentProps: React.HTMLAttributes<HTMLDivElement>
    showSidebars: boolean
  }
}) {
  const peopleAvatars = collaborators ? getCommentAudienceAccountUids(collaborators, !id.path?.length).slice(0, 3) : []
  const peoplePreview = peopleAvatars.length ? (
    <span className="flex shrink-0 -space-x-2" aria-hidden="true">
      {peopleAvatars.map((uid, index) => (
        <span key={`${uid}-${index}`} className="ring-card rounded-full ring-2" style={{zIndex: 3 - index}}>
          <HMIcon
            id={hmId(uid)}
            name={collaborators?.accounts[uid]?.metadata?.name}
            icon={collaborators?.accounts[uid]?.metadata?.icon}
            size={20}
          />
        </span>
      ))}
    </span>
  ) : undefined
  const containerRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const media = useMedia()
  const [showLabels, setShowLabels] = useState(() => !media.xs)

  useIsomorphicLayoutEffect(() => {
    if (!containerRef.current || !measureRef.current) return

    const updateLabelVisibility = () => {
      if (!containerRef.current || !measureRef.current) return

      const container = containerRef.current
      const style = getComputedStyle(container)
      const availableWidth = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      setShowLabels(measureRef.current.offsetWidth <= availableWidth)
    }

    updateLabelVisibility()

    const resizeObserver = new ResizeObserver(() => {
      updateLabelVisibility()
    })
    resizeObserver.observe(containerRef.current)
    resizeObserver.observe(measureRef.current)

    return () => {
      resizeObserver.disconnect()
    }
  }, [activeTab, inspectRoute?.inspectTab, mode])

  const idWithoutBlock = {...id, blockRef: null, blockRange: null}
  const openPanel = (panel: DocumentPanelRoute) => getDocumentToolRoute(currentRoute, id, panel)
  const selectedTab = currentPanel
    ? currentPanel.key === 'activity' && activityFilterToSlug(currentPanel.filterEventType) === 'citations'
      ? 'citations'
      : currentPanel.key
    : activeTab
  const inspectActivityPanelParam =
    inspectRoute?.targetView === 'activity'
      ? (() => {
          const slug = activityFilterToSlug(inspectRoute.targetActivityFilter)
          return slug ? `activity/${slug}` : null
        })()
      : null
  type ToolButton = {
    label: string
    tooltip: string
    icon: LucideIcon
    count?: number | null
    showZeroCount?: boolean
    countPending?: boolean
    active: boolean
    route: NavRoute
    bg?: string
    leading?: React.ReactNode
    /** Which document tool this is; the agent tab bar hides some of them. */
    kind?: 'comments' | 'collaborators' | 'citations' | 'metadata' | 'schema'
  }
  const allButtons: ToolButton[] =
    mode === 'inspect' && inspectRoute
      ? (
          inspectTabs || [
            {
              tab: 'document' as const,
              label: 'Document',
              tooltip: 'Inspect Document State',
              icon: FileText,
            },
            {
              tab: 'changes' as const,
              label: 'Changes',
              tooltip: 'Inspect Document Changes',
              icon: History,
            },
            {
              tab: 'graph' as const,
              label: 'Graph',
              tooltip: 'Inspect Document Version Graph',
              icon: GitGraph,
            },
            {
              tab: 'comments' as const,
              label: 'Comments',
              tooltip: 'Inspect Comments',
              icon: MessagesSquare,
            },
            {
              tab: 'citations' as const,
              label: 'Citations',
              tooltip: 'Inspect Citations',
              icon: Quote,
            },
            {
              tab: 'children' as const,
              label: 'Children',
              tooltip: 'Inspect Child Documents',
              icon: Folder,
            },
            {
              tab: 'authored-comments' as const,
              label: 'Authored',
              tooltip: 'Inspect Authored Comments',
              icon: MessagesSquare,
            },
            {
              tab: 'contacts' as const,
              label: 'Contacts',
              tooltip: 'Inspect Space Contacts',
              icon: Users,
            },
            {
              tab: 'capabilities' as const,
              label: 'Capabilities',
              tooltip: 'Inspect Capabilities',
              icon: Shield,
            },
          ]
        ).map((tab) => ({
          label: tab.label,
          tooltip: tab.tooltip,
          icon: tab.icon,
          count: tab.count,
          active: (inspectRoute.inspectTab || 'document') === tab.tab,
          route: createInspectNavRoute(
            idWithoutBlock,
            inspectRoute.targetView,
            inspectActivityPanelParam,
            inspectRoute.targetOpenComment,
            inspectRoute.targetAccountUid,
            tab.tab === 'document' ? null : tab.tab,
          ),
        }))
      : [
          {
            kind: 'comments' as const,
            label: 'Comments',
            tooltip: 'Open Document Comments',
            icon: MessageCircle,
            active: selectedTab === 'comments',
            count: commentsCount ?? 0,
            showZeroCount: true,
            countPending: commentsCount == null,
            route: openPanel(currentPanel?.key === 'comments' ? currentPanel : {key: 'comments', id: idWithoutBlock}),
          },
          {
            kind: 'collaborators' as const,
            label: `${collabsCount} ${collabsCount === 1 ? 'person' : 'people'}`,
            tooltip: 'Open Document Collaborators',
            icon: Users,
            active: selectedTab === 'collaborators',
            leading: peoplePreview,
            route: openPanel({key: 'collaborators', id: idWithoutBlock}),
          },
          {
            kind: 'citations' as const,
            label: 'Connections',
            tooltip: 'Open Document Connections',
            icon: Route,
            active: selectedTab === 'citations',
            count: citationsCount ?? 0,
            showZeroCount: true,
            countPending: citationsCount == null,
            route: openPanel({
              key: 'activity',
              id: idWithoutBlock,
              filterEventType: activitySlugToFilter('citations'),
            }),
          },
          {
            kind: 'metadata' as const,
            label: 'Attributes',
            tooltip: 'Open Document Attributes',
            icon: Info,
            active: selectedTab === 'metadata',
            count: metadataCount,
            showZeroCount: true,
            route: openPanel({key: 'metadata', id: idWithoutBlock}),
          },
          // The schema a document defines renders above its body (DocumentSchemaSection), so the
          // tab is not offered; it only shows while the `schema` route itself is open, so that
          // route keeps a tab to sit on. The route carries the CID too, so CID-addressed
          // affordances (the dev Inspect) work there.
          ...(activeTab === 'schema'
            ? [
                {
                  kind: 'schema' as const,
                  label: 'Schema',
                  tooltip: 'Open the schema this document defines',
                  icon: FileCode2,
                  active: activeTab === 'schema',
                  route: {key: 'schema', id: idWithoutBlock, cid: schemaCid ?? undefined} as NavRoute,
                },
              ]
            : []),
        ]
  const isAgentTabBar = (hasAgent || agentHome || !!resourceTabs) && mode === 'document'
  // An agent's tab bar is about the agent: Comments only shows once a comment exists (or while it
  // is open); connections, people and attributes never do (attributes live in the options menu).
  const buttons = isAgentTabBar
    ? allButtons.filter((button) => {
        if (button.kind === 'collaborators' || button.kind === 'citations' || button.kind === 'metadata') return false
        if (button.kind === 'comments') return button.active || (commentsCount ?? 0) > 0
        return true
      })
    : allButtons
  if (isAgentTabBar) {
    // Agent views replace the document body, so the agent tab bar needs a tab back to it.
    // Link to the latest content at the base path, never the resolved version.
    const documentRoute: NavRoute = {
      key: 'document',
      id: {...idWithoutBlock, version: null, latest: true},
      panel: currentPanel || undefined,
    }
    const agentTabs: {view: NonNullable<DocumentRoute['agentView']>; label: string; icon: LucideIcon}[] = hasAgent
      ? [
          {view: 'sessions', label: 'Sessions', icon: Bot},
          {view: 'triggers', label: 'Triggers', icon: Zap},
          {view: 'memory', label: 'Memory', icon: Brain},
          {view: 'access', label: 'People', icon: Users},
          {view: 'settings', label: 'Settings', icon: Settings},
        ]
      : []
    if (resourceTabs) buttons.unshift(...resourceTabs)
    else
      buttons.unshift(
        // An agent document's base URL is its Home: the document that is its instructions. A
        // document that merely advertises a server keeps its Content tab beside the agent tabs.
        agentHome
          ? {
              label: 'Home',
              tooltip: 'Open the agent’s document: its instructions and tools',
              icon: House,
              active: !activeAgentView && (activeTab == 'draft' || activeTab == 'content'),
              route: documentRoute,
            }
          : {
              label: 'Content',
              tooltip: 'Open Content',
              icon: Newspaper,
              active: !activeAgentView && (activeTab == 'draft' || activeTab == 'content'),
              route: documentRoute,
            },
        ...agentTabs.map(({view, label, icon}) => ({
          label,
          tooltip: `Open agent ${label.toLowerCase()}`,
          icon,
          // Subpages keep their tab lit: a transcript under Sessions, the settings pages under Settings.
          active:
            activeAgentView === view ||
            (view === 'sessions' && (activeAgentView === 'session' || activeAgentView === 'run')) ||
            (view === 'settings' && (isAgentSettingsPage(activeAgentView) || activeAgentView === 'tools')),
          route: {...documentRoute, agentView: view},
        })),
      )
  }
  const hasActive = buttons.some((b) => b.active)
  const standaloneAction =
    !hasActive && activeTabAction
      ? isValidElement(activeTabAction)
        ? cloneElement(activeTabAction as React.ReactElement<{accent?: boolean}>, {accent: true})
        : activeTabAction
      : null
  const tabButtons = (
    <>
      {/* Hidden measurement container with labels always visible */}
      <div className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden" aria-hidden="true">
        <div ref={measureRef} className={cn('flex w-max items-center gap-2', mode === 'inspect' && 'md:gap-4')}>
          {buttons.map((button) => (
            <PageTab
              key={button.label}
              active={button.active}
              route={button.route}
              label={button.label}
              tooltip={button.tooltip}
              icon={button.icon}
              count={button.count}
              showZeroCount={button.showZeroCount}
              countPending={button.countPending}
              bg={button.bg}
              showLabel
              appearance={mode === 'document' ? 'document-tool' : 'default'}
              leading={button.leading}
              moveToPanel={
                mode === 'document' &&
                button.active &&
                'panel' in button.route &&
                currentRoute?.key === button.route.panel?.key
              }
              trailingAction={button.active ? activeTabAction : undefined}
            />
          ))}
          {standaloneAction}
        </div>
      </div>
      {buttons.map((button) => (
        <PageTab
          key={button.label}
          active={button.active}
          route={button.route}
          label={button.label}
          tooltip={button.tooltip}
          icon={button.icon}
          count={button.count}
          showZeroCount={button.showZeroCount}
          countPending={button.countPending}
          bg={button.bg}
          showLabel={hasAgent || !!resourceTabs || showLabels}
          collapsedCount={
            mode === 'document' && 'panel' in button.route && button.route.panel?.key === 'collaborators'
              ? collabsCount
              : undefined
          }
          appearance={mode === 'document' ? 'document-tool' : 'default'}
          leading={button.leading}
          moveToPanel={
            mode === 'document' &&
            button.active &&
            'panel' in button.route &&
            currentRoute?.key === button.route.panel?.key
          }
          trailingAction={button.active ? activeTabAction : undefined}
        />
      ))}
      {standaloneAction}
    </>
  )

  if (hasAgent || resourceTabs)
    return (
      <div ref={containerRef} className="flex min-w-0 items-center gap-2 overflow-x-auto p-1">
        {tabButtons}
      </div>
    )

  if (layoutProps) {
    const {wrapperProps, sidebarProps, mainContentProps, showSidebars} = layoutProps

    if (showSidebars) {
      return (
        <div className="flex w-full shrink-0">
          <div
            {...wrapperProps}
            className={cn(wrapperProps.className, 'flex flex-1 items-center')}
            style={wrapperProps.style}
          >
            <div {...sidebarProps} className={cn(sidebarProps.className, '!h-auto !p-0')} />
            <div
              {...mainContentProps}
              ref={containerRef}
              className={cn(
                mainContentProps.className,
                'flex items-center gap-2 p-1 md:p-2',
                mode === 'document' ? 'flex-wrap' : 'md:gap-4',
              )}
            >
              {tabButtons}
            </div>
            <div {...sidebarProps} className={cn(sidebarProps.className, '!h-auto !p-0')} />
          </div>
        </div>
      )
    }

    // No sidebars: keep the tab row aligned with the centered document header.
    return (
      <div className="flex w-full shrink-0">
        <div style={wrapperProps.style} className="mx-auto flex w-full items-center justify-center">
          <div
            {...mainContentProps}
            ref={containerRef}
            className={cn(
              mainContentProps.className,
              'flex items-center gap-2 p-1 md:p-2',
              mode === 'document' ? 'flex-wrap' : 'md:gap-4',
            )}
          >
            {tabButtons}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex w-full shrink-0">
      <div
        ref={containerRef}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2 p-1 md:p-2',
          mode === 'document' ? 'flex-wrap' : 'md:gap-4',
        )}
      >
        {tabButtons}
      </div>
    </div>
  )
}
