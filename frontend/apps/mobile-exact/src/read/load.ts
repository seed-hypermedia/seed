// pkg:read — loaders behind the Read tab's resources. Module-level caches (per server + ref) keep every doc on the
// stack answered instantly when the stack changes, so going Back never flashes. Failures are never cached.

import {
  canonicalBookmarkUrl,
  bookmarkRef,
  type Bookmark,
  type BookmarkCheck,
  type BookmarkSnapshot,
} from './bookmarks'
import {CID} from 'multiformats/cid'
import {parseSeedAddress, planSeedRead, type Fragment, type ReadPlan} from './address'
import {api, siteConfig} from './client'
import {
  addressRouteOfRef,
  authorHref,
  blockRefFromUrl,
  directoryHref,
  docHref,
  hmUrl,
  mediaUrl,
  parseRef,
  refFromUrl,
  refOf,
  shortId,
  siteUrlParts,
} from './ids'
import {
  blocksToRows,
  hasQueryTargetingSelf,
  mentionLinks,
  plainText,
  referencedRefs,
  type DocBlock,
  type DocItem,
  type HMBlock,
  type HMBlockNode,
  type Pending,
  type Person,
} from './markdown'

export type {Person} from './markdown'
export type DocPage = {
  ref: string
  server: string
  uid: string
  path: string
  title: string
  summary: string
  icon: string
  error: string
  authors: Person[]
  date: string
  /** The same instant in ms (0: unknown), so the view can say "2 days ago" against its own clock. */
  at: number
  blocks: DocBlock[]
  children: DocItem[]
  dirHref: string
  bookmarkUrl: string
  version: string
  shareUrl: string
  appPages: boolean
  unlistedPages: DocItem[]
  /** The site's name (its home document's name), for the thin site row above the page; "" when unknown. */
  siteName: string
}
export type DirItem = {bookmarkUrl: string; id: string; href: string; title: string; depth: number; path: string}
export type DirPage = {uid: string; server: string; title: string; error: string; items: DirItem[]}
export type AuthorPage = {
  uid: string
  server: string
  name: string
  avatar: string
  shortId: string
  summary: string
  homeHref: string
  error: string
  docs: DocItem[]
}

// ─── dates ─────────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `{seconds, nanos}` | ISO string | ms → "Nov 9, 2026" (UTC, so it reads the same everywhere). */
export function formatDate(t: unknown): string {
  const ms = dateMs(t)
  if (!ms) return ''
  const d = new Date(ms)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
}

/** `{seconds, nanos}` | ISO string | ms → epoch ms, 0 when unknown. */
export function dateMs(t: unknown): number {
  let ms: number | null = null
  if (typeof t === 'string') ms = Date.parse(t)
  else if (t instanceof Date) ms = t.getTime()
  else if (typeof t === 'number') ms = t
  else if (t && typeof t === 'object' && 'seconds' in (t as any)) ms = Number((t as any).seconds) * 1000
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 0
  return ms
}

// ─── bookmark change checks (independent of page/author caches) ────────────

