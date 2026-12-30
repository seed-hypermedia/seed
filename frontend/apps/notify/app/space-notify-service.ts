import {normalizeNotifyServiceUrl, notifyServiceOrigin} from '@shm/shared/notify-url'

const SITE_NOTIFY_LOOKUP_TTL_MS = 10 * 60 * 1000
/** A site that could not be asked is asked again soon; meanwhile its last answer stands. */
const SITE_NOTIFY_FAILED_LOOKUP_TTL_MS = 60 * 1000
const SITE_NOTIFY_LOOKUP_TIMEOUT_MS = 5_000

/** `known` is false until the site has answered once. */
type Lookup = {at: number; ttlMs: number; known: boolean; notifyOrigin: string | null}

/**
 * Answers whether a space's notifications are this service's to send. The notifications of a space come from
 * that space's own server: the notify service its site advertises in `/hm/api/config`. A service the site does
 * not name stays silent. That includes a site that names no service at all: nobody notifies for it, and no other
 * service fills in.
 *
 * A space without a site has no server of its own, so the service that sees its content notifies. A site that
 * cannot be asked keeps its last answer; one that never answered is treated as unknown and notified for, so a
 * restart or a network fault does not drop the notifications of the sites this service does serve.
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

  async function advertisedNotifyOrigin(siteUrl: string): Promise<Lookup> {
    const site = siteUrl.replace(/\/+$/, '')
    const cached = cache.get(site)
    if (cached && now() - cached.at < cached.ttlMs) return cached

    let answered = false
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
        answered = true
      }
    } catch {
      answered = false
    }

    const lookup: Lookup = answered
      ? {at: now(), ttlMs: SITE_NOTIFY_LOOKUP_TTL_MS, known: true, notifyOrigin}
      : {
          at: now(),
          ttlMs: SITE_NOTIFY_FAILED_LOOKUP_TTL_MS,
          known: cached?.known ?? false,
          notifyOrigin: cached?.notifyOrigin ?? null,
        }
    if (cache.size > 2_000) cache.clear()
    cache.set(site, lookup)
    return lookup
  }

  return {
    /** True when the space has a site and that site does not name this service as its notify service. */
    async belongsToAnotherService(siteUrl: string | null | undefined): Promise<boolean> {
      if (!deps.ownOrigin || !siteUrl) return false
      const lookup = await advertisedNotifyOrigin(siteUrl)
      if (!lookup.known) return false
      return lookup.notifyOrigin !== deps.ownOrigin
    },
  }
}
