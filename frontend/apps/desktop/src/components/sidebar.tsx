import {grpcClient} from '@/grpc-client'
import {ipc} from '@/ipc'
import {useResource} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useUnreadNotificationsBySpace} from '@/models/notification-inbox'
import {useSelectedAccountId} from '@/selected-account'
import {useNavigate} from '@/utils/useNavigate'
import {defaultJoinedSiteUid, hmId} from '@shm/shared'
import {getRouteSpaceUid} from '@shm/shared/routes'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {useOwnSpaceMissing} from '@shm/ui/create-space-context'
import {SiteSidebar, SiteSidebarDocuments} from '@shm/ui/site-sidebar'
import {useSiteSidebar} from '@shm/ui/site-sidebar-context'
import {useEffect, useState} from 'react'
import {useCreateDocumentMenuItem} from './create-doc-button'
import {DesktopDocumentActionsProvider} from './document-actions-provider'
import {GenericSidebarContainer} from './sidebar-base'
import {ExploreButton} from './titlebar-common'

/** The unified desktop sidebar, retaining the site's tree on non-site pages. */
export function AppSidebar() {
  const route = useNavRoute()
  const selectedAccountId = useSelectedAccountId()
  const unreadNotificationsBySite = useUnreadNotificationsBySpace(selectedAccountId)
  useEffect(() => {
    if (selectedAccountId) return
    grpcClient.subscriptions
      .subscribe({account: defaultJoinedSiteUid, path: '', recursive: true})
      .then(() => invalidateQueries([queryKeys.SUBSCRIPTIONS]))
      .catch((error) => console.error('Failed to subscribe to default joined site', error))
  }, [selectedAccountId])
  const routeSite = getRouteSpaceUid(route)
  const [lastSite, setLastSite] = useState<string | null>(() => {
    try {
      return localStorage.getItem('seed.sidebar.last-site')
    } catch {
      return null
    }
  })
  useEffect(() => {
    if (!routeSite) return
    setLastSite(routeSite)
    try {
      localStorage.setItem('seed.sidebar.last-site', routeSite)
    } catch {
      /* Session navigation still works. */
    }
  }, [routeSite])
  const sidebarSpaceUid = routeSite || lastSite || selectedAccountId || null
  const siteId = hmId(sidebarSpaceUid || defaultJoinedSiteUid)
  // A space that doesn't exist yet is not somewhere a new window can open.
  const ownSpaceMissing = useOwnSpaceMissing()
  const reportedSpaceUid = ownSpaceMissing && sidebarSpaceUid === selectedAccountId ? null : sidebarSpaceUid
  useEffect(() => {
    ipc.send('windowSidebarSpace', {spaceUid: reportedSpaceUid})
  }, [reportedSpaceUid])
  const navigate = useNavigate()
  const replace = useNavigate('replace')
  // The onboarding page is the fallback route; when a signed-in window's sidebar
  // already shows an existing space, show that space's home instead.
  const onboardingSpaceUid = route.key === 'onboarding' && selectedAccountId ? sidebarSpaceUid : null
  const onboardingSpaceHome = useResource(onboardingSpaceUid ? hmId(onboardingSpaceUid) : undefined)
  const onboardingSpaceExists = onboardingSpaceHome.data?.type === 'document'
  useEffect(() => {
    if (onboardingSpaceUid && onboardingSpaceExists) replace({key: 'document', id: hmId(onboardingSpaceUid)})
  }, [onboardingSpaceUid, onboardingSpaceExists, replace])
  const sidebar = useSiteSidebar()
  return (
    <GenericSidebarContainer>
      <SiteSidebar
        siteId={siteId}
        unreadNotificationsBySite={unreadNotificationsBySite}
        onNavigate={(id) => navigate({key: 'document', id})}
        explore={<ExploreButton />}
      >
        <div className="h-full min-h-0" ref={sidebar?.setTarget}>
          {!sidebar?.hasPageContent && (
            <DesktopDocumentActionsProvider>
              <FallbackDocuments siteId={siteId} />
            </DesktopDocumentActionsProvider>
          )}
        </div>
      </SiteSidebar>
    </GenericSidebarContainer>
  )
}

function FallbackDocuments({siteId}: {siteId: ReturnType<typeof hmId>}) {
  const {menuItem, content} = useCreateDocumentMenuItem({locationId: siteId})
  return (
    <>
      <SiteSidebarDocuments siteId={siteId} activeDocumentId={null} createMenuItem={menuItem} />
      {content}
    </>
  )
}
