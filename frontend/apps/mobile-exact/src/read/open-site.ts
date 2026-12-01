// Validate only on explicit submission; typing never starts a request.
import {refFromUrl, siteUrlParts} from './ids'

export function openSite(input: string): {url: string; error: string} {
  const invalid = {url: '', error: 'Enter a valid Seed site URL, like https://hyper.media, or an hm:// document link.'}
  const value = input.trim()
  if (!value || /[\s\\]/.test(value)) return invalid
  // A host without a scheme is a convenient paste/keyboard entry. Never guess a different scheme.
  const address = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`
  try {
    const url = new URL(address)
    if (!['https:', 'http:', 'hm:'].includes(url.protocol) || url.username || url.password) return invalid
    // Reject malformed escapes rather than letting the reader reinterpret them.
    decodeURIComponent(url.pathname)
    if (url.protocol === 'hm:' || url.pathname.startsWith('/hm/')) {
      const ref = refFromUrl(address)
      if (!ref || !/^z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/.test(ref.split('/')[0]!)) return invalid
      if (ref.split('/').some((s) => s.startsWith(':'))) return invalid
    } else if (!url.hostname.includes('.') || !siteUrlParts(address)) {
      return invalid
    }
    return {url: url.href, error: ''}
  } catch {
    return invalid
  }
}
