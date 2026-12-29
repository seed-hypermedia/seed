import {useNotifyServiceHost} from '@/models/gateway-settings'
import {useAccount} from '@shm/shared/models/entity'
import {fetchSiteNotifyInfo, spaceOwnNotifyService} from '@shm/shared/models/space-notify-service'
import {useQuery} from '@tanstack/react-query'

/**
 * The notify service of the space on screen. `serviceHost` is the service its own site advertises, or null when
 * the space is served by the app's default service (no site, a site that names none, or one that names the
 * default). `isResolved` turns true once that is known, so a caller does not sync with the default service first
 * and then again with the right one. A site that cannot be reached counts as naming none.
 *
 * `isPrivate`, `siteUrl` and `site` are what `privateSpaceNotifyGap` needs to say whether a private space gets
 * notifications at all: `site` is undefined while the site is being asked and null when it could not be asked.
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
    queryFn: () => fetchSiteNotifyInfo(siteUrl).catch(() => null),
  })
  const isResolved = !!spaceUid && !account.isInitialLoading && (!siteUrl || site.isFetched)
  return {
    serviceHost: isResolved
      ? spaceOwnNotifyService({siteNotifyServiceUrl: site.data?.notifyServiceUrl, defaultServiceUrl: defaultHost})
      : null,
    isResolved,
    isPrivate: account.data?.isPrivate === true,
    siteUrl: siteUrl || null,
    site: site.isFetched ? site.data ?? null : undefined,
  }
}
