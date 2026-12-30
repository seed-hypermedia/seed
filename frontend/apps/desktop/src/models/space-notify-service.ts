import {useNotifyServiceHost} from '@/models/gateway-settings'
import {useAccount} from '@shm/shared/models/entity'
import {fetchSiteNotifyServiceUrl, spaceNotifyService} from '@shm/shared/models/space-notify-service'
import {useQuery} from '@tanstack/react-query'

/**
 * The notify service of the space on screen. `serviceHost` is the service its own site advertises, or null when
 * the space is served by the app's default service (no site, or a site that names the default). `hasNoService`
 * is true when the space has a site and the site names no service: nobody notifies for that space, and the
 * default service is not a fallback. `isResolved` turns true once this is known, so a caller does not sync with
 * the default service first and then again with the right one. A site that cannot be reached leaves the default
 * in place, without the "no service" claim, which would be a guess.
 */
export function useSpaceNotifyService(spaceUid: string | null | undefined) {
  const defaultHost = useNotifyServiceHost()
  const account = useAccount(spaceUid || undefined)
  const siteUrl = account.data?.metadata?.siteUrl || ''
  const site = useQuery({
    queryKey: ['space-notify-service', siteUrl],
    enabled: !!siteUrl,
    staleTime: 10 * 60_000,
    retry: 1,
    queryFn: () =>
      fetchSiteNotifyServiceUrl(siteUrl).then(
        (url) => ({reached: true as const, url}),
        () => ({reached: false as const, url: null}),
      ),
  })
  const isResolved = !!spaceUid && !account.isInitialLoading && (!siteUrl || site.isFetched)
  const service = isResolved
    ? spaceNotifyService({
        siteUrl,
        siteNotifyServiceUrl: site.data?.reached ? site.data.url : undefined,
        defaultServiceUrl: defaultHost,
      })
    : null
  return {
    serviceHost: service?.kind === 'own' ? service.url : null,
    hasNoService: service?.kind === 'none',
    isResolved,
    isPrivate: account.data?.isPrivate === true,
    siteUrl: siteUrl || null,
  }
}
