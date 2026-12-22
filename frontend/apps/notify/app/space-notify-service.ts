import {normalizeNotifyServiceUrl, notifyServiceOrigin} from '@shm/shared/notify-url'

const SITE_NOTIFY_LOOKUP_TTL_MS = 10 * 60 * 1000
const SITE_NOTIFY_LOOKUP_TIMEOUT_MS = 5_000

type Lookup = {at: number; notifyOrigin: string | null}

/**
 * Answers whether a space's notifications belong to another notify service: the one its own site advertises in
 * `/hm/api/config`. The notifications of a space come from that space's own server, so a service that is not the
 * advertised one stays silent, or people would be told twice about the same comment.
 *
 * A site that advertises nothing, or cannot be asked, keeps today's behaviour: this service notifies.
 */
export function createSpaceNotifyServiceResolver(deps: {
  /** This service's own public origin, or null when it does not know it (then it never steps back). */
  ownOrigin: string | null
  fetch?: typeof fetch
  now?: () => number
}) {
  const fetchImpl = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const cache = new Map<string, Lookup>()

  async function advertisedNotifyOrigin(siteUrl: string): Promise<string | null> {
    const site = siteUrl.replace(/\/+$/, '')
    const cached = cache.get(site)
    if (cached && now() - cached.at < SITE_NOTIFY_LOOKUP_TTL_MS) return cached.notifyOrigin

    let notifyOrigin: string | null = null
    try {
      const response = await fetchImpl(`${site}/hm/api/config`, {
        signal: AbortSignal.timeout(SITE_NOTIFY_LOOKUP_TIMEOUT_MS),
      })
      if (response.ok) {
        const config = (await response.json()) as {notifyServiceUrl?: unknown; notifyServiceHost?: unknown}
        const advertised = normalizeNotifyServiceUrl(
          typeof config.notifyServiceUrl === 'string'
            ? config.notifyServiceUrl
            : typeof config.notifyServiceHost === 'string'
              ? config.notifyServiceHost
              : null,
        )
        notifyOrigin = advertised ? notifyServiceOrigin(advertised) : null
      }
    } catch {
      notifyOrigin = null
    }

    if (cache.size > 2_000) cache.clear()
    cache.set(site, {at: now(), notifyOrigin})
    return notifyOrigin
  }

  return {
    /** True when the space's site advertises a notify service other than this one. */
    async belongsToAnotherService(siteUrl: string | null | undefined): Promise<boolean> {
      if (!deps.ownOrigin || !siteUrl) return false
      const advertised = await advertisedNotifyOrigin(siteUrl)
      return advertised !== null && advertised !== deps.ownOrigin
    },
  }
}
