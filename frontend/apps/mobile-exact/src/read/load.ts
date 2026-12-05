// pkg:read — loaders behind the Read tab's resources. Module-level caches (per server + ref) keep every doc on the
// stack answered instantly when the stack changes, so going Back never flashes. Failures are never cached.

import {CID} from 'multiformats/cid'
import {parseSeedAddress, planSeedRead, type ReadPlan} from './address'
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
  readOrigin,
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
  shareUrl: string
  shareAsUrl: boolean
}
export type DirItem = {id: string; href: string; title: string; depth: number; path: string}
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

// ─── caches ────────────────────────────────────────────────────────────────

const docCache = new Map<string, DocPage>()
// Presentation only: a new visit may show its last error while its own request is pending.
// Never use an error as a loadDoc cache hit (Retry must still go to the server).
const lastErrors = new Map<string, DocPage>()
// A refresh invalidates network caches, not the picture underneath a gesture. Hold one last
// settled value per mounted lookup, never use it to satisfy a request, and release it on pop.
class MountedPages<T> {
  private pages = new Map<string, T | undefined>()

  settle(key: string, page: T) {
    if (this.pages.has(key)) this.pages.set(key, page)
  }

  project(keys: Set<string>, cached: (key: string) => T | undefined): T[] {
    const next = new Map<string, T | undefined>()
    for (const key of keys) next.set(key, cached(key) ?? this.pages.get(key))
    this.pages = next
    return [...next.values()].filter((page): page is T => page !== undefined)
  }
}
const mountedDocs = new MountedPages<DocPage>()
const mountedDirectories = new MountedPages<DirPage>()
const mountedAuthors = new MountedPages<AuthorPage>()
const inflight = new Map<string, Promise<DocPage>>()
const homeCache = new Map<string, string>()
const metaCache = new Map<string, {name: string; icon: string}>()
const generations = new Map<string, number>()
const generation = (server: string) => generations.get(server) ?? 0

