// Validate only on explicit submission; typing never starts a request.
import {parseSeedAddress} from './address'
import {isUnsupportedQualifier, siteUrlParts} from './ids'

// A web target is not a Seed document ref. Keep the WHATWG serialization, path, query and fragment.
function openWebAddress(input: string) {
  const invalid = {url: '', error: 'Enter an HTTP or HTTPS web address without credentials.'}
  const value = input.trim()
  if (/^hm:/i.test(value)) return {url: '', error: 'Use Open for an hm:// document link.'}
  if (/[\x00-\x1f\x7f\\]/.test(value)) return invalid

  // Allow a bare host with a port without interpreting an arbitrary scheme as HTTPS.
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(value)
  const hostPort = /^(?:localhost|[\w.-]+\.[\w-]+):\d+(?:[/?#]|$)/i.test(value)
  const address = hasScheme && !hostPort ? value : `https://${value}`
  // URL serialization erases empty userinfo. Reject '@' in the input authority, not in a path or query.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(address)?.[1]
  if (!authority || authority.includes('@')) return invalid
  try {
    const url = new URL(address)
    if (!url.hostname || url.username || url.password) return invalid
    return {url: url.href, error: ''}
  } catch {
    return invalid
  }
}

/** Validate an explicit address submission. Native Open remains the default. */
export function openSite(input: string, asWeb = false): {url: string; error: string} {
  if (asWeb) return openWebAddress(input)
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
