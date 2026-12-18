export function hostnameStripProtocol(hostname?: string | null) {
  return (hostname || '').replace(/^https?:\/\//, '')
}

/** Resume an interrupted hosting setup only for this space or an unclaimed reservation. */
export function reservedSiteSetupUrl(
  site:
    | {url: string; activeConfig: {registeredAccountUid?: string; availableRegistrationSecret?: string} | null}
    | undefined,
  uid: string,
) {
  const config = site?.activeConfig
  if (!site || !config) return
  if (config.registeredAccountUid) return config.registeredAccountUid === uid ? site.url : undefined
  if (!config.availableRegistrationSecret) return
  const setup = new URL('/hm/register', site.url)
  setup.searchParams.set('secret', config.availableRegistrationSecret)
  return setup.toString()
}
