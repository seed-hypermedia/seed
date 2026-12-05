// Validate only on explicit submission; typing never starts a request.
import {parseSeedAddress} from './address'
import {isUnsupportedQualifier, siteUrlParts} from './ids'

export function openSite(input: string): {url: string; error: string} {
  const invalid = {url: '', error: 'Enter a valid Seed site URL, like https://hyper.media, or an hm:// document link.'}
  const value = input.trim()
  const parsed = parseSeedAddress(value)
  if (parsed.kind !== 'seed' && parsed.kind !== 'web' && !isUnsupportedQualifier(parsed)) return invalid
  const bare = !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)
  // A web URL is only a site candidate, not proof of registration. The loader resolves it.
  // Retain the existing non-content/file guard; never broaden external schemes or credentials.
  if (
    parsed.kind === 'web' &&
    (!new URL(parsed.origin).hostname.includes('.') || !siteUrlParts(bare ? `https://${value}` : value))
  )
    return invalid
  // The doc route also carries uid/path refs. Mark bare hosts so they cannot be mistaken for one.
  return {url: bare ? `@site:${value}` : value, error: ''}
}