function bookmarkSnapshot(ref: string, info: any): BookmarkSnapshot | null {
  const {uid, path} = parseRef(ref)
  const id = info?.id
  if (info?.type !== 'document' || info.redirectInfo || id?.uid !== uid || !Array.isArray(id.path)) return null
  if (path.length !== id.path.length || path.some((part, i) => part !== id.path[i])) return null
  const version = info.version
  const comments = info.activitySummary?.commentCount
  if (typeof version !== 'string' || !version.trim() || !Number.isSafeInteger(comments) || comments < 0) return null
  const t = info.activitySummary?.latestChangeTime
  // The API's proto Timestamp retains nanos, including across two edits in the same second.
  const nanos = t?.nanos ?? 0
  if (!Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return null
  const baseMs = dateMs(t)
  if (!baseMs) return null
  const changeTime = baseMs + Math.floor(nanos / 1e6)
  return Number.isSafeInteger(changeTime) && changeTime > 0 ? {version, comments, changeTime} : null
}

/** Check latest indexed metadata once per document, preserving every exact saved URL in order. */
export async function loadBookmarkChanges(
  server: string,
  items: readonly Bookmark[],
  current: () => boolean = () => true,
): Promise<BookmarkCheck[]> {
  const rows: BookmarkCheck[] = []
  const groups = new Map<string, BookmarkCheck[]>()
  for (const item of items) {
    const ref = bookmarkRef(item)
    if (!ref) continue
    const row = {url: item.url, ok: false, version: '', comments: 0, changeTime: 0}
    rows.push(row)
    const group = groups.get(ref)
    if (group) group.push(row)
    else groups.set(ref, [row])
  }
  const jobs = groups.entries()
  async function worker() {
    while (current()) {
      const job = jobs.next()
      if (job.done) break
      const [ref, group] = job.value
      try {
        const info = await api(server, 'DocumentInfo', {id: hmUrl(ref)})
        const snapshot = bookmarkSnapshot(ref, info)
        if (current() && snapshot) for (const row of group) Object.assign(row, snapshot, {ok: true})
      } catch {
        // Only this document is unavailable. Never substitute an earlier successful check.
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(4, groups.size)}, worker))
  return current() ? rows : []
}

// ─── caches ────────────────────────────────────────────────────────────────

const docCache = new Map<string, DocPage>()
const inflight = new Map<string, Promise<DocPage>>()
const homeCache = new Map<string, string>()
const metaCache = new Map<string, {name: string; icon: string}>()
const generations = new Map<string, number>()
const generation = (server: string) => generations.get(server) ?? 0

/** Drop everything cached for a server (pull to refresh). */
export function forget(server: string) {
  generations.set(server, generation(server) + 1)
  for (const m of [docCache, metaCache, inflight] as Map<string, unknown>[])
    for (const k of [...m.keys()]) if (k.startsWith(server + '|')) m.delete(k)
  homeCache.delete(server)
}

export async function siteHomeUid(server: string): Promise<string> {
  const hit = homeCache.get(server)
  if (hit) return hit
  const started = generation(server)
  const cfg = await siteConfig(server)
  const uid = cfg?.registeredAccountUid
  if (!uid) throw new Error('This server has no registered site.')
  if (generation(server) === started) homeCache.set(server, uid)
  return uid
}

async function accountMeta(server: string, uid: string): Promise<{name: string; icon: string}> {
  const key = `${server}|acct:${uid}`
  const hit = metaCache.get(key)
  if (hit) return hit
  const started = generation(server)
  const a = await api(server, 'Account', {id: uid})
  const m = {name: String(a?.metadata?.name ?? ''), icon: mediaUrl(server, a?.metadata?.icon, 'S')}
  if (generation(server) === started) metaCache.set(key, m)
  return m
}

/** A site's name: its home document's name (an account's profile can be empty while its site has a name). */
async function siteName(server: string, uid: string): Promise<string> {
  const key = `${server}|site:${uid}`
  const hit = metaCache.get(key)
  if (hit) return hit.name
  const started = generation(server)
  const m = await api(server, 'ResourceMetadata', {id: hmUrl(uid)})
  const name = String(m?.metadata?.name ?? '').trim()
  if (generation(server) === started) metaCache.set(key, {name, icon: ''})
  return name
}

/** An account as a Person: its profile name (else short id) and avatar on `server`. */
export async function person(server: string, uid: string): Promise<Person> {
  const m = await accountMeta(server, uid).catch(() => ({name: '', icon: ''}))
  return {uid, name: m.name || shortId(uid), avatar: m.icon, href: authorHref(uid), shortId: shortId(uid)}
}

function titleOf(metadata: any, path: string[], uid: string): string {
  return String(metadata?.name || path[path.length - 1] || shortId(uid))
}

/** Names and icons by account uid, for a row's face pile. */
export type AccountNames = Record<string, {name: string; icon: string}>

/** An `HMDocumentInfo` (Query / QueryBlock result) → a row. `accounts` names its authors (QueryBlock's
 * `accountsMetadata`, or names already looked up); `comments` overrides the count (QueryBlock's
 * `interactionSummaries`), else the result's own `activitySummary.commentCount`. */
export function itemOf(server: string, info: any, accounts: AccountNames = {}, comments?: number): DocItem {
  const uid = String(info?.id?.uid ?? '')
  const path: string[] = Array.isArray(info?.path) ? info.path : info?.id?.path ?? []
  const ref = refOf(uid, path)
  const all = authorUids(info)
  return {
    id: ref,
    href: docHref(ref),
    title: titleOf(info?.metadata, path, uid),
    summary: String(info?.metadata?.summary ?? ''),
    date: formatDate(info?.updateTime),
    at: dateMs(info?.updateTime),
    image: mediaUrl(server, info?.metadata?.cover || info?.metadata?.icon || info?.firstImageInContent, 'M'),
    authors: all.slice(0, 3).map((a) => personOf(a, accounts[a])),
    moreAuthors: Math.max(0, all.length - 3),
    comments: Math.max(0, Number(comments ?? info?.activitySummary?.commentCount ?? 0) || 0),
  }
}

function authorUids(info: any): string[] {
  return Array.isArray(info?.authors) ? [...new Set<string>(info.authors.map(String))].filter(Boolean) : []
}

function personOf(uid: string, m?: {name: string; icon: string}): Person {
  return {uid, name: m?.name || shortId(uid), avatar: m?.icon ?? '', href: authorHref(uid), shortId: shortId(uid)}
}

/** QueryBlock's `accountsMetadata` → names/icons. */
function namesOf(server: string, meta: any): AccountNames {
  const out: AccountNames = {}
  for (const [uid, a] of Object.entries<any>(meta ?? {}))
    out[uid] = {name: String(a?.metadata?.name ?? ''), icon: mediaUrl(server, a?.metadata?.icon, 'S')}
  return out
}

/** The face-pile authors (first three) of these results, through the cached Account lookup: one request per distinct
 * author, never per row. */
async function lookupNames(server: string, infos: any[]): Promise<AccountNames> {
  const uids = [...new Set(infos.flatMap((i) => authorUids(i).slice(0, 3)))]
  const out: AccountNames = {}
  await Promise.all(
    uids.map(async (u) => {
      out[u] = await accountMeta(server, u).catch(() => ({name: '', icon: ''}))
    }),
  )
  return out
}

function isPublic(info: any): boolean {
  const v = info?.visibility
  return !(v === 2 || v === 'PRIVATE' || v === 'RESOURCE_VISIBILITY_PRIVATE')
}

// ─── documents ─────────────────────────────────────────────────────────────

// A daemon may reorder heads or serialize a base58btc CID in base32. Compare identities, not wire spellings.
function sameVersion(requested: string, returned: unknown): boolean {
  if (typeof returned !== 'string') return false
  if (requested === returned) return true // the address parser already validated the requested heads
  const canonical = (v: string) =>
    v
      .split('.')
      .map((h) => CID.parse(h).toString())
      .sort()
      .join('.')
  try {
    return canonical(requested) === canonical(returned)
  } catch {
    return false
  }
}

async function fetchDocument(
  server: string,
  ref: string,
  version?: string,
  visited = new Set<string>(),
  exact = false,
): Promise<{ref: string; doc: any}> {
  if (visited.has(ref) || visited.size >= 10)
    throw new Error('This document has a redirect loop or too many redirects.')
  visited.add(ref)
  const id = hmUrl(ref) + (version ? `?v=${encodeURIComponent(version)}` : '')
  const res = await api(server, 'Resource', {id})
  if (res?.type === 'redirect') {
    // A move is not proof that another document is the requested revision.
    const republish = res.republish === true
    if (exact && !republish) throw new Error('The saved address redirects to another document.')
    if (version && !republish) throw new Error('The pinned document was redirected.')
    const target = res.redirectTarget
    const url = typeof target === 'string' ? target : target?.id
    const next = typeof url === 'string' ? planSeedRead(parseSeedAddress(url)) : null
    if (
      next?.kind !== 'read' ||
      next.address.source.kind !== 'account' ||
      (next.address.target.kind !== 'publication' && next.address.target.kind !== 'resource') ||
      next.address.fragment ||
      next.address.rawQuery !== null ||
      target?.version ||
      target?.blockRef ||
      Object.keys(target?.pageParams ?? {}).length
    )
      throw new Error('This redirect target is not a plain document.')
    const resolved = await fetchDocument(server, refOf(next.uid, next.address.target.path), version, visited, exact)
    // Display a republished body at the mirror. The target identity and version were checked at its own hop.
    return republish ? {ref, doc: resolved.doc} : resolved
  }
  if (res?.type !== 'document') {
    const what =
      res?.type === 'not-found'
        ? "This document doesn't exist on this server."
        : `This document is unavailable (${res?.type ?? 'unknown'}).`
    throw new Error(what)
  }
  const {uid, path} = parseRef(ref)
  if (
    (res.document?.account !== undefined && res.document.account !== uid) ||
    (res.document?.path !== undefined && res.document.path !== (path.length ? `/${path.join('/')}` : ''))
  )
    throw new Error('The server returned a different document.')
  if (version && !sameVersion(version, res.document?.version))
    throw new Error('The server did not return the requested document version.')
  return {ref, doc: res.document}
}

type EmbedCard = {title: string; summary: string; image: string; authors: Person[]; moreAuthors: number}

async function embedCard(server: string, link: string): Promise<EmbedCard> {
  const ref = refFromUrl(link)
  if (!ref) return {title: link, summary: '', image: '', authors: [], moreAuthors: 0}
  const {doc} = await fetchDocument(server, ref)
  const {uid, path} = parseRef(ref)
  const blockId = blockRefFromUrl(link)
  let content: HMBlockNode[] = doc.content ?? []
  if (blockId) {
    const find = (ns: HMBlockNode[]): HMBlockNode | null => {
      for (const n of ns) {
        if (n.block.id === blockId) return n
        const f = find(n.children ?? [])
        if (f) return f
      }
      return null
    }
    const hit = find(content)
    if (hit) content = [hit]
  }
  const summary = blockId ? plainText(content) : String(doc.metadata?.summary || plainText(content))
  const all = authorUids(doc)
  const authors = await Promise.all(all.slice(0, 3).map((a) => person(server, a)))
  return {
    title: titleOf(doc.metadata, path, uid),
    summary,
    image: mediaUrl(server, doc.metadata?.cover, 'M'),
    authors,
    moreAuthors: Math.max(0, all.length - 3),
  }
}

async function queryItems(server: string, query: any): Promise<DocItem[]> {
  const res = await api(server, 'QueryBlock', {query})
  const results: any[] = (res?.results ?? []).filter(isPublic)
  const limit = typeof query?.limit === 'number' && query.limit > 0 ? query.limit : 50
  const names = namesOf(server, res?.accountsMetadata)
  const counts = res?.interactionSummaries ?? {}
  return results.slice(0, limit).map((r) => itemOf(server, r, names, counts[String(r?.id?.id ?? '')]?.comments))
}

async function childItems(server: string, uid: string, path: string[], content: HMBlockNode[]): Promise<DocItem[]> {
  if (hasQueryTargetingSelf(content, uid, path)) return []
  const res = await api(server, 'Query', {
    includes: [{space: uid, path: path.length ? `/${path.join('/')}` : '', mode: 'Children'}],
  })
  const refd = referencedRefs(content)
  const results: any[] = (res?.results ?? []).filter(isPublic)
  const names = await lookupNames(server, results)
  return results.map((r: any) => itemOf(server, r, names)).filter((i: DocItem) => !refd.has(i.id))
}

/** Only a positive registration for this exact origin can turn a site URL into a document. */
async function resolveAddress(link: string): Promise<ReadPlan> {
  const address = parseSeedAddress(link)
  const plan = planSeedRead(address)
  if (plan.kind === 'web' && !siteUrlParts(/^https?:\/\//i.test(link) ? link : `https://${link}`)) return plan
  if (plan.kind !== 'web' && plan.kind !== 'resolve-site') return plan
  const uid = await siteHomeUid(plan.origin)
  return planSeedRead(address, {origin: plan.origin, uid})
}

/** A passage is a focused text row, not a render of the original block's children or media. */
function rangeBlock(block: HMBlock, start: number, end: number): HMBlock {
  const text = Array.from(block.text ?? '')
  if (start >= end || end > text.length)
    throw new Error('This reader cannot find the requested text range in this document version.')
  const annotations = block.annotations?.flatMap((annotation) => {
    const starts: number[] = []
    const ends: number[] = []
    annotation.starts?.forEach((from, i) => {
      const to = annotation.ends?.[i]
      if (!Number.isInteger(from) || to === undefined || !Number.isInteger(to)) return
      if (annotation.type === 'Embed' && (from < start || to > end)) return
      const left = Math.max(start, from)
      const right = Math.min(end, to)
      if (left < right) {
        starts.push(left - start)
        ends.push(right - start)
      }
    })
    return starts.length ? [{...annotation, starts, ends}] : []
  })
  const type = block.type === 'Code' ? 'Code' : 'Paragraph'
  return {id: block.id, type, text: text.slice(start, end).join(''), annotations}
}

// Match the shared app Pages tab: top-level embeds list direct page children in order;
// remaining page children are shown separately. Do not execute hosted HTML or tools here.
async function loadAppPages(server: string, uid: string, path: string[], content: HMBlockNode[]) {
  const results = await api(server, 'Query', {
    includes: [{space: uid, path: path.length ? `/${path.join('/')}` : '', mode: 'Children'}],
  })
  const remaining = new Map<string, DocItem>()
  for (const r of results?.results ?? []) {
    const child = r?.id?.path
    if (r?.metadata?.type !== 'hm://hyper.media/page' || !isPublic(r) || r?.id?.uid !== uid ||
        !Array.isArray(child) || child.length !== path.length + 1 || path.some((part, i) => part !== child[i])) continue
    const item = itemOf(server, {...r, path: child})
    remaining.set(item.id, item)
  }
  const listed: DocItem[] = []
  for (const {block} of content) {
    if (block.type !== 'Embed' || !block.id || !block.link) continue
    const ref = refFromUrl(block.link)
    if (!ref) continue
    const item = remaining.get(ref)
    if (!item) continue
    listed.push(item)
    remaining.delete(ref)
  }
  return {listed, unlisted: [...remaining.values()]}
}

async function buildPage(server: string, requested: string, link: string | undefined): Promise<DocPage> {
  let requestedRef: string
  let version: string | undefined
  let focus: Fragment | null = null
  let appPages = false
  if (link !== undefined) {
    const plan = await resolveAddress(link)
    if (plan.kind !== 'read') {
      if (plan.kind === 'unsupported') throw new Error(`This reader cannot open the requested ${plan.reason}.`)
      throw new Error('This link is not a Hypermedia document.')
    }
    const {target, fragment} = plan.address
    appPages = target.kind === 'view' && target.view.name === 'app' && target.view.args[0] === 'pages' &&
      target.version.kind === 'latest' && !fragment
    if (target.kind !== 'publication' && target.kind !== 'resource' && !appPages)
      throw new Error(`This reader cannot display the requested ${target.kind}.`)
    focus = fragment
    server = plan.origin ?? server
    requestedRef = refOf(plan.uid, target.path)
    version = target.version.kind === 'pinned' ? target.version.value : undefined
  } else {
    const {uid, path} = parseRef(requested)
    requestedRef = requested === '' ? await siteHomeUid(server) : refOf(uid, path)
    if (!requestedRef) throw new Error('This link is not a document.')
  }
  const {ref, doc} = await fetchDocument(server, requestedRef, version, new Set(), appPages || requested.startsWith('bookmark:'))
  const {uid, path} = parseRef(ref)
  const allContent: HMBlockNode[] = doc.content ?? []
  if (appPages) {
    if (doc.metadata?.type !== 'hm://hyper.media/app') throw new Error('This address does not point to an app.')
    const {listed, unlisted} = await loadAppPages(server, uid, path, allContent)
    const name = titleOf(doc.metadata, path, uid)
    return {
      ref: requested, server, uid, path: path.join('/'), title: `${name} · Pages`, summary: '',
      icon: mediaUrl(server, doc.metadata?.icon, 'S'), error: '', authors: [], date: '', at: dateMs(doc.updateTime),
      blocks: [], children: listed, dirHref: '', version: typeof doc.version === 'string' ? doc.version : '',
      bookmarkUrl: canonicalBookmarkUrl(link!, {origin: server, uid}) ?? '', shareUrl: link!,
      appPages: true, unlistedPages: unlisted, siteName: '',
    }
  }
  let content = allContent
  if (focus) {
    const pending = [...allContent].reverse()
    let match: HMBlockNode | undefined
    while (pending.length) {
      const node = pending.pop()!
      if (node.block.id === focus.block) { match = node; break }
      const children = node.children ?? []
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!)
    }
    if (!match) throw new Error('This reader cannot find the requested block in this document version.')
    const block = focus.kind === 'range' ? rangeBlock(match.block, focus.start, focus.end) : match.block
    content = focus.kind === 'subtree' ? [match] : [{block}]
  }

  const names: Record<string, string> = {}
  await Promise.all(
    mentionLinks(content).map(async (link) => {
      const r = refFromUrl(link)
      if (!r) return
      const p = parseRef(r)
      if (p.path.length === 0) {
        names[link] = (await accountMeta(server, p.uid).catch(() => ({name: ''}))).name
      } else {
        const m = await api(server, 'ResourceMetadata', {id: hmUrl(r)}).catch(() => null)
        names[link] = String(m?.metadata?.name ?? '')
      }
    }),
  )

  const pending: Pending = {embeds: new Map(), queries: new Map()}
  const blocks = blocksToRows(content, {server, names}, pending)
  const byId = new Map(blocks.map((b) => [b.id, b]))
  const work: Promise<unknown>[] = []
  for (const [id, link] of pending.embeds) {
    work.push(
      embedCard(server, link).then(
        (c) =>
          Object.assign(byId.get(id)!, {
            title: c.title,
            summary: c.summary,
            src: c.image,
            authors: c.authors,
            moreAuthors: c.moreAuthors,
          }),
        () => Object.assign(byId.get(id)!, {summary: 'This document is not available.', symbol: 'symbol:alert'}),
      ),
    )
  }
  for (const [id, query] of pending.queries) {
    work.push(
      queryItems(server, query).then(
        (items) => Object.assign(byId.get(id)!, {items}),
        () => Object.assign(byId.get(id)!, {summary: "Couldn't load this list."}),
      ),
    )
  }
  // Reading polish: a small count on each block other documents cite. A failed summary shows no counts, never a guess.
  // A saved block or range is a single quoted block, read without the page's interactions.
  if (!focus)
    work.push(
      blockCitations(server, uid, path).then(
        (cites) => {
          for (const b of blocks) b.cites = cites.get(b.id) ?? 0
        },
        () => undefined,
      ),
    )
  const authorUids: string[] = Array.isArray(doc.authors) ? [...new Set<string>(doc.authors)] : []
  const [children, authors, site] = await Promise.all([
    focus ? Promise.resolve([]) : childItems(server, uid, path, content),
    Promise.all(authorUids.slice(0, 5).map((a) => person(server, a))),
    focus ? Promise.resolve('') : siteName(server, uid).catch(() => ''),
    Promise.all(work),
  ])
  // Only offer a star for an address this page actually represents. Keep a redirect,
  // escaped segment or selector from silently becoming the destination/latest page.
  const address = link
    ? canonicalBookmarkUrl(link, {origin: server, uid: parseRef(requestedRef).uid})
    : canonicalBookmarkUrl(hmUrl(requestedRef))
  return {
    ref: requested,
    server,
    uid,
    path: path.join('/'),
    title: titleOf(doc.metadata, path, uid),
    summary: String(doc.metadata?.summary ?? ''),
    icon: mediaUrl(server, doc.metadata?.icon, 'S'),
    error: '',
    authors,
    date: formatDate(doc.updateTime),
    at: dateMs(doc.updateTime),
    blocks,
    children,
    dirHref: directoryHref(uid),
    bookmarkUrl: ref === requestedRef ? address ?? '' : '',
    version: typeof doc.version === 'string' ? doc.version : '',
    appPages: false,
    unlistedPages: [],
    siteName: site,
    shareUrl: link || `${server}/hm/${hmUrl(ref).slice(5)}`,
  }
}

/** Per-block citation counts of the latest version of `uid/path`, from the server's InteractionSummary. */
export async function blockCitations(server: string, uid: string, path: string[]): Promise<Map<string, number>> {
  const id = hmUrl(refOf(uid, path))
  const summary = await api(server, 'InteractionSummary', {
    id: {id, uid, path, version: null, blockRef: null, blockRange: null, hostname: null, scheme: null, latest: true},
  })
  return citationCounts(summary?.blocks)
}

/** Keeps the positive whole-number citation counts of an InteractionSummary `blocks` record. */
export function citationCounts(blocks: unknown): Map<string, number> {
  const out = new Map<string, number>()
  if (!blocks || typeof blocks !== 'object') return out
  for (const [id, v] of Object.entries(blocks as Record<string, {citations?: unknown}>)) {
    const n = v?.citations
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) out.set(id, n)
  }
  return out
}

function failedPage(server: string, ref: string, link: string | undefined, e: unknown): DocPage {
  const address = link === undefined ? null : parseSeedAddress(link)
  if (address && address.kind !== 'invalid') {
    const origin = address.kind === 'seed' ? address.source.origin : address.origin
    server = origin ?? server
  }
  const {uid, path} = link === undefined ? parseRef(ref) : {uid: '', path: [] as string[]}
  return {
    ref,
    server,
    uid,
    path: path.join('/'),
    title: '',
    summary: '',
    icon: '',
    error: e instanceof Error && e.message ? e.message : "Couldn't load this document.",
    authors: [],
    date: '',
    at: 0,
    blocks: [],
    children: [],
    dirHref: uid ? directoryHref(uid) : '',
    bookmarkUrl: '',
    version: '',
    appPages: false,
    unlistedPages: [],
    siteName: '',
    shareUrl: address && address.kind !== 'invalid' ? link ?? '' : '',
  }
}

export async function loadDoc(server: string, ref: string): Promise<DocPage> {
  const key = `${server}|${ref}`
  const hit = docCache.get(key)
  if (hit) return hit
  let p = inflight.get(key)
  if (!p) {
    const started = generation(server)
    // Keep the full scoped ref in the cache key, but use the original link for parsing and Share.
    const route = ref.startsWith('bookmark:') ? {link: ref.slice(9), contextOrigin: null} : addressRouteOfRef(ref)
    const readServer = route?.contextOrigin ?? server
    p = buildPage(readServer, ref, route?.link).then(
      (page) => {
        if (generation(server) === started) docCache.set(key, page)
        return page
      },
      (e) => failedPage(readServer, ref, route?.link, e),
    )
    const request = p
    p.finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })
    inflight.set(key, p)
  }
  return p
}

