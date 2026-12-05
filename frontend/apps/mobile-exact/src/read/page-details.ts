// pkg:read — Page details (Seed Browser step 3): the facts behind a Seed page's address pill. Who signed the shown
// version, which version it is out of how many, how many pages cite it and how many comments it has, and its recent
// history. Every number comes from the server; a count it did not return is -1 (shown as Unknown) with `error` set,
// never a guess.
import {api} from './client'
import {hmUrl, parseRef} from './ids'
import {person} from './load'

/** One version in the history strip, newest first. `n` is its position counted from the first version (1). */
export type PageVersion = {id: string; n: number; at: number; signer: string}

/** The answer of `readPageDetails`, matching app.contract's `PageDetails` shape. */
export type PageDetails = {
  ref: string
  server: string
  version: string
  signer: string
  signerUid: string
  number: number
  versions: number
  citations: number
  comments: number
  history: PageVersion[]
  pinUrl: string
  pageUrl: string
  error: string
}

const empty = (ref: string, server: string, version: string): PageDetails => ({
  ref,
  server,
  version,
  signer: '',
  signerUid: '',
  number: 0,
  versions: 0,
  citations: 0,
  comments: 0,
  history: [],
  pinUrl: '',
  pageUrl: '',
  error: '',
})

type Change = {id?: string; author?: string; deps?: string[]; createTime?: string}

/** Orders changes oldest first by following `deps`, falling back to time for changes with equal depth. */
export function orderChanges(changes: Change[]): Change[] {
  const byId = new Map(changes.filter((c) => c.id).map((c) => [c.id as string, c]))
  const depth = new Map<string, number>()
  const depthOf = (id: string, seen: Set<string>): number => {
    const hit = depth.get(id)
    if (hit !== undefined) return hit
    if (seen.has(id)) return 0
    seen.add(id)
    const deps = (byId.get(id)?.deps ?? []).filter((d) => byId.has(d))
    const d = deps.length ? 1 + Math.max(...deps.map((p) => depthOf(p, seen))) : 0
    depth.set(id, d)
    return d
  }
  const time = (c: Change) => Date.parse(c.createTime ?? '') || 0
  return [...byId.values()].sort(
    (a, b) => depthOf(a.id as string, new Set()) - depthOf(b.id as string, new Set()) || time(a) - time(b),
  )
}

/**
 * Loads Page details for the document `ref` ("uid/path") on `server` at `version` (the version the reader shows; a
 * compound version names several heads, and the newest of them is the one counted).
 */
export async function loadPageDetails(server: string, ref: string, version: string): Promise<PageDetails> {
  const out = empty(ref, server, version)
  if (!ref) return out
  const {uid, path} = parseRef(ref)
  const id = hmUrl(ref)
  const [changes, summary] = await Promise.allSettled([
    api(server, 'ListChanges', {targetId: id}),
    api(server, 'InteractionSummary', {
      id: {id, uid, path, version: null, blockRef: null, blockRange: null, hostname: null, scheme: null, latest: true},
    }),
  ])
  const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : -1)
  out.citations = summary.status === 'fulfilled' ? count(summary.value?.citations) : -1
  out.comments = summary.status === 'fulfilled' ? count(summary.value?.comments) : -1
  if (changes.status === 'fulfilled') {
    const ordered = orderChanges(Array.isArray(changes.value?.changes) ? changes.value.changes : [])
    out.versions = ordered.length
    const heads = version.split('.').filter(Boolean)
    const shown = ordered.map((c, i) => ({c, n: i + 1})).filter(({c}) => heads.includes(c.id as string))
    const current = shown.length ? shown[shown.length - 1] : null
    out.number = current?.n ?? 0
    const signers = new Map<string, string>()
    const nameOf = async (who: string) => {
      if (!signers.has(who)) signers.set(who, (await person(server, who)).name)
      return signers.get(who) as string
    }
    if (current?.c.author) {
      out.signerUid = current.c.author
      out.signer = await nameOf(current.c.author)
    }
    const recent = ordered
      .map((c, i) => ({c, n: i + 1}))
      .slice(-8)
      .reverse()
    out.history = []
    for (const {c, n} of recent)
      out.history.push({
        id: c.id as string,
        n,
        at: Date.parse(c.createTime ?? '') || 0,
        signer: c.author ? await nameOf(c.author) : '',
      })
  }
  if (out.citations < 0 || out.comments < 0 || changes.status === 'rejected')
    out.error = 'Some details of this page could not be loaded.'
  out.pageUrl = `${server.replace(/\/+$/, '')}/hm/${[uid, ...path].map(encodeURIComponent).join('/')}`
  if (version) out.pinUrl = `${out.pageUrl}?v=${encodeURIComponent(version)}`
  return out
}
