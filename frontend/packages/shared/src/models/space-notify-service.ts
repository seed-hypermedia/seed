import {normalizeNotifyServiceUrl} from '../notify-url'

/**
 * The notifications of a space come from that space's own server: its site advertises a notify service in
 * `/hm/api/config`, and that service is the only one that may know about the space's private content. These
 * helpers find it. A space without a site, or whose site names no service, falls back to the app's default
 * service, which knows public content only.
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
 * The words an app shows in the To you tab of a private space whose inbox request the notify service refused with
 * `PRIVATE_SPACE_NOT_COVERED`: only the server of a private space can read it, so only a service that reads from
 * that server can notify its members.
 */
export function privateSpaceNotCoveredMessage(siteUrl: string | null | undefined): {
  title: string
  description: string
} {
  const title = 'No notifications for this space'
  if (!siteUrl) {
    return {
      title,
      description:
        'This space is private and has no server. Only the server of a private space can notify its members, so mentions and replies here will not appear in this tab.',
    }
  }
  let host = ''
  try {
    host = new URL(siteUrl).host
  } catch {
    host = ''
  }
  const server = host ? `its server, ${host},` : 'its server'
  return {
    title,
    description: `This space is private, and ${server} does not run a notification service for it. Mentions and replies here will not appear in this tab or be sent by email. Whoever runs the server can turn it on.`,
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