/** Every doc on the Read stack (deduped, in order). A failed one comes back with `error` set, uncached. */
export async function loadDocs(server: string, refs: string[]): Promise<DocPage[]> {
  return Promise.all([...new Set(refs)].map((r) => loadDoc(server, r)))
}

// ─── directory ─────────────────────────────────────────────────────────────

/** The space's documents as a tree in reading order: siblings by title, children under their parent. */
export function treeOrder(server: string, uid: string, results: any[]): DirItem[] {
  type Node = {item: DirItem; kids: Node[]}
  const nodes = new Map<string, Node>()
  for (const r of results.filter(isPublic)) {
    const path: string[] = r?.path ?? r?.id?.path ?? []
    if (!path.length) continue
    const ref = refOf(uid, path)
    const title = titleOf(r?.metadata, path, uid)
    nodes.set(path.join('/'), {
      item: {
        bookmarkUrl: `hm://${[uid, ...path].map(encodeURIComponent).join('/')}`,
        id: ref,
        href: docHref(ref),
        title,
        depth: path.length - 1,
        path: path.join('/'),
      },
      kids: [],
    })
  }
  const roots: Node[] = []
  for (const [key, node] of nodes) {
    const parent = nodes.get(key.split('/').slice(0, -1).join('/'))
    if (parent && key.includes('/')) parent.kids.push(node)
    else roots.push(node)
  }
  const out: DirItem[] = []
  const walk = (ns: Node[], depth: number) => {
    ns.sort((a, b) => a.item.title.localeCompare(b.item.title))
    for (const n of ns) {
      out.push({...n.item, depth})
      walk(n.kids, depth + 1)
    }
  }
  walk(roots, 0)
  return out
}

