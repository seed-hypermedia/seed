import {base58btc} from 'multiformats/bases/base58'
import {CID} from 'multiformats/cid'

/** requested is the serialization for history, Retry and Copy. Never rebuild it from lookup fields. */
type Request = {requested: string}
type Invalid = Request & {kind: 'invalid'; reason: string}
export type QueryField = {raw: string; key: string; value: string | null}
type Parts = Request & {
  rawPath: string
  rawQuery: string | null
  rawFragment: string | null
  query: QueryField[]
}
export type Version =
  | {kind: 'latest'}
  | {kind: 'pinned' | 'latest-with-citation'; value: string; heads: readonly string[]}
export type Fragment =
  | {kind: 'block' | 'subtree'; block: string}
  | {kind: 'range'; block: string; start: number; end: number; unit: 'code-point'}

export type SeedOrigin =
  | {kind: 'account'; uid: string; origin: null}
  | {kind: 'gateway'; uid: string; origin: string}
  | {kind: 'alias' | 'site'; origin: string}

const views = [
  'directory',
  'comments',
  'activity',
  'collaborators',
  'attributes',
  'schema',
  'profile',
  'membership',
  'followers',
  'following',
  'feed',
  'all-documents',
  'explore',
  'settings',
  'app',
  'sessions',
  'session',
  'triggers',
  'memory',
  'access',
  'call',
] as const
type ViewName = (typeof views)[number]
export type View = {name: ViewName; args: string[]; placement: 'path' | 'panel'}
export type Target =
  | {kind: 'publication'; path: string[]; version: Version}
  | {kind: 'view'; path: string[]; view: View; version: Version}
  // A TSID-shaped slug can name a publication, comment or contact. Resource lookup decides.
  | {kind: 'resource'; path: string[]; version: Version}
  // In a comment permalink the path belongs to the document, but the version names a comment edit.
  | {
      kind: 'record'
      path: string[]
      record: {type: 'comment'; tsid: string; author: string}
      view: View
      version: Version
    }

export type SeedReference = Parts & {kind: 'seed'; source: SeedOrigin; target: Target; fragment: Fragment | null}
type Web = Parts & {kind: 'web'; origin: string}
type Unsupported = Parts & {
  kind: 'unsupported'
  origin: string | null
  reason: 'service' | 'blob' | 'connect' | 'inspect' | 'export' | 'wildcard' | 'view' | 'panel'
  detail: string
}
export type SeedAddress = SeedReference | Web | Unsupported | Invalid

