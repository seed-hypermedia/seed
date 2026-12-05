// pkg:discuss — pure logic: ListComments answers → summary and thread rows. No clock, no randomness, no fetch.
import {blocksToRows, type HMBlockNode} from '../read/markdown'
import {authorHref, docHref, hmUrl, mediaUrl, parseRef, refOf, shortId} from '../read/ids'

export type RawComment = {
  id: string
  version: string
  author: string
  targetAccount: string
  targetPath?: string
  replyParent?: string
  replyParentVersion?: string
  threadRoot?: string
  threadRootVersion?: string
  content: HMBlockNode[]
  createTime: unknown
  visibility?: string
}

export type Authors = Record<string, {metadata?: {name?: string; icon?: string} | null} | undefined>

export type CommentRow = {
  id: string
  href: string
  author: string
  name: string
  avatar: string
  authorHref: string
  at: number
  md: string
  depth: number
  replies: number
  parentName: string
  /** The block of the discussed document this comment quotes (its paragraph's margin note), or "". */
  block: string
}

export type Discussion = {
  key: string
  uid: string
  path: string
  ref: string
  count: number
  error: string
  threads: CommentRow[]
}

export type ThreadPage = {
  targetUrl: string
  id: string
  ref: string
  docTitle: string
  docHref: string
  error: string
  comments: CommentRow[]
}

/** `author/tsid` → `/c/author/tsid` (the `thread` route). */
export function threadHref(commentId: string): string {
  const [author, tsid] = commentId.split('/')
  return `/c/${encodeURIComponent(author ?? '')}/${encodeURIComponent(tsid ?? '')}`
}

export function composeHref(ref: string): string {
  return `/compose/${encodeURIComponent(ref)}`
}

export function commentsHref(ref: string): string {
  return `/comments/${encodeURIComponent(ref)}`
}

/** A comment's `targetPath` ("", "/a/b" or "a/b") → path segments. */
export function pathSegments(p: string | undefined | null): string[] {
  return (p ?? '').split('/').filter((s) => s !== '')
}

/** The UnpackedHypermediaId JSON the API's `targetId=` wants (schema key order). */
export function targetIdJson(uid: string, path: string[]): Record<string, unknown> {
  const p = path.filter(Boolean)
  return {
    id: hmUrl(refOf(uid, p)),
    uid,
    path: p.length ? p : null,
    version: null,
    blockRef: null,
    blockRange: null,
    hostname: null,
    scheme: null,
    latest: true,
  }
}

