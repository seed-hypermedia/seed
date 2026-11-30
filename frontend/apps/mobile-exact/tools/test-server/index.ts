// Combined Exact test server (lead-owned). Exact runs ONE server per app (app.json commands.server) and sends a test's
// `request` steps to the first loopback origin in app.ts (http://127.0.0.1:4790). This process:
// - starts the agents mock on its own port 3058 (the app talks to it there) and forwards /dev/* from 4790 to it;
// - mounts package mocks (`handle(req)` → Response | null) on 4790 by path prefix (/activity/, /vault/);
// - acts as a Seed "server" for tests that point the app at http://127.0.0.1:4790: /hm/api/config is the activity
//   mock's config, and every other /hm/* and /api/* GET is proxied read-only to https://hyper.media.
import {handle} from './routes'

const server = Bun.serve({
  port: 4790,
  hostname: '127.0.0.1',
  fetch: handle,
})
// The agents mock binds 3058; if another checkout's test holds it, keep serving 4790 (agents tests will then fail
// loudly against the wrong mock rather than every other package's tests failing to start).
try {
  await import('../mock-agents/server')
} catch (e) {
  console.error(`agents mock not started: ${e}`)
}
console.log(`Combined test server on http://127.0.0.1:${server.port} (+ agents mock on 3058)`)