const dirCache = new Map<string, DirPage>()

export async function loadDirectory(server: string, uid: string): Promise<DirPage> {
  if (!uid) return {uid: '', server, title: '', error: '', items: []}
  const key = `${server}|${uid}`
  const hit = dirCache.get(key)
  if (hit) return hit
  const started = generation(server)
  try {
    const [res, meta] = await Promise.all([
      api(server, 'Query', {includes: [{space: uid, path: '', mode: 'AllDescendants'}]}),
      accountMeta(server, uid).catch(() => ({name: '', icon: ''})),
    ])
    const home: DirItem = {
      bookmarkUrl: hmUrl(uid),
      id: uid,
      href: docHref(uid),
      title: meta.name || 'Home',
      depth: 0,
      path: '',
    }
    const page: DirPage = {
      uid,
      server,
      title: meta.name || shortId(uid),
      error: '',
      items: [home, ...treeOrder(server, uid, res?.results ?? []).map((i) => ({...i, depth: i.depth + 1}))],
    }
    if (generation(server) === started) dirCache.set(key, page)
    return page
  } catch (e) {
    return {uid, server, title: '', error: e instanceof Error ? e.message : "Couldn't load the directory.", items: []}
  }
}

// ─── authors ───────────────────────────────────────────────────────────────

