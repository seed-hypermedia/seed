import {grpcClient} from '@/grpc-client'
import {resolveOmnibarUrlToRoute} from '@/omnibar-url'
import type {DomainResolverFn} from '@seed-hypermedia/client'
import type {NavRoute} from '@shm/shared/routes'

type DomainResolution = Awaited<ReturnType<DomainResolverFn>>

const siteHostLookups = new Map<string, Promise<DomainResolution>>()

/** The daemon domain API treats bare hosts as HTTPS. */
function siteDomainKey(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.protocol === 'https:' ? parsed.host : parsed.origin
  } catch {
    return null
  }
}

/**
 * Reads only the daemon's local domain cache (getDomain also matches the siteUrl of locally synced spaces).
 * Never a network request, never checkDomain.
 */
function lookupSiteHost(hostname: string): Promise<DomainResolution> {
  const cached = siteHostLookups.get(hostname)
  if (cached) return cached
  const lookup = grpcClient.daemon
    .getDomain({domain: hostname})
    .then((info) =>
      info.registeredAccountUid ? {registeredAccountUid: info.registeredAccountUid, isGateway: !!info.isGateway} : null,
    )
    .catch(() => null)
  siteHostLookups.set(hostname, lookup)
  return lookup
}

/** Starts the local site lookup for each web link's host, so a later click resolves without waiting. */
export function prefetchSeedSiteLinks(urls: string[]): void {
  for (const url of urls) {
    const host = siteDomainKey(url)
    if (host) lookupSiteHost(host)
  }
}

/** Native route for a link to a Seed site known locally, or null. */
export async function resolveSeedSiteLinkRoute(url: string): Promise<NavRoute | null> {
  const host = siteDomainKey(url)
  if (!host) return null
  const site = await lookupSiteHost(host)
  if (!site) {
    // An unknown host is asked again next time, so a site synced later is recognized.
    siteHostLookups.delete(host)
    return null
  }
  return resolveOmnibarUrlToRoute(url, {domainResolver: async () => site})
}
