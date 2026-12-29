import {normalizeNotifyServiceUrl} from '../notify-url'

/**
 * The notifications of a space come from that space's own server: its site advertises a notify service in
 * `/hm/api/config`, and that service is the only one that may know about the space's private content. These
 * helpers find it. A space without a site, or whose site names no service, falls back to the app's default
 * service, which knows public content only.
 */

/** What a space's site says about itself in `/hm/api/config`, as far as notifications go. */
export type SiteNotifyInfo = {
  /** The notify service the site advertises, or null when it names none. */
  notifyServiceUrl: string | null
  /** The peer ID of the site's server, or null when the site does not say. */
  peerId: string | null
}

/**
 * Reads a site's `/hm/api/config`: the notify service it advertises (`notifyServiceUrl`, the full base URL, on
 * current sites, else the legacy origin-only `notifyServiceHost`) and the peer ID of its server. Throws when the
 * site cannot be asked.
 */
export async function fetchSiteNotifyInfo(siteUrl: string, fetchImpl: typeof fetch = fetch): Promise<SiteNotifyInfo> {
  const resp = await fetchImpl(`${siteUrl.replace(/\/$/, '')}/hm/api/config`, {})
  if (resp.status !== 200) {
    throw new Error(`Space returned status ${resp.status}`)
  }
  let config: {notifyServiceUrl?: unknown; notifyServiceHost?: unknown; peerId?: unknown} | null
  try {
    config = await resp.json()
  } catch {
    throw new Error('Space returned invalid response')
  }
  const advertised =
    typeof config?.notifyServiceUrl === 'string'
      ? config.notifyServiceUrl
      : typeof config?.notifyServiceHost === 'string'
        ? config.notifyServiceHost
        : null
  return {
    notifyServiceUrl: advertised ? normalizeNotifyServiceUrl(advertised) : null,
    peerId: typeof config?.peerId === 'string' && config.peerId ? config.peerId : null,
  }
}

/** The notify service a site advertises, or null when it names none. Throws when the site cannot be asked. */
export async function fetchSiteNotifyServiceUrl(
  siteUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  return (await fetchSiteNotifyInfo(siteUrl, fetchImpl)).notifyServiceUrl
}

/**
 * Why a private space gets no notifications, or null when it gets them or it is not known yet.
 *
 * Only the server of a private space can read it, so only a notify service that reads from that server can tell
 * its members about a mention or a reply. A service says whose private content it knows (`privateContentPeerId`
 * in its snapshot), and the space's site says who its server is (`peerId` in `/hm/api/config`): the space is
 * covered when the two are the same peer.
 *
 * - `no-site`: the space names no server at all.
 * - `site-unreachable`: its server did not answer, so nothing can be said about it.
 * - `service-unreachable`: the notify service did not answer.
 * - `not-covered`: both answered, and the service does not read this space's server.
 */
export type PrivateSpaceNotifyGap = 'no-site' | 'site-unreachable' | 'service-unreachable' | 'not-covered'

export function privateSpaceNotifyGap(input: {
  isPrivate: boolean | undefined
  siteUrl: string | null | undefined
  /** `undefined` while the site is being asked, `null` when it could not be asked. */
  site: SiteNotifyInfo | null | undefined
  /** `undefined` until the service answered once, `null` when it could not be reached. */
  service: {privateContentPeerId?: string | null} | null | undefined
}): PrivateSpaceNotifyGap | null {
  if (!input.isPrivate) return null
  if (!input.siteUrl) return 'no-site'
  if (input.site === undefined) return null
  if (input.site === null) return 'site-unreachable'
  if (input.service === undefined) return null
  if (input.service === null) return 'service-unreachable'
  const known = input.service.privateContentPeerId
  return known && input.site.peerId && known === input.site.peerId ? null : 'not-covered'
}

/** The words an app shows in the To you tab of a private space that gets no notifications. */
export function privateSpaceNotifyGapMessage(
  gap: PrivateSpaceNotifyGap,
  siteUrl: string | null | undefined,
): {title: string; description: string} {
  let host = ''
  try {
    host = siteUrl ? new URL(siteUrl).host : ''
  } catch {
    host = ''
  }
  const server = host ? `its server, ${host},` : 'its server'
  switch (gap) {
    case 'no-site':
      return {
        title: 'No notifications for this space',
        description:
          'This space is private and has no server. Only the server of a private space can notify its members, so mentions and replies here will not appear in this tab.',
      }
    case 'site-unreachable':
      return {
        title: 'Could not reach this space\u2019s server',
        description: `This space is private, and ${server} did not answer. Its notifications cannot be loaded until it does.`,
      }
    case 'service-unreachable':
      return {
        title: 'Could not reach the notification service',
        description:
          'The notification service of this space did not answer. Its notifications cannot be loaded until it does.',
      }
    case 'not-covered':
      return {
        title: 'No notifications for this space',
        description: `This space is private, and ${server} does not run a notification service for it. Mentions and replies here will not appear in this tab or be sent by email. Whoever runs the server can turn it on.`,
      }
  }
}

/**
 * The notify service of a space other than the app's default one, or null when the space is served by the
 * default: its site names no service, or names the default itself.
 */
export function spaceOwnNotifyService(input: {
  siteNotifyServiceUrl: string | null | undefined
  defaultServiceUrl: string | null | undefined
}): string | null {
  const own = normalizeNotifyServiceUrl(input.siteNotifyServiceUrl)
  if (!own) return null
  return own === normalizeNotifyServiceUrl(input.defaultServiceUrl) ? null : own
}

/**
 * The notify service a web page talks to. A site shows one space, so its own advertised service comes first; a
 * gateway shows every space, so there the service chosen at sign-in (the vault's) is used.
 */
export function webNotifyService(input: {
  isGateway: boolean
  siteNotifyServiceUrl: string | null | undefined
  signInNotifyServiceUrl: string | null | undefined
}): string | null {
  const site = normalizeNotifyServiceUrl(input.siteNotifyServiceUrl)
  const signIn = normalizeNotifyServiceUrl(input.signInNotifyServiceUrl)
  return input.isGateway ? signIn ?? site : site ?? signIn
}
