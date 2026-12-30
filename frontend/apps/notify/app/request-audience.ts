import {normalizeNotifyServiceUrl, notifyServiceOrigin} from '@shm/shared/notify-url'
import {APIError} from './server-api'

/** The code of the error a request gets when it was signed for another notify service. */
export const WRONG_AUDIENCE = 'wrong-audience'

/**
 * A signed request names the notify service it was written for (`audience`, that service's origin). Apps find the
 * notify service of a space in what the space's site says, so a site can make an app send it signed requests. If
 * a request were good anywhere, that site could pass it on to another notify service within the time window and
 * read the person's inbox there. A service therefore refuses a request written for another service.
 *
 * A request without an audience comes from an app older than the field. Such an app only talks to the services
 * it was configured with, so the request is served, but not with rows about private content.
 */
export function createRequestAudience(deps: {
  /** This service's public base URL (`NOTIFY_SERVICE_HOST`), or empty when it was not told one. */
  ownServiceUrl: string | null | undefined
}) {
  const ownBase = normalizeNotifyServiceUrl(deps.ownServiceUrl)
  let ownOrigin: string | null = null
  try {
    ownOrigin = ownBase ? notifyServiceOrigin(ownBase).toLowerCase() : null
  } catch {
    ownOrigin = null
  }

  return {
    /**
     * Throws when the request was signed for another service. Returns whether the request is bound to this
     * service, which is the condition for answering with private rows. A service that does not know its own
     * address cannot check, and treats every request as its own.
     */
    check(audience: unknown): {bound: boolean} {
      if (!ownOrigin) return {bound: true}
      if (audience === undefined || audience === null) return {bound: false}
      if (typeof audience !== 'string' || audience.toLowerCase() !== ownOrigin) {
        throw new APIError('This request was signed for another notify service', 403, WRONG_AUDIENCE)
      }
      return {bound: true}
    },
  }
}
