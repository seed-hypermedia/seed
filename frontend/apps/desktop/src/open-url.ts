import {useAppContext} from '@/app-context'
import {domainResolver} from '@/grpc-client'
import {readWebBrowserEnabled} from '@/models/experiments'
import {resolveOmnibarNavigation} from '@/omnibar-url'
import {useNavigate} from '@/utils/useNavigate'
import {type AppWindowEvent} from '@/utils/window-events'
import {isHttpUrl} from '@shm/shared/utils/navigation'
import {hypermediaUrlToRoute, isCreateSpaceUrl} from '@shm/shared/utils/url-to-route'
import {toast} from '@shm/ui/toast'
import {useMemo} from 'react'

/** Opens Seed routes natively and web links according to the browser preference. */
export function useOpenUrl() {
  const {externalOpen, ipc} = useAppContext()

  const spawn = useNavigate('spawn')
  const push = useNavigate('push')
  return useMemo(() => {
    return (url?: string, newWindow?: boolean) => {
      if (!url) return
      if (isCreateSpaceUrl(url)) {
        ipc.send('focusedWindowAppEvent', {type: 'open_create_space'} satisfies AppWindowEvent)
        return
      }
      const appRoute = hypermediaUrlToRoute(url)
      if (appRoute) {
        if (newWindow) {
          spawn(appRoute)
        } else {
          push(appRoute)
        }
      } else if (isHttpUrl(url)) {
        void resolveOmnibarNavigation(url, {
          domainResolver,
          isWebBrowserEnabled: readWebBrowserEnabled,
        }).then((target) => {
          if (!target) return
          if ('externalUrl' in target) externalOpen(target.externalUrl)
          else (newWindow ? spawn : push)(target.route)
        })
      } else {
        toast.error(`Failed to resolve route for "${url}"`)
      }
    }
  }, [externalOpen, ipc, spawn, push])
}
