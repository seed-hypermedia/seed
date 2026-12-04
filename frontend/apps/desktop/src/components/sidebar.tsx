import {grpcClient} from '@/grpc-client'
import {ipc} from '@/ipc'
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
import {GenericSidebarContainer} from './sidebar-base'
import {ExploreButton} from './titlebar-common'

const LAST_SIDEBAR_SPACE_KEY = 'seed.sidebar.last-site'

/** Returns the space the sidebar last showed from a route, which it keeps showing on pages without one. */
export function readLastSidebarSpaceUid(): string | null {
  try {
    return localStorage.getItem(LAST_SIDEBAR_SPACE_KEY)
  } catch {
    return null
  }
}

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
  const [lastSite, setLastSite] = useState<string | null>(readLastSidebarSpaceUid)
  useEffect(() => {
    if (!routeSite) return
    setLastSite(routeSite)
    try {
      localStorage.setItem(LAST_SIDEBAR_SPACE_KEY, routeSite)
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
          {!sidebar?.hasPageContent && <FallbackDocuments siteId={siteId} />}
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