const authorCache = new Map<string, AuthorPage>()

export async function loadAuthor(server: string, uid: string): Promise<AuthorPage> {
  const key = `${server}|${uid}`
  const hit = authorCache.get(key)
  if (hit) return hit
  const started = generation(server)
  const base: AuthorPage = {
    uid,
    server,
    name: shortId(uid),
    avatar: '',
    shortId: shortId(uid),
    summary: '',
    homeHref: docHref(uid),
    error: '',
    docs: [],
  }
  try {
    const a = await api(server, 'Account', {id: uid})
    if (a?.type === 'account-not-found') throw new Error("This account isn't known to this server.")
    const res = await api(server, 'Query', {includes: [{space: uid, path: '', mode: 'Children'}]})
    const results: any[] = (res?.results ?? []).filter(isPublic)
    const names = await lookupNames(server, results)
    const page: AuthorPage = {
      ...base,
      name: String(a?.metadata?.name || shortId(uid)),
      avatar: mediaUrl(server, a?.metadata?.icon, 'S'),
      summary: String(a?.metadata?.summary ?? ''),
      docs: results.map((r: any) => itemOf(server, r, names)),
    }
    if (generation(server) === started) authorCache.set(key, page)
    return page
  } catch (e) {
    return {...base, error: e instanceof Error ? e.message : "Couldn't load this profile."}
  }
}

export async function loadAuthors(server: string, uids: string[]): Promise<AuthorPage[]> {
  return Promise.all([...new Set(uids)].filter((u) => u).map((u) => loadAuthor(server, u)))
}

export function forgetAll(server: string) {
  forget(server)
  for (const m of [dirCache, authorCache] as Map<string, unknown>[])
    for (const k of [...m.keys()]) if (k.startsWith(server + '|')) m.delete(k)
}
