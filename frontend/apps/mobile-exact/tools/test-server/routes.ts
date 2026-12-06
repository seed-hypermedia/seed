import {isBookmarkDocumentFixture, publishReadFixture, readFixture} from './read-fixture'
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

let bookmarkInfoReads = 0

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url)
  if (req.method === 'POST' && url.pathname === '/bookmark-fixture/reads') {
    const {reset, expected} = await req.json()
    if (reset) bookmarkInfoReads = 0
    return Response.json({actual: bookmarkInfoReads}, {status: expected === undefined || expected === bookmarkInfoReads ? 200 : 409})
  }
  if (url.pathname === '/api/DocumentInfo' && url.searchParams.get('id')?.endsWith('/bookmark-fixture')) {
    console.log(`bookmark fixture DocumentInfo #${++bookmarkInfoReads}`)
  }
  // Distinct loopback host: leave the existing 127.0.0.1 proxy and package mocks untouched.
  if (url.hostname === 'localhost') {
    if (req.method === 'GET') return readFixture(url)
    if (req.method === 'POST' && url.pathname === '/api/PublishBlobs') return publishReadFixture(req)
    return new Response(null, {status: 405})
  }
  // The native runner injects fetch faults only at concrete granted origins.
  // Serve only this synthetic document on 127.0.0.1 as well as localhost.
  if (req.method === 'GET' && isBookmarkDocumentFixture(url)) return readFixture(url)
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