export function timeMs(t: unknown): number {
  let ms = NaN
  if (typeof t === 'string') ms = Date.parse(t)
  else if (t instanceof Date) ms = t.getTime()
  else if (typeof t === 'number') ms = t
  else if (t && typeof t === 'object' && 'seconds' in (t as any)) ms = Number((t as any).seconds) * 1000
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

export function authorName(authors: Authors, uid: string): string {
  const n = authors[uid]?.metadata?.name
  return n && String(n).trim() ? String(n).trim() : shortId(uid)
}

/** A comment's blocks as one Markdown text (bubbles show it with `markup="markdown"`). */
export function commentMarkdown(content: HMBlockNode[], server: string): string {
  const rows = blocksToRows(content ?? [], {server})
  const out: string[] = []
  for (const r of rows) {
    const indent = '  '.repeat(Math.max(0, r.depth))
    const lead = r.marker ? `${r.marker} ` : ''
    switch (r.kind) {
      case 'text':
      case 'heading':
      case 'table':
        if (r.md.trim()) out.push(indent + lead + r.md.trimEnd())
        break
      case 'code':
      case 'math': {
        const longest = Math.max(0, ...(r.md.match(/`+/g) ?? []).map((s) => s.length))
        const fence = '`'.repeat(Math.max(3, longest + 1))
        out.push(fence + '\n' + r.md + '\n' + fence)
        break
      }
      case 'image':
        if (r.src) out.push(`[${r.caption || 'Image'}](${r.src})`)
        break
      case 'embed':
        out.push(r.href ? `[${r.title || 'Embedded document'}](${r.href})` : r.title)
        break
      default:
        if (r.title) out.push(r.href ? `[${r.title}](${r.href})` : r.title)
    }
  }
  return out.join('\n\n')
}

export function isPublic(c: RawComment): boolean {
  const v = String(c.visibility ?? '').toUpperCase()
  return !v.includes('PRIVATE')
}

export function rowOf(
  c: RawComment,
  authors: Authors,
  server: string,
  depth = 0,
  replies = 0,
  parentName = '',
): CommentRow {
  return {
    id: c.id,
    href: threadHref(c.id),
    author: c.author,
    name: authorName(authors, c.author),
    avatar: mediaUrl(server, authors[c.author]?.metadata?.icon, 'S'),
    authorHref: authorHref(c.author),
    at: timeMs(c.createTime),
    md: commentMarkdown(c.content, server),
    depth,
    replies,
    parentName,
    block: '',
  }
}

/**
 * The block of `uid/path` a comment quotes: a comment on a paragraph embeds `hm://uid/path?v=…#blockId` (or a range
 * `#blockId[3:9]`). The first such embed wins; a comment that quotes nothing, or quotes another document, gives "".
 */
export function quotedBlock(content: HMBlockNode[], uid: string, path: string[]): string {
  const target = `hm://${[uid, ...path].join('/')}`
  const nodes = [...(content ?? [])]
  while (nodes.length) {
    const node = nodes.shift()!
    const link = node?.block?.type === 'Embed' ? String(node.block.link ?? '') : ''
    const hash = link.indexOf('#')
    if (hash > 0) {
      const base = link.slice(0, hash).split('?')[0]
      const id = /^[A-Za-z0-9_-]+/.exec(link.slice(hash + 1))?.[0]
      if (base === target && id) return id
    }
    nodes.push(...(node?.children ?? []))
  }
  return ''
}

/** Top-level threads, newest activity first, each with its reply count. */
export function summarize(
  key: string,
  ref: string,
  comments: RawComment[],
  authors: Authors,
  server: string,
): Discussion {
  const {uid, path} = parseRef(ref)
  const pub = comments.filter(isPublic)
  const replies = new Map<string, number>()
  const latest = new Map<string, number>()
  for (const c of pub) {
    const root = c.threadRoot || ''
    if (!root) continue
    replies.set(root, (replies.get(root) ?? 0) + 1)
    latest.set(root, Math.max(latest.get(root) ?? 0, timeMs(c.createTime)))
  }
  const roots = pub.filter((c) => !c.threadRoot)
  const activity = (c: RawComment) => Math.max(timeMs(c.createTime), latest.get(c.id) ?? 0)
  roots.sort((a, b) => activity(b) - activity(a) || (a.id < b.id ? -1 : 1))
  return {
    key,
    uid,
    path: path.join('/'),
    ref,
    count: pub.length,
    error: '',
    threads: roots.map((c) => ({
      ...rowOf(c, authors, server, 0, replies.get(c.id) ?? 0),
      block: quotedBlock(c.content, uid, path),
    })),
  }
}

const MAX_DEPTH = 4

/**
 * A thread in reading order: the root, then each reply under the comment it answers (depth-first, oldest first).
 * A reply whose parent is missing hangs off the root.
 */
export function threadRows(rootId: string, comments: RawComment[], authors: Authors, server: string): CommentRow[] {
  const pub = comments.filter(isPublic)
  const root = pub.find((c) => c.id === rootId)
  if (!root) return []
  const members = pub.filter((c) => c.threadRoot === rootId)
  const ids = new Set([rootId, ...members.map((c) => c.id)])
  const kids = new Map<string, RawComment[]>()
  for (const c of members) {
    const parent = c.replyParent && ids.has(c.replyParent) ? c.replyParent : rootId
    const list = kids.get(parent) ?? []
    list.push(c)
    kids.set(parent, list)
  }
  for (const l of kids.values()) l.sort((a, b) => timeMs(a.createTime) - timeMs(b.createTime) || (a.id < b.id ? -1 : 1))
  const byId = new Map(pub.map((c) => [c.id, c]))
  const out: CommentRow[] = [rowOf(root, authors, server, 0, members.length)]
  const walk = (id: string, depth: number) => {
    for (const c of kids.get(id) ?? []) {
      const parent = byId.get(c.replyParent || rootId)
      // Show who a reply answers when indentation alone can't (capped depth, or not the root).
      const parentName = parent && parent.id !== rootId ? authorName(authors, parent.author) : ''
      out.push(rowOf(c, authors, server, Math.min(depth, MAX_DEPTH), (kids.get(c.id) ?? []).length, parentName))
      walk(c.id, depth + 1)
    }
  }
  walk(rootId, 1)
  return out
}

/** The parent/root versions a reply to `parent` carries (fixes the RN bug: a reply attaches to the tapped comment). */
export function replyVersions(parent: RawComment): {replyCommentVersion: string; rootReplyCommentVersion: string} {
  return {
    replyCommentVersion: parent.version,
    rootReplyCommentVersion: parent.threadRootVersion || parent.version,
  }
}

/** The one-paragraph comment body the RN composer sends. */
export function paragraphContent(text: string): HMBlockNode[] {
  return [{block: {type: 'Paragraph', id: 'c1', text, annotations: [], attributes: {}} as any, children: []}]
}

export {docHref, refOf, parseRef}
