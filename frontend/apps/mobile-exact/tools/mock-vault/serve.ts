// Standalone development fallback until the lead mounts routes.ts in tools/test-server/index.ts.
import {handle} from './routes'
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4790,
  fetch: (req) => handle(req) ?? new Response('Not found', {status: 404}),
})
console.log(`Mock vault: ${server.url}vault/`)