/** Drop everything cached for a server (pull to refresh). */
export function forget(server: string) {
  generations.set(server, generation(server) + 1)
  for (const m of [docCache, lastErrors, metaCache, inflight] as Map<string, unknown>[])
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

async function person(server: string, uid: string): Promise<Person> {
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
): Promise<{ref: string; doc: any}> {
  if (visited.has(ref) || visited.size >= 10)
    throw new Error('This document has a redirect loop or too many redirects.')
  visited.add(ref)
  const id = hmUrl(ref) + (version ? `?v=${encodeURIComponent(version)}` : '')
  const res = await api(server, 'Resource', {id})
  if (res?.type === 'redirect') {
    // A move is not proof that another document is the requested revision.
    const republish = res.republish === true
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
    const resolved = await fetchDocument(server, refOf(next.uid, next.address.target.path), version, visited)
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

async function buildPage(server: string, requested: string, link: string | undefined): Promise<DocPage> {
  let requestedRef: string
  let version: string | undefined
  if (link !== undefined) {
    const plan = await resolveAddress(link)
    if (plan.kind !== 'read') {
      if (plan.kind === 'unsupported') throw new Error(`This reader cannot open the requested ${plan.reason}.`)
      throw new Error('This link is not a Hypermedia document.')
    }
    const {target, fragment} = plan.address
    if ((target.kind !== 'publication' && target.kind !== 'resource') || fragment)
      throw new Error(`This reader cannot display the requested ${fragment ? fragment.kind + ' focus' : target.kind}.`)
    requestedRef = refOf(plan.uid, target.path)
    version = target.version.kind === 'pinned' ? target.version.value : undefined
  } else {
    const {uid, path} = parseRef(requested)
    requestedRef = requested === '' ? await siteHomeUid(server) : refOf(uid, path)
    if (!requestedRef) throw new Error('This link is not a document.')
  }
  const {ref, doc} = await fetchDocument(server, requestedRef, version)
  const {uid, path} = parseRef(ref)
  const content: HMBlockNode[] = doc.content ?? []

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
  const authorUids: string[] = Array.isArray(doc.authors) ? [...new Set<string>(doc.authors)] : []
  const [children, authors] = await Promise.all([
    childItems(server, uid, path, content),
    Promise.all(authorUids.slice(0, 5).map((a) => person(server, a))),
    Promise.all(work),
  ])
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
    ...shareFields(link || `${server}/hm/${hmUrl(ref).slice(5)}`),
  }
}

// The reader has already selected the address. Hand the sheet a URL only if its spelling is an
// encoded HTTP(S) URI: Foundation escapes IRI characters even when a WHATWG URL leaves them alone.
// RFC 3986: path = pchar or '/', query/fragment additionally allow '?'; brackets delimit an IPv6 host.
const pchar = "(?:[a-z0-9._~!$&'()*+,;=:@-]|%[a-f0-9]{2})"
const host = "(?:[a-z0-9._~!$&'()*+,;=-]+|\\[[a-f0-9:.]+\\])"
const queryOrFragment = `(?:${pchar}|[/?])*`
const encodedHttp = new RegExp(
  `^https?://${host}(?::[0-9]*)?(?:/(?:${pchar}|/)*)?(?:\\?${queryOrFragment})?(?:#${queryOrFragment})?$`,
  'i',
)

function shareFields(shareUrl: string) {
  return {shareUrl, shareAsUrl: encodedHttp.test(shareUrl)}
}

function failedPage(server: string, ref: string, link: string | undefined, e: unknown): DocPage {
  const address = link === undefined ? null : parseSeedAddress(link)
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
    ...shareFields(address && address.kind !== 'invalid' ? link ?? '' : ''),
  }
}

export async function loadDoc(server: string, ref: string): Promise<DocPage> {
  server = readOrigin(server, ref)
  const key = `${server}|${ref}`
  const hit = docCache.get(key)
  if (hit) return hit
  let p = inflight.get(key)
  if (!p) {
    const started = generation(server)
    // Keep the full scoped ref in the cache key, but use the original link for parsing and Share.
    const route = addressRouteOfRef(ref)
    p = buildPage(server, ref, route?.link).then(
      (page) => {
        if (generation(server) === started) {
          docCache.set(key, page)
          mountedDocs.settle(key, page)
          lastErrors.delete(key)
        }
        return page
      },
      (e) => {
        const page = failedPage(server, ref, route?.link, e)
        if (generation(server) === started) {
          lastErrors.delete(key)
          lastErrors.set(key, page)
          if (lastErrors.size > 32) lastErrors.delete(lastErrors.keys().next().value!)
          mountedDocs.settle(key, page)
        }
        return page
      },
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
      item: {id: ref, href: docHref(ref), title, depth: path.length - 1, path: path.join('/')},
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
    const home: DirItem = {id: uid, href: docHref(uid), title: meta.name || 'Home', depth: 0, path: ''}
    const page: DirPage = {
      uid,
      server,
      title: meta.name || shortId(uid),
      error: '',
      items: [home, ...treeOrder(server, uid, res?.results ?? []).map((i) => ({...i, depth: i.depth + 1}))],
    }
    if (generation(server) === started) {
      dirCache.set(key, page)
      mountedDirectories.settle(key, page)
    }
    return page
  } catch (e) {
    const page = {
      uid,
      server,
      title: '',
      error: e instanceof Error ? e.message : "Couldn't load the directory.",
      items: [],
    }
    if (generation(server) === started) mountedDirectories.settle(key, page)
    return page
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
    if (generation(server) === started) {
      authorCache.set(key, page)
      mountedAuthors.settle(key, page)
    }
    return page
  } catch (e) {
    const page = {...base, error: e instanceof Error ? e.message : "Couldn't load this profile."}
    if (generation(server) === started) mountedAuthors.settle(key, page)
    return page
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

/** Project only mounted reader state. Never load a page to populate history or discover its site. */
export function readHistory(
  configured: string,
  visits: {tab: string; id: string; name: string; ref: string; uid: string}[],
) {
  const sites: {id: string; origin: string}[] = []
  const docs = new Set<string>(),
    directories = new Set<string>(),
    authors = new Set<string>()
  let tab = '',
    origin = configured
  for (const v of visits) {
    if (v.tab !== tab || v.name === 'activity-thread') origin = configured
    tab = v.tab
    if (v.name === 'read' || v.name === 'doc') {
      const ref = v.name === 'read' ? '' : v.ref
      origin = readOrigin(configured, ref)
      docs.add(`${origin}|${ref}`)
    } else if (v.name === 'directory') directories.add(`${origin}|${v.uid}`)
    else if (v.name === 'author') authors.add(`${origin}|${v.uid}`)
    sites.push({id: v.id, origin})
  }
  return {
    configured,
    sites,
    docs: mountedDocs.project(docs, (key) => docCache.get(key) ?? lastErrors.get(key)),
    directories: mountedDirectories.project(directories, (key) => dirCache.get(key)),
    authors: mountedAuthors.project(authors, (key) => authorCache.get(key)),
  }
}
