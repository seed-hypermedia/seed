import {hmUrl, refFromUrl, siteUrlParts} from './ids'
import {openSite} from './open-site'

/** Desktop Bookmarks-v001 shape; mobile also accepts committed HTTPS pages. */
export type Bookmark = {url: string; title?: string; commentId?: string; targetUrl?: string; authorAccountId?: string}

/** Row/filter kind is derived, never persisted. */
export type BookmarkKind = 'Doc' | 'Person' | 'Comment' | 'Agent' | 'Web'

/** Optional origin-to-account binding already resolved by the reader (never inferred from the host). */
export type BookmarkSite = {origin: string; uid: string}

/** Examples are presented separately from the owner's ordered list. */
export const bookmarkExamples: readonly Bookmark[] = [
  {url: 'hm://z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB', title: 'Seed documentation'},
  {url: 'hm://z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB/agent/guide', title: 'Agent guide'},
]

/** Normalize at the save boundary. Keep the escaped path, query and fragment, not just the lookup ref. */
export function canonicalBookmarkUrl(input: string, site?: BookmarkSite): string | null {
  return bookmarkAddress(input, site, true)
}

function bookmarkAddress(input: string, site: BookmarkSite | undefined, resolveSeedLinks: boolean): string | null {
  const value = input.trim()
  const authority = /^(?:hm|https):\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@') || /[\s\\\x00-\x1f\x7f]/.test(value)) return null
  try {
    const url = new URL(value)
    if (url.username || url.password) return null
    let address: string
    if (url.protocol === 'hm:') address = url.href
    else if (!resolveSeedLinks) return url.href
    else if (url.pathname.startsWith('/hm/') && refFromUrl(url.href)) {
      address = `hm://${url.href.slice(url.origin.length + 4)}`
    } else if (site?.origin === url.origin && siteUrlParts(url.href)) {
      address = `hm://${site.uid}${url.href.slice(url.origin.length)}`
    } else return url.href

    // openSite rejects view paths on main; validate the account with it and keep the selectors untouched.
    const seed = new URL(address)
    if (address.slice(5).split(/[/?#]/, 1)[0]!.includes('@') || !seed.host || openSite(`hm://${seed.host}`).error)
      return null
    decodeURIComponent(seed.pathname)
    return seed.pathname === '/' ? address.replace(/\/(?=[?#]|$)/, '') : address
  } catch {
    return null
  }
}

/** Construct a storage record, picking only desktop fields. Incomplete comment snapshots cannot be saved. */
export function bookmarkRecord(input: Bookmark): Bookmark | null {
  // The reader has already chosen Seed or ordinary web. A web path cannot change that choice.
  const url = bookmarkAddress(input.url, undefined, false)
  if (!url) return null
  const record: Bookmark = {url}
  if (input.title !== undefined) record.title = input.title.slice(0, 50).replace(/[\uD800-\uDBFF]$/, '')
  if (input.commentId !== undefined || input.targetUrl !== undefined || input.authorAccountId !== undefined) {
    const targetUrl = input.targetUrl && canonicalBookmarkUrl(input.targetUrl)
    if (
      !record.title ||
      !input.commentId ||
      !input.authorAccountId ||
      !targetUrl?.startsWith('hm://') ||
      !url.startsWith('hm://')
    )
      return null
    Object.assign(record, {commentId: input.commentId, targetUrl, authorAccountId: input.authorAccountId})
  }
  return record
}

function viewPath(url: string): string {
  return new URL(url).pathname.match(/\/(:[^/]+(?:\/.*)?)$/)?.[1] ?? ''
}

/** Classify a canonical record without lookup. Bare agent homes are documents. */
export function bookmarkKind(item: Bookmark): BookmarkKind {
  if (item.commentId) return 'Comment'
  if (item.url.startsWith('https:')) return 'Web'
  const view = viewPath(item.url)
  if (/^:(profile|membership|followers|following)(\/|$)/.test(view)) return 'Person'
  if (/^:comments?\/.+/.test(view)) return 'Comment'
  if (
    /^:(sessions|tools|memory|prompt|access|triggers)$/.test(view) ||
    /^:(session|run|triggers)\/.+/.test(view) ||
    /^:settings\/(prompt|permissions|identities|mcp)$/.test(view)
  )
    return 'Agent'
  return 'Doc'
}

/** Latest-document lookup key, not an open target. Pair it with item.url in batch requests. */
export function bookmarkRef(item: Bookmark): string | null {
  if (bookmarkKind(item) !== 'Doc') return null
  const base = item.url.split(/[?#]/, 1)[0]!.split('/:')[0]!
  // Main's flat refs cannot represent a literal slash inside a path segment.
  return /%2f/i.test(base) ? null : refFromUrl(base)
}

/** Change baseline body (the caller scopes it by owner and exact URL); changeTime is epoch milliseconds. */
export type BookmarkSnapshot = {version: string; comments: number; changeTime: number}

/** One latest-summary response. Failed responses never affect counts or baselines. */
export type BookmarkCheck = BookmarkSnapshot & {url: string; ok: boolean}

/** Null means unavailable/ineligible; zero is a successful check with nothing new. */
export function bookmarkCount(
  item: Bookmark,
  seen?: BookmarkSnapshot | null,
  check?: BookmarkCheck | null,
): number | null {
  if (!seen || !check?.ok || check.url !== item.url || !bookmarkRef(item)) return null
  return (
    Math.max(0, check.comments - seen.comments) +
    Number(check.version !== seen.version && check.changeTime > seen.changeTime)
  )
}

/** Baseline to write after a successful open, or null to leave it alone. Never acknowledge a pinned historical version. */
export function bookmarkAcknowledgement(
  item: Bookmark,
  loaded: BookmarkSnapshot | null,
  latest?: BookmarkCheck | null,
): BookmarkSnapshot | null {
  if (!loaded || !bookmarkRef(item)) return null
  const query = new URL(item.url).searchParams
  if (!query.get('v') || query.has('l')) return loaded
  if (!latest?.ok || latest.url !== item.url) return null
  const {version, comments, changeTime} = latest
  return {version, comments, changeTime}
}

// Main's reader has only flat, latest document refs. This is a capability check, not a
// second address parser: never turn a fragment, view, fixed version or web URL into a doc ref.
export function exactDocumentRef(url: string): string | null {
  const ref = refFromUrl(url)
  return ref && !ref.split('/').some((s) => s.startsWith(':')) && hmUrl(ref) === url && bookmarkRecord({url})
    ? ref
    : null
}
