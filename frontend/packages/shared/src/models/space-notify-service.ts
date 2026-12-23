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
