// Test-only, closed-world Seed read API. Never forwards to a hosted service.
import data from './read15-fixtures.json'

type Spec = {metadata: {name: string; type?: string}; text: string; embed?: string; isCollection?: boolean}
const specs: Record<string, Spec> = data.documents
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'no-store',
}
const routes = new Set([
  '/hm/api/config',
  '/api/Account',
  '/api/Resource',
  '/api/ResourceMetadata',
  '/api/Query',
  '/api/ListComments',
])
export const fixtureUid = data.uid

export function createRead15Fixture(label = 'primary') {
  let failDirectory = false
  const counts = {
    injectedFailures: 0,
    label,
    total: 0,
    get: 0,
    writes: 0,
    unknown: 0,
    rejected: 0,
    sideEffects: 0,
    byMethod: {} as Record<string, number>,
    byPath: {} as Record<string, number>,
    byRequest: {} as Record<string, number>,
    byStatus: {} as Record<string, number>,
  }
  const bump = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1
  }
  const snapshot = () => structuredClone(counts)
  const json = (body: unknown, status = 200) => Response.json(body, {status, headers: CORS})
  const envelope = (value: unknown) => json({json: value})
  const pathOf = (id: string | null): string | undefined => {
    if (!id) return undefined
    try {
      const u = new URL(id)
      if (u.protocol !== 'hm:' || u.host !== data.uid) return undefined
      const path = decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, '')
      return Object.hasOwn(specs, path) ? path : undefined
    } catch {
      return undefined
    }
  }
  const document = (path: string) => {
    const spec = specs[path]!
    const content: any[] = [
      {
        block: {
          id: 'read15body',
          type: 'Paragraph',
          text: label === 'secondary' ? `Second site: ${spec.text}` : spec.text,
          attributes: {},
          annotations: [],
        },
        children: [],
      },
    ]
    if (spec.embed)
      content.push({
        block: {
          id: 'read15agentlink',
          type: 'Embed',
          link: `hm://${data.uid}/${spec.embed}`,
          attributes: {view: 'Card'},
        },
        children: [],
      })
    return {account: data.uid, path: path ? `/${path}` : '', metadata: spec.metadata, content, authors: []}
  }
  const rows = Object.entries(specs)
    .filter(([path]) => path)
    .map(([path, spec]) => ({
      id: {uid: data.uid, path: path.split('/')},
      path: path.split('/'),
      metadata: spec.metadata,
      authors: [],
      isCollection: spec.isCollection ?? false,
    }))
  function route(url: URL): Response {
    const q = url.searchParams
    switch (url.pathname) {
      case '/hm/api/config':
        return json({registeredAccountUid: data.uid})
      case '/api/Account':
        return q.get('id') === data.uid
          ? envelope({type: 'account', id: {uid: data.uid}, metadata: specs['']!.metadata})
          : json({error: 'Unknown fixture account'}, 404)
      case '/api/Resource':
      case '/api/ResourceMetadata': {
        const path = pathOf(q.get('id'))
        if (path === undefined) return json({error: 'Unknown fixture document'}, 404)
        return envelope(
          url.pathname === '/api/Resource'
            ? {type: 'document', document: document(path)}
            : {metadata: specs[path]!.metadata},
        )
      }
      case '/api/ListComments': {
        const raw = q.get('targetId') ?? ''
        // Mobile's targetIdJson is JSON {uid,path}; also accept a canonical hm:// ref for direct probes.
        let path = pathOf(raw)
        if (raw.startsWith('{')) {
          const target = JSON.parse(raw)
          if (
            target.uid === data.uid &&
            (target.path === null ||
              (Array.isArray(target.path) && target.path.every((p: unknown) => typeof p === 'string')))
          )
            path = pathOf(`hm://${target.uid}/${(target.path ?? []).join('/')}`)
        }
        return path === undefined
          ? json({error: 'Unknown fixture comment target'}, 404)
          : envelope({comments: [], authors: {}})
      }
      case '/api/Query': {
        const includes = JSON.parse(q.get('includes') ?? 'null')
        if (!Array.isArray(includes) || includes.length !== 1) return json({error: 'Expected one fixture include'}, 400)
        const include = includes[0]
        if (!include || include.space !== data.uid) return json({error: 'Unknown fixture space'}, 404)
        if (typeof include.path !== 'string' || !['Children', 'AllDescendants'].includes(include.mode))
          return json({error: 'Unsupported fixture query'}, 400)
        const parent = include.path.replace(/^\/+|\/+$/g, '')
        if (failDirectory && include.mode === 'AllDescendants') {
          failDirectory = false
          counts.injectedFailures++
          return json({error: 'Injected directory outage'}, 503)
        }
        const prefix = parent ? parent + '/' : ''
        if (!Object.hasOwn(specs, parent) && !rows.some((row) => row.path.join('/').startsWith(prefix)))
          return json({error: 'Unknown fixture query path'}, 404)
        return envelope({
          results: rows.filter((row) => {
            const path = row.path.join('/')
            return (
              path.startsWith(prefix) &&
              path !== parent &&
              (include.mode === 'AllDescendants' || !path.slice(prefix.length).includes('/'))
            )
          }),
        })
      }
      default:
        return json({error: 'Unknown fixture route'}, 404)
    }
  }
  function handle(req: Request): Response {
    const url = new URL(req.url)
    // Observing counts must not change the evidence. No HTTP reset; restart or compare snapshots.
    if (req.method === 'GET' && url.pathname === '/_counts') return json(snapshot())
    counts.total++
    bump(counts.byMethod, req.method)
    bump(counts.byPath, url.pathname)
    bump(counts.byRequest, `${req.method} ${url.pathname}${url.search}`)
    if (req.method === 'GET') counts.get++
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    if (write) counts.writes++
    const unknown = !routes.has(url.pathname)
    if (unknown) counts.unknown++
    // Conservative attempted-side-effect count: all writes, and GET/HEAD to any non-read route.
    if (write || (unknown && ['GET', 'HEAD'].includes(req.method))) counts.sideEffects++
    let response: Response
    if (req.method === 'OPTIONS') response = new Response(null, {status: 204, headers: CORS})
    else if (req.method !== 'GET') response = json({error: 'Read-only fixture'}, 405)
    else {
      try {
        response = route(url)
      } catch {
        response = json({error: 'Malformed fixture request'}, 400)
      }
    }
    bump(counts.byStatus, String(response.status))
    if (response.status >= 400) counts.rejected++
    return response
  }
  return {
    handle,
    snapshot,
    failNextDirectory: () => {
      failDirectory = true
    },
  }
}

export const read15 = createRead15Fixture()
export const read15Secondary = createRead15Fixture('secondary')

/** Same process as Exact's 4790 server: exit tears down both listeners. Fail loudly on occupied ports. */
export function startRead15Fixtures() {
  const servers: ReturnType<typeof Bun.serve>[] = []
  try {
    for (const [port, fixture] of [
      [4791, read15],
      [4792, read15Secondary],
    ] as const)
      servers.push(Bun.serve({hostname: '127.0.0.1', port, fetch: fixture.handle}))
  } catch (error) {
    for (const server of servers) server.stop(true)
    throw error
  }
  console.log('READ15 read-only fixtures: http://127.0.0.1:4791 + http://127.0.0.1:4792; GET /_counts')
  return servers
}
