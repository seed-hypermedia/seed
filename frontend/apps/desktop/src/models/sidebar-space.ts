import {useSelectedAccountId} from '@/selected-account'
import {getRouteSpaceUid} from '@shm/shared/routes'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {useEffect, useState} from 'react'

/** The space currently represented by the desktop sidebar, including its remembered-space fallback. */
export function useSidebarSpaceUid() {
  const route = useNavRoute()
  const selectedAccountId = useSelectedAccountId()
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
  return routeSite || lastSite || selectedAccountId || null
}