function invalid(requested: string, reason: string): Invalid {
  return {kind: 'invalid', requested, reason}
}
function unsupported(parts: Parts, origin: string | null, reason: Unsupported['reason'], detail: string): Unsupported {
  return {...parts, kind: 'unsupported', origin, reason, detail}
}
function isUid(s: string) {
  if (s.length !== 48 && s.length !== 49) return false
  try {
    const b = base58btc.decode(s)
    return (
      (b.length === 34 && b[0] === 0xed && b[1] === 1) ||
      (b.length === 35 && b[0] === 0x80 && b[1] === 0x24 && (b[2] === 2 || b[2] === 3))
    )
  } catch {
    return false
  }
}
function isTsid(s: string) {
  if (s.length !== 14 && s.length !== 15) return false
  try {
    return base58btc.decode(s).length === 10
  } catch {
    return false
  }
}
function parseQuery(raw: string | null): QueryField[] {
  const decode = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '))
  return raw
    ? raw.split('&').map((field) => {
        const i = field.indexOf('=')
        return {
          raw: field,
          key: decode(i < 0 ? field : field.slice(0, i)),
          value: i < 0 ? null : decode(field.slice(i + 1)),
        }
      })
    : []
}
function parseVersion(query: QueryField[]): Version | null {
  const versions = query.filter((f) => f.key === 'v')
  const flags = query.filter((f) => f.key === 'l')
  if (!versions.length && !flags.length) return {kind: 'latest'}
  const v = versions[0]?.value
  // The protocol writes v before l; existing readers look up both by key.
  if (!v || versions.length !== 1 || flags.length > 1 || (flags[0] && flags[0].value !== null)) return null
  const heads = v.split('.')
  try {
    heads.forEach((h) => CID.parse(h))
  } catch {
    return null
  }
  return {kind: flags.length ? 'latest-with-citation' : 'pinned', value: v, heads}
}
function parseFragment(raw: string): Fragment | null {
  const m = /^([\w.-]+)(?:(\+)|\[(\d+):(\d+)\])?$/.exec(decodeURIComponent(raw))
  if (!m) return null
  if (!m[3]) return {kind: m[2] ? 'subtree' : 'block', block: m[1]!}
  const start = Number(m[3]),
    end = Number(m[4])
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end
    ? {kind: 'range', block: m[1]!, start, end, unit: 'code-point'}
    : null
}
function pathSegments(raw: string) {
  if (!raw || raw === '/') return []
  // Web requests accept one terminal slash; published Ref paths do not include it.
  const path = raw
    .slice(1, raw.endsWith('/') ? -1 : undefined)
    .split('/')
    .map(decodeURIComponent)
  // Reject rather than collapse interior separators, dot steps, controls or encoded slashes.
  if (path.some((s) => !s || s === '.' || s === '..' || /[\/\\'"\x00-\x1f\x7f]/.test(s))) return null
  return path
}
function canonicalView(s: string): ViewName | null {
  if (s === 'metadata') return 'attributes'
  if (s === 'discussions' || s === 'comment') return 'comments'
  return views.find((name) => name === s) ?? null
}
function validArgs(name: ViewName, args: string[]) {
  if (name === 'app' || name === 'session' || name === 'call') return args.length === 1 && !args[0]!.startsWith(':')
  if (!args.length) return true
  if (name === 'activity') return args.length === 1 && ['comments', 'versions', 'citations'].includes(args[0]!)
  if (name === 'followers') return args.length === 1 && isUid(args[0]!)
  return false
}

function reservedSegment(first: string) {
  if (first === 'ipfs') return 'blob'
  if (['api', 'hm', 'assets', 'robots.txt', 'favicon.ico'].includes(first) || /^[-._]/.test(first)) return 'service'
  return null
}

function classify(parts: Parts, source: SeedOrigin, segments: string[]): SeedReference | Unsupported | Invalid {
  const fallback = (reason: Unsupported['reason'], detail: string) => unsupported(parts, source.origin, reason, detail)
  const cut = segments.findIndex((s) => s.startsWith(':'))
  const path = cut < 0 ? segments : segments.slice(0, cut)
  const first = path[0] ?? ''
  // A domain alias resolves through the site namespace. Explicit UIDs already select a space.
  // Registered HTTPS site paths have been checked at the site boundary in planSeedRead.
  const reserved = source.kind === 'alias' ? reservedSegment(first) : null
  if (reserved) return fallback(reserved, first)
  if (path.some((s) => s === '*' || s === '**')) return fallback('wildcard', path.join('/'))
  if ((source.kind === 'gateway' || source.kind === 'site') && /\.(?:md|json)$/.test(path[path.length - 1] ?? ''))
    return fallback('export', path.join('/'))

  const version = parseVersion(parts.query)
  if (!version) return invalid(parts.requested, 'version')
  const fragment = parts.rawFragment === null ? null : parseFragment(parts.rawFragment)
  if (parts.rawFragment !== null && !fragment) return invalid(parts.requested, 'fragment')
  const seed = (target: Target): SeedReference => ({...parts, kind: 'seed', source, target, fragment})
  const panels = parts.query.filter((f) => f.key === 'panel')
  const panel = panels[0]?.value
  if (panels.length > 1 || (panels.length && (cut >= 0 || !panel))) return fallback('panel', panel ?? '')
  if (cut < 0 && !panel) {
    return seed({kind: path.length === 1 && isTsid(first) ? 'resource' : 'publication', path, version})
  }
  const [rawName, ...args] = panel ? panel.split('/') : [segments[cut]!.slice(1), ...segments.slice(cut + 1)]
  const name = canonicalView(rawName!)
  if (!name || (panel && name !== 'comments')) return fallback(panel ? 'panel' : 'view', rawName!)
  const view: View = {name, args, placement: panel ? 'panel' : 'path'}
  if (panel && rawName === 'discussions' && args.length === 1 && /^[\w.-]+$/.test(args[0]!)) {
    return seed({kind: 'view', path, version, view})
  }
  if (panel && rawName === 'discussions') return fallback('panel', rawName)
  if (name === 'comments' && args.length === 2 && isUid(args[0]!) && isTsid(args[1]!)) {
    // A focused panel still reads the document at v; only a path permalink pins a comment edit.
    if (panel) return seed({kind: 'view', path, version, view})
    if (version.kind !== 'latest' && (version.kind !== 'pinned' || version.heads.length !== 1))
      return invalid(parts.requested, 'record-version')
    return seed({kind: 'record', path, version, view, record: {type: 'comment', author: args[0]!, tsid: args[1]!}})
  }
  if (!validArgs(name, args)) return fallback(panel ? 'panel' : 'view', rawName!)
  return seed({kind: 'view', path, view, version})
}

/** Validate a host with the native URL parser, but never feed it the path (URL normalizes dot segments). */
function webOrigin(scheme: string, authority: string): string | null {
  if (!authority || /[@%]/.test(authority)) return null
  const u = new URL(`${scheme}://${authority}`)
  return u.host && u.pathname === '/' && !u.search && !u.hash ? u.origin : null
}
export function parseSeedAddress(input: string): SeedAddress {
  const bad = (reason: string) => invalid(input, reason)
  if (!input || /[\s\\\x00-\x1f\x7f]/.test(input)) return bad('syntax')
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(input)
  if (!m) return bad('syntax')
  const scheme = m[1]?.toLowerCase() ?? 'https',
    authority = m[2]!
  if (!m[1] && !/^[\w.-]+\.[a-z\d-]+(?::\d+)?$/i.test(authority)) return bad('hostname')
  try {
    const rawPath = m[3] ?? '',
      rawQuery = m[4] ?? null,
      rawFragment = m[5] ?? null
    decodeURIComponent(rawPath)
    if (rawFragment !== null) decodeURIComponent(rawFragment)
    const parts: Parts = {requested: input, rawPath, rawQuery, rawFragment, query: parseQuery(rawQuery)}
    if (scheme === 'ipfs') return unsupported(parts, null, 'blob', authority)
    if (!['hm', 'http', 'https'].includes(scheme)) return bad('scheme')
    if (scheme === 'hm') {
      if (authority === 'connect' || authority === 'inspect') return unsupported(parts, null, authority, authority)
      if (authority === 'c') return unsupported(parts, null, 'blob', 'comment')
      const segments = pathSegments(rawPath)
      if (!segments) return bad('path')
      if (isUid(authority)) return classify(parts, {kind: 'account', uid: authority, origin: null}, segments)
      if (!authority.includes('.')) return bad('account-or-domain')
      const origin = webOrigin('https', authority)
      return origin ? classify(parts, {kind: 'alias', origin}, segments) : bad('authority')
    }
    const origin = webOrigin(scheme, authority)
    if (!origin) return bad('authority')
    const [, first = '', second = '', ...rest] = rawPath.split('/')
    if (decodeURIComponent(first) === 'hm') {
      const uid = decodeURIComponent(second)
      if (!isUid(uid)) return unsupported(parts, origin, 'service', uid || 'hm')
      const segments = pathSegments('/' + rest.join('/'))
      return segments ? classify(parts, {kind: 'gateway', origin, uid}, segments) : bad('path')
    }
    return {...parts, kind: 'web', origin}
  } catch {
    return bad('encoding-or-authority')
  }
}

/** Trusted registration fact for one canonical web origin; never an implicit current site or default server. */
export type SiteRegistration = {origin: string; uid: string | null}
export type ReadPlan =
  | Invalid
  | Unsupported
  | Web
  | (Request & {kind: 'resolve-site' | 'unresolved-alias'; origin: string})
  | (Request & {kind: 'read'; address: SeedReference; uid: string; origin: string | null})

/** A plan for a public resource read, not authority to run a view or grant a web page credentials. */
export function planSeedRead(address: SeedAddress, registration?: SiteRegistration): ReadPlan {
  if (address.kind === 'invalid' || address.kind === 'unsupported') return address
  const registered = (origin: string) =>
    registration?.origin === origin && registration.uid && isUid(registration.uid) ? registration.uid : null
  if (address.kind === 'web') {
    const uid = registered(address.origin)
    if (!uid) return address
    const first = decodeURIComponent(address.rawPath.split('/')[1] ?? '')
    const reserved = reservedSegment(first)
    if (reserved) return unsupported(address, address.origin, reserved, first)
    const segments = pathSegments(address.rawPath)
    if (!segments) return invalid(address.requested, 'path')
    const seed = classify(address, {kind: 'site', origin: address.origin}, segments)
    return seed.kind === 'seed'
      ? {kind: 'read', uid, origin: address.origin, requested: seed.requested, address: seed}
      : seed
  }
  const {source, requested} = address
  if ('uid' in source) return {kind: 'read', uid: source.uid, requested, address, origin: source.origin}
  const uid = registered(source.origin)
  return uid
    ? {kind: 'read', uid, requested, address, origin: source.origin}
    : {
        kind: registration?.origin === source.origin ? 'unresolved-alias' : 'resolve-site',
        requested,
        origin: source.origin,
      }
}
