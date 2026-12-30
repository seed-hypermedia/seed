import {normalizeNotifyServiceUrl} from '../notify-url'

/**
 * The notifications of a space come from that space's own server: its site advertises a notify service in
 * `/hm/api/config`, and that service is the only one that may know about the space's private content. These
 * helpers find it. A space without a site uses the app's default service, which knows public content only. A space
 * whose site names no service has no notifications: the default service is not a fallback for it.
 */

/**
 * Reads the notify service a site advertises in its `/hm/api/config`: `notifyServiceUrl` (the full base URL) on
 * current sites, else the legacy origin-only `notifyServiceHost`. Null when the site names none. Throws when the
 * site cannot be asked.
 */
export async function fetchSiteNotifyServiceUrl(
  siteUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const resp = await fetchImpl(`${siteUrl.replace(/\/$/, '')}/hm/api/config`, {})
  if (resp.status !== 200) {
    throw new Error(`Space returned status ${resp.status}`)
  }
  let config: {notifyServiceUrl?: unknown; notifyServiceHost?: unknown} | null
  try {
    config = await resp.json()
  } catch {
    throw new Error('Space returned invalid response')
  }
  if (typeof config?.notifyServiceUrl === 'string') return normalizeNotifyServiceUrl(config.notifyServiceUrl)
  return typeof config?.notifyServiceHost === 'string' ? normalizeNotifyServiceUrl(config.notifyServiceHost) : null
}

/**
 * The words an app shows in the To you tab of a space nobody sends notifications for. Two cases end here. The
 * site of the space names no notify service, and no other service fills in. Or the space is private and the
 * service refused its inbox request with `PRIVATE_SPACE_NOT_COVERED`: only the server of a private space can read
 * it, so only a service that reads from that server can notify its members.
 */
export function spaceWithoutNotificationsMessage(input: {siteUrl: string | null | undefined; isPrivate: boolean}): {
  title: string
  description: string
} {
  const title = 'No notifications for this space'
  if (!input.siteUrl) {
    return {
      title,
      description:
        'This space is private and has no server. Only the server of a private space can notify its members, so mentions and replies here will not appear in this tab.',
    }
  }
  let host = ''
  try {
    host = new URL(input.siteUrl).host
  } catch {
    host = ''
  }
  const outcome =
    'Mentions and replies here will not appear in this tab or be sent by email. Whoever runs the server can turn it on.'
  if (input.isPrivate) {
    const server = host ? `its server, ${host},` : 'its server'
    return {
      title,
      description: `This space is private, and ${server} does not run a notification service for it. ${outcome}`,
    }
  }
  const server = host ? `The server of this space, ${host},` : 'The server of this space'
  return {title, description: `${server} does not run a notification service. ${outcome}`}
}

/** Which notify service an app asks for the notifications of one space. */
export type SpaceNotifyService =
  /** The app's default service: the space has no site, or its site names the default. */
  | {kind: 'default'}
  /** The service the space's own site names. */
  | {kind: 'own'; url: string}
  /** The space has a site and the site names no service. Nobody notifies for it. */
  | {kind: 'none'}

/**
 * The notify service of a space. The notifications of a space come from its own server, so a space whose site
 * names no service has none: the app's default service is not a fallback for it. `siteNotifyServiceUrl` is what
 * the site answered (null for "names none"); pass `undefined` while that is not known, or when the site could not
 * be asked, and the default stands until it is.
 */
export function spaceNotifyService(input: {
  siteUrl: string | null | undefined
  siteNotifyServiceUrl: string | null | undefined
  defaultServiceUrl: string | null | undefined
}): SpaceNotifyService {
  if (!input.siteUrl || input.siteNotifyServiceUrl === undefined) return {kind: 'default'}
  const own = normalizeNotifyServiceUrl(input.siteNotifyServiceUrl)
  if (!own) return {kind: 'none'}
  return own === normalizeNotifyServiceUrl(input.defaultServiceUrl) ? {kind: 'default'} : {kind: 'own', url: own}
}

/**
 * The notify service a web page talks to. A site shows one space, so only the service that site names counts, and
 * a site that names none has no notifications. A gateway shows every space, so there the service chosen at
 * sign-in (the vault's) is used.
 */
export function webNotifyService(input: {
  isGateway: boolean
  siteNotifyServiceUrl: string | null | undefined
  signInNotifyServiceUrl: string | null | undefined
}): string | null {
  const site = normalizeNotifyServiceUrl(input.siteNotifyServiceUrl)
  const signIn = normalizeNotifyServiceUrl(input.signInNotifyServiceUrl)
  return input.isGateway ? signIn ?? site : site
}
