// pkg:read — Hypermedia ids ↔ in-app refs and routes. Pure; no clock, no randomness.
// Lookup refs are `uid/path`; address routes carry the original link and, for content taps, optional reader context.
import {parseSeedAddress, type SeedAddress} from './address'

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

const CONTENT_REF = '@read:'

type AddressRoute = {link: string; contextOrigin: string | null}

/**
 * `/d/:ref` accepts a whole URL from the OS, `@site:` for bare-host form submissions,
 * and `@read:<origin>|<original link>` for in-document account links. The context origin
 * never becomes part of the requested link. Unwrap the route (at most once) without
 * decoding or normalizing the requested link itself.
 */
export function addressRouteOfRef(ref: string): AddressRoute | null {
  const r = /^(?:[a-z][a-z0-9+.-]*%3A|%40(?:site|read)%3A)/i.test(ref) ? safeDecode(ref) : ref
  if (r.startsWith(CONTENT_REF)) {
    const split = r.indexOf('|', CONTENT_REF.length)
    const origin = r.slice(CONTENT_REF.length, split)
    const link = r.slice(split + 1)
    if (split > CONTENT_REF.length && parseWebOrigin(origin) === origin && /^hm:\/\//i.test(link))
      return {link, contextOrigin: origin}
    // A malformed address route is not an ordinary account/path lookup ref.
    return {link: '', contextOrigin: null}
  }
  if (r.startsWith('@site:')) return {link: r.slice('@site:'.length), contextOrigin: null}
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(r) ? {link: r, contextOrigin: null} : null
}

/** Original requested URL, or "" for an ordinary ref. */
export function linkOfRef(ref: string): string {
  return addressRouteOfRef(ref)?.link ?? ''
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

/** Use a native destination only when it can represent every selector at the current origin. */
export function nativeViewHref(url: string): string | null {
  const parsed = parseSeedAddress(url)
  if (parsed.kind !== 'seed' || parsed.source.kind !== 'account' || parsed.rawQuery !== null || parsed.fragment)
    return null
  const {target, source} = parsed
  if (target.kind !== 'view' || target.view.args.length || target.version.kind !== 'latest') return null
  let route: string
  if (target.view.name === 'profile' && !target.path.length) route = authorHref(source.uid)
  else if (target.view.name === 'directory' && !target.path.length) route = directoryHref(source.uid)
  else if (target.view.name === 'comments') route = `/comments/${encodeURIComponent(refOf(source.uid, target.path))}`
  else return null
  return `${route}?bookmark=${encodeURIComponent(url)}`
}

/** Valid Seed qualifiers we can identify, but cannot display. Do not promote arbitrary service URLs. */
export function isUnsupportedQualifier(address: SeedAddress) {
  return address.kind === 'unsupported' && ['view', 'panel'].includes(address.reason)
}

/**
 * Where a link in a document goes: an hm link stays in the app, and so does a page of the current server's site
 * (`server`, when given); anything else is left as is.
 */
export function linkTarget(url: string, server = ''): string {
  const native = nativeViewHref(url)
  if (native) return native
  const address = parseSeedAddress(url)
  // An address is not a lookup ref: retain origin, version, view, query spelling and fragment.
  if (
    ((address.kind === 'seed' || isUnsupportedQualifier(address)) && /^(hm|https?):\/\//i.test(url)) ||
    (address.kind === 'unsupported' && /^hm:\/\//i.test(url))
  ) {
    const originless =
      (address.kind === 'seed' && address.source.kind === 'account') ||
      (address.kind === 'unsupported' && address.origin === null && isUnsupportedQualifier(address))
    const contextOrigin = originless ? parseWebOrigin(server) : ''
    return docHref(contextOrigin ? `${CONTENT_REF}${contextOrigin}|${url}` : url)
  }
  if (
    address.kind === 'web' &&
    /^https?:\/\//i.test(url) &&
    server &&
    address.origin === parseWebOrigin(server) &&
    siteUrlParts(url)
  )
    return docHref(url)
  return /^(https?:\/\/|mailto:|tel:|\/[^/]|#)/i.test(url) ? url : ''
}

function parseWebOrigin(server: string): string {
  const address = parseSeedAddress(server)
  return address.kind === 'web' ? address.origin : ''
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
