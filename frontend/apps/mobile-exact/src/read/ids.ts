// pkg:read — Hypermedia ids ↔ in-app refs and routes. Pure; no clock, no randomness.
// A "ref" is `uid` or `uid/path/segments` (no version, no fragment). The `doc` route carries it URL-encoded.

export type ParsedRef = {uid: string; path: string[]}

const STATIC_HM_PATHS = new Set([
  'api',
  'download',
  'connect',
  'register',
  'device-link',
  'profile',
  'contact',
  'create-site',
])

/** `hm://uid/a/b?v=…#blk` or `https://host/hm/uid/a/b` → `uid/a/b`; anything else → null. */
export function refFromUrl(url: string): string | null {
  if (!url) return null
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^?#]*)/i.exec(url.trim())
  if (!m) return null
  const scheme = m[1]!.toLowerCase()
  let segs = m[2]!.split('/').filter((s) => s !== '')
  if (scheme === 'hm') {
    // keep segs
  } else if (scheme === 'https' || scheme === 'http') {
    if (segs[1] !== 'hm') return null
    segs = segs.slice(2)
    if (segs.length === 0 || STATIC_HM_PATHS.has(segs[0]!)) return null
  } else {
    return null
  }
  if (segs.length === 0 || !segs[0]) return null
  return segs.map(safeDecode).join('/')
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** The block fragment of an hm URL (`#blockId` or `#blockId[1:5]`), or "". */
export function blockRefFromUrl(url: string): string {
  const i = url.indexOf('#')
  if (i < 0) return ''
  return url.slice(i + 1).replace(/[+[].*$/, '')
}

/**
 * A deep link arrives as the `doc` route's whole parameter (app.json `protocol_handlers`: `/d/%s`), so a ref may be a
 * URL: `hm://uid/a`, `https://host/hm/uid/a` or a site URL `https://host/a`. Returns the URL (percent-decoded once
 * when it came encoded), or "" for an ordinary ref.
 */
export function linkOfRef(ref: string): string {
  let r = ref.trim()
  if (/^[a-z][a-z0-9+.-]*%3A/i.test(r)) r = safeDecode(r)
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(r) ? r : ''
}

/** A site URL (`https://host/a/b`, not `/hm/…`) → its origin and path segments; null otherwise. */
export function siteUrlParts(url: string): {origin: string; path: string[]} | null {
  const m = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(url.trim())
  if (!m) return null
  const segs = m[3]!.split('/').filter((s) => s !== '')
  if (segs[0] === 'hm' || STATIC_SITE_PATHS.has(segs[0] ?? '')) return null
  if (segs.length && /\.[a-z0-9]{2,5}$/i.test(segs[segs.length - 1]!)) return null
  return {origin: `${m[1]!.toLowerCase()}://${m[2]!.toLowerCase()}`, path: segs.map(safeDecode)}
}

const STATIC_SITE_PATHS = new Set(['api', 'ipfs', 'assets', '_next', 'favicon.ico'])

/** The host of a server URL, lowercased ("" if not a URL). */
export function hostOf(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url.trim())
  return m ? m[1]!.toLowerCase() : ''
}

export function parseRef(ref: string): ParsedRef {
  // An encoded route parameter has no literal separator. Plain refs already
  // contain decoded path segments, including possible literal percent escapes.
  const decoded = !ref.includes('/') && /%2f/i.test(ref) ? safeDecode(ref) : ref
  const segs = decoded.split('/').filter((s) => s !== '')
  return {uid: segs[0] ?? '', path: segs.slice(1)}
}

export function refOf(uid: string, path: string[]): string {
  return [uid, ...path.filter((p) => p !== '')].join('/')
}

export function hmUrl(ref: string): string {
  const {uid, path} = parseRef(ref)
  return `hm://${[uid, ...path].map(encodeURIComponent).join('/')}`
}

/** The in-app location of a document (the `doc` route). */
export function docHref(ref: string): string {
  return `/d/${encodeURIComponent(ref)}`
}
export function authorHref(uid: string): string {
  return `/a/${encodeURIComponent(uid)}`
}
export function directoryHref(uid: string): string {
  return `/dir/${encodeURIComponent(uid)}`
}

/**
 * Document links enter the selected trail: known Seed documents use the native `/d/` ingress;
 * other HTTP(S) addresses use the partitioned `/web/` ingress, never an external browser.
 * Keep the full web address opaque so query, fragment and escapes survive route decoding.
 */
export function linkTarget(url: string, server = ''): string {
  const ref = refFromUrl(url)
  if (ref) return docHref(/^https?:\/\//i.test(url.trim()) ? url.trim() : ref)
  if (server && hostOf(url) === hostOf(server) && siteUrlParts(url)) return docHref(url.trim())
  if (/^https?:\/\//i.test(url)) return `/web/${encodeURIComponent(url)}`
  return /^(mailto:|tel:|\/[^/]|#)/i.test(url) ? url : ''
}

/** `z6Mkm3c7…aXq8`: secondary text only. */
export function shortId(uid: string): string {
  return uid.length > 12 ? `${uid.slice(0, 6)}…${uid.slice(-4)}` : uid
}

/** `ipfs://cid` → a server URL. `size` picks the image endpoint (S/M/L); "" serves the raw file. */
export function mediaUrl(server: string, url: string | undefined | null, size: 'S' | 'M' | 'L' | '' = ''): string {
  if (!url) return ''
  if (url.startsWith('ipfs://')) {
    const cid = url.slice('ipfs://'.length)
    return size ? `${server}/hm/api/image/${cid}?size=${size}` : `${server}/ipfs/${cid}`
  }
  if (/^https?:\/\//i.test(url)) return url
  return ''
}
