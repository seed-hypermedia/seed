// Validate only on explicit submission; typing never starts a request.
import {base58btc} from 'multiformats/bases/base58'
import {refFromUrl, siteUrlParts} from './ids'

// Both public-key families occur in main's reader (notably P-256 comment authors).
function accountId(value: string): boolean {
  if (value.length !== 48 && value.length !== 49) return false
  try {
    const key = base58btc.decode(value)
    return (
      (key.length === 34 && key[0] === 0xed && key[1] === 0x01) ||
      (key.length === 35 && key[0] === 0x80 && key[1] === 0x24 && (key[2] === 2 || key[2] === 3))
    )
  } catch {
    return false
  }
}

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
      if (!ref || !accountId(ref.split('/')[0]!)) return invalid
      if (ref.split('/').some((s) => s.startsWith(':'))) return invalid
    } else if (!url.hostname.includes('.') || !siteUrlParts(address)) {
      return invalid
    }
    return {url: url.href, error: ''}
  } catch {
    return invalid
  }
}
