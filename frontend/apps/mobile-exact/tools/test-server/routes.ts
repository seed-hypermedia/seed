import {startRead15Fixtures, read15, read15Secondary} from './read15'
import {MOCK_AGENTS_URL} from '../mock-agents/settings'
import {handle as activity} from '../mock-notify/routes'
import {handle as vault} from '../mock-vault/routes'

const UPSTREAM = 'https://hyper.media'
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
}

async function forward(req: Request, target: string): Promise<Response> {
  const outbound = new Headers(req.headers)
  // Bun preserves an explicit Host header; the local origin would select the
  // wrong virtual host at hyper.media (404 instead of the requested document).
  outbound.delete('host')
  const init: RequestInit = {method: req.method, headers: outbound, redirect: 'error'}
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await req.arrayBuffer()
  const res = await fetch(target, init)
  const headers = new Headers(res.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  return new Response(await res.arrayBuffer(), {status: res.status, headers})
}

let read15Started = false
let read15Before = [read15.snapshot(), read15Secondary.snapshot()]

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url)
  // Only READ15 binds the two synthetic site origins. Other Exact suites still need just 4790.
  if (req.method === 'POST' && url.pathname === '/read15/start') {
    if (!read15Started) {
      startRead15Fixtures()
      read15Started = true
    }
    read15Before = [read15.snapshot(), read15Secondary.snapshot()]
    return Response.json({ok: true})
  }
  if (req.method === 'POST' && url.pathname === '/read15/fail-directory-once') {
    read15.failNextDirectory()
    return Response.json({ok: true})
  }
  if (req.method === 'POST' && url.pathname === '/read15/assert-read-only') {
    const counts = [read15.snapshot(), read15Secondary.snapshot()]
    const ok =
      read15Started &&
      counts.some((c, i) => c.get > read15Before[i]!.get) &&
      counts.every(
        (c, i) =>
          c.writes === read15Before[i]!.writes &&
          c.unknown === read15Before[i]!.unknown &&
          c.rejected - read15Before[i]!.rejected === c.injectedFailures - read15Before[i]!.injectedFailures,
      )
    return Response.json({ok, counts}, {status: ok ? 200 : 409})
  }
  for (const handler of [activity, vault]) {
    const res = await handler(req)
    if (res) return res
  }
  if (url.pathname.startsWith('/dev/'))
    return forward(req, MOCK_AGENTS_URL.replace(/\/$/, '') + url.pathname + url.search)
  if (url.pathname === '/hm/api/config') {
    const rewritten = new Request(new URL('/activity/hm/api/config' + url.search, url), req)
    const res = await activity(rewritten)
    if (res) return res
  }
  // Even GET must never proxy a notify endpoint to the hosted service.
  if (url.pathname.startsWith('/hm/api/notify') || url.pathname.startsWith('/hm/api/notifications'))
    return Response.json({error: 'Hosted notify is disabled in tests.'}, {status: 403})
  if ((url.pathname.startsWith('/hm/') || url.pathname.startsWith('/api/')) && req.method === 'GET')
    return forward(req, UPSTREAM + url.pathname + url.search)
  return new Response('not found', {status: 404})
}

/** Combined mock HTTP boundary: the web app runs on a different, dynamically assigned origin. */
export async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: CORS})
  let response: Response
  try {
    response = await route(req)
  } catch {
    response = Response.json({error: 'Test upstream unavailable.'}, {status: 502})
  }
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value)
  return new Response(response.body, {status: response.status, headers})
}
