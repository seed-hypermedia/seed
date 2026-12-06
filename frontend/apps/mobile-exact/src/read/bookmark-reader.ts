import {
  bookmarkRef,
  bookmarkAcknowledgement,
  bookmarkCount,
  bookmarkExamples,
  bookmarkKind,
  bookmarkRecord,
  type Bookmark,
  type BookmarkSnapshot,
} from './bookmarks'
import type {Sources, Storage, Result} from '../../app.contract.d.ts'
import {nativeViewHref} from './ids'
import {threadHref} from '../discuss/logic'
import {loadBookmarkChanges} from './load'
import {readBookmarkChanges} from './sources'

export function bookmarkShelf(owner: string, saved: Bookmark[], hidden: string[]) {
  const hiddenUrls = new Set(hidden)
  const savedUrls = new Set(saved.map((item) => item.url))
  const items = [...saved, ...bookmarkExamples.filter((item) => !savedUrls.has(item.url) && !hiddenUrls.has(item.url))]
  return {
    owner,
    items: items.flatMap((input) => {
      const item = bookmarkRecord(input)
      if (!item || item.url !== input.url) return []
      return [
        {
          url: item.url,
          title: item.title ?? '',
          kind: bookmarkKind(item),
          origin: new URL(item.url).host,
          example: !savedUrls.has(item.url),
          count: 0,
          countLabel: '',
        },
      ]
    }),
  }
}

async function bookmarkCounts(
  server: string,
  owner: string,
  items: Bookmark[],
  seen: (BookmarkSnapshot & {url: string})[],
  epoch: number,
  rows: Result<'readBookmarkShelf'>['items'],
) {
  const results = await readBookmarkChanges([server, items, epoch])
  const baseline = new Map(seen.map((s) => [s.url, s]))
  const checks = new Map(results.map((r) => [r.url, r]))
  return {
    server,
    owner,
    epoch,
    items: rows.map((item) => {
      const s = baseline.get(item.url),
        r = checks.get(item.url)
      const count = bookmarkCount(item, s, r)
      if (!count || !s || !r) return item
      const comments = Math.max(0, r.comments - s.comments)
      const label = [
        comments && `${comments} new comment${comments === 1 ? '' : 's'}`,
        count > comments && 'new version',
      ]
        .filter(Boolean)
        .join(', ')
      return {...item, count, countLabel: label}
    }),
  }
}

// These are existing native screens, not conversions of other view terms to a nearby screen.
function existingDetail(item: Bookmark): string | null {
  if (item.commentId && item.url === `hm://${item.commentId}` && /^[^/]+\/[A-Za-z0-9]+$/.test(item.commentId))
    return `${threadHref(item.commentId)}?bookmark=${encodeURIComponent(item.url)}`
  return nativeViewHref(item.url)
}

type Seen = BookmarkSnapshot & {url: string}
type Context = {url: string; server: string}
type Bucket = {owner: string; items: Bookmark[]; seen: Seen[]; hidden: string[]; contexts?: Context[]}

function lookupOrigin(server: unknown): server is string {
  if (typeof server !== 'string') return false
  try {
    const url = new URL(server)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === server
  } catch {
    return false
  }
}
const FILE = 'app:/data/bookmarks-v1.json'
async function load(storage: Storage): Promise<Bucket[]> {
  let bytes
  try {
    bytes = await storage.fs.readFile(FILE)
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return []
    throw e
  }
  const buckets = JSON.parse(new TextDecoder().decode(bytes))
  if (!Array.isArray(buckets)) throw new Error('Invalid bookmarks file')
  return buckets
}
const emptyBucket = (owner: string): Bucket => ({owner, items: [], seen: [], hidden: []})

export const bookmarkSources: Partial<Sources> = {
  readBookmarkShelf: async ([owner], _store, storage) => {
    const bucket = (await load(storage)).find((b) => b.owner === owner) ?? emptyBucket(owner)
    const visible = bookmarkShelf(owner, bucket.items, bucket.hidden)
    return {
      ...visible,
      contexts: (bucket.contexts ?? []).filter((c) => lookupOrigin(c.server)),
      details: bucket.items.flatMap((item) => {
        const href = existingDetail(item)
        return href ? [{url: item.url, href}] : []
      }),
      // Only reader opens acknowledge a count; a native discussion or directory screen never would.
      eligible: bucket.items
        .filter((b) => bookmarkRef(b) && !existingDetail(b))
        .map((b) => ({url: b.url, title: b.title ?? ''})),
      seen: bucket.seen,
      saved: bucket.items.map((b) => b.url),
    }
  },
  readBookmarkCounts: ([server, owner, items, seen, epoch, rows]) =>
    bookmarkCounts(server, owner, items, seen, epoch, rows),
  // One queued mutation serializes read/modify/write across owners, including deletion of an identity.
  readBookmarkWrite: async (
    [server, owner, op, url, title, version, comments, changeTime, commentId, targetUrl, authorAccountId],
    _store,
    storage,
  ) => {
    const buckets = await load(storage)
    const bucket = buckets.find((b) => b.owner === owner) ?? emptyBucket(owner)
    const rest = buckets.filter((b) => b.owner !== owner)
    if (op !== 'forget-owner') {
      const item = bookmarkRecord(commentId ? {url, title, commentId, targetUrl, authorAccountId} : {url, title})
      if (!item || item.url !== url) throw new Error('Invalid bookmark address')
      const existed = bucket.items.some((b) => b.url === url)
      if (op === 'remove' || (op === 'toggle' && existed)) {
        bucket.items = bucket.items.filter((b) => b.url !== url)
        bucket.seen = bucket.seen.filter((b) => b.url !== url)
        bucket.contexts = (bucket.contexts ?? []).filter((c) => c.url !== url)
        if (bookmarkExamples.some((b) => b.url === url) && !bucket.hidden.includes(url)) bucket.hidden.push(url)
      } else if (op === 'toggle' || (op === 'ack' && existed)) {
        if (op === 'toggle') {
          bucket.items.unshift(item)
          if (url.startsWith('hm://') && lookupOrigin(server)) {
            bucket.contexts = (bucket.contexts ?? []).filter((c) => c.url !== url).concat({url, server})
          }
        }
        // A directory row has no loaded discussion. Take a single metadata baseline on add;
        // never fabricate zero comments, and never delay removal on a network request.
        const query = new URL(url).searchParams
        const fixed = query.has('v') && !query.has('l')
        if (!fixed && op === 'toggle' && bookmarkRef(item) && (!version || comments < 0 || !changeTime)) {
          const [r] = await loadBookmarkChanges(server, [item])
          if (r?.ok) {
            version = r.version
            comments = r.comments
            changeTime = r.changeTime
          }
        }
        if (bookmarkRef(item)) {
          const loaded = version && comments >= 0 && changeTime > 0 ? {version, comments, changeTime} : null
          // A reopened page may have a cached discussion list while the shelf has
          // already seen fresher metadata. Acknowledge against the same endpoint
          // as the badge, only after the exact saved page rendered successfully.
          const [latest] = fixed || op === 'ack' ? await loadBookmarkChanges(server, [item]) : []
          const checked = latest?.ok && latest.url === url
            ? {version: latest.version, comments: latest.comments, changeTime: latest.changeTime}
            : null
          const baseline = bookmarkAcknowledgement(
            item,
            fixed ? {version, comments, changeTime} : op === 'ack' ? (loaded && checked) : loaded,
            latest,
          )
          if (baseline) bucket.seen = bucket.seen.filter((b) => b.url !== url).concat({url, ...baseline})
        }
      }
      rest.push(bucket)
    }
    await storage.fs.atomicWriteFile(FILE, new TextEncoder().encode(JSON.stringify(rest)))
    return {ok: true}
  },
}
