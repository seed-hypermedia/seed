/**
 * Starts the REAL Seed vault server (../../../../../vault, `bun src/main.ts`) for integration tests:
 * a fresh SQLite database in a temp directory, console email delivery (verification codes are read
 * from its stdout), no notification server, and a tiny stub daemon for the backend URL (profile blobs
 * are accepted and served back; gRPC calls answer 501, which the vault treats as non-fatal).
 *
 * Nothing here talks to hyper.media. Everything is torn down by `stop()`.
 */
import {spawn, type ChildProcess} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

export const VAULT_DIR = resolve(import.meta.dirname, '../../../../../vault')

export type RealVault = {
  /** Vault base URL as a user types it, e.g. http://localhost:51234/vault */
  url: string
  origin: string
  port: number
  dbPath: string
  /** Waits for the next verification code emailed to `email` (logged by the console sender). */
  code(email: string, timeoutMs?: number): Promise<string>
  log(): string
  stop(): Promise<void>
}

export async function freePort(): Promise<number> {
  return await new Promise((done, fail) => {
    const server = createServer()
    server.unref()
    server.on('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => done(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

/** A stand-in for the Seed daemon: stores /ipfs blobs, refuses everything else quickly. */
function startStubDaemon(port: number) {
  const blobs = new Map<string, Uint8Array>()
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors})
      const url = new URL(req.url)
      const match = url.pathname.match(/^\/ipfs\/([A-Za-z0-9]+)$/)
      if (match) {
        if (req.method === 'POST') {
          blobs.set(match[1]!, new Uint8Array(await req.arrayBuffer()))
          return new Response(JSON.stringify({cid: match[1]}), {headers: {...cors, 'Content-Type': 'application/json'}})
        }
        const blob = blobs.get(match[1]!)
        return blob ? new Response(blob, {headers: cors}) : new Response('not found', {status: 404, headers: cors})
      }
      return new Response('stub daemon: not implemented', {status: 501, headers: cors})
    },
  })
  return {server, blobs}
}

export async function startRealVault(
  opts: {bun?: string; beforeRequest?: (request: Request) => Promise<Response | void>} = {},
): Promise<RealVault> {
  const dir = mkdtempSync(join(tmpdir(), 'real-vault-'))
  const dbPath = join(dir, 'vault.sqlite')
  const port = await freePort()
  const serverPort = opts.beforeRequest ? await freePort() : port
  const daemonPort = await freePort()
  const daemon = startStubDaemon(daemonPort)
  const origin = `http://localhost:${port}`
  const proxy = opts.beforeRequest
    ? Bun.serve({
        hostname: '127.0.0.1',
        port,
        async fetch(request) {
          const intercepted = await opts.beforeRequest!(request)
          if (intercepted) return intercepted
          const url = new URL(request.url)
          url.port = String(serverPort)
          try {
            return await fetch(new Request(url, request))
          } catch {
            return new Response('Vault not ready', {status: 503})
          }
        },
      })
    : null
  let output = ''
  const waiters: Array<{email: string; done: (code: string) => void}> = []
  const codes: Array<{email: string; code: string}> = []

  // The repo pins the vault's Bun (mise.toml); use it unless told otherwise.
  const bun = opts.bun ?? process.env.VAULT_BUN
  const command = bun ? [bun] : ['mise', 'exec', '--', 'bun']
  const child: ChildProcess = spawn(
    command[0]!,
    [
      ...command.slice(1),
      'src/main.ts',
      '--server-hostname',
      '127.0.0.1',
      '--server-port',
      String(serverPort),
      '--rp-id',
      'localhost',
      '--rp-origin',
      origin,
      '--db-path',
      dbPath,
      '--backend-http-base-url',
      `http://localhost:${daemonPort}`,
    ],
    {
      cwd: VAULT_DIR,
      env: {...process.env, SEED_VAULT_DEFAULT_NOTIFY_SERVER: '', NODE_ENV: 'development', FORCE_COLOR: '0'},
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  )
  const onData = (chunk: Buffer) => {
    output += chunk.toString()
    for (const match of chunk.toString().matchAll(/Verification code for (\S+): (\d+)/g)) {
      const entry = {email: match[1]!, code: match[2]!}
      const index = waiters.findIndex((w) => w.email === entry.email)
      if (index >= 0) waiters.splice(index, 1)[0]!.done(entry.code)
      else codes.push(entry)
    }
  }
  child.stdout!.on('data', onData)
  child.stderr!.on('data', onData)

  const deadline = Date.now() + 30_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`vault server exited early:\n${output}`)
    try {
      const response = await fetch(`${origin}/vault/api/config`)
      if (response.ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`vault server did not start:\n${output}`)
    await Bun.sleep(200)
  }

  return {
    url: `${origin}/vault`,
    origin,
    port,
    dbPath,
    log: () => output,
    code(email, timeoutMs = 15_000) {
      const index = codes.findIndex((c) => c.email === email)
      if (index >= 0) return Promise.resolve(codes.splice(index, 1)[0]!.code)
      return new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no verification code for ${email}`)), timeoutMs)
        waiters.push({
          email,
          done: (code) => {
            clearTimeout(timer)
            done(code)
          },
        })
      })
    },
    async stop() {
      if (child.exitCode === null && child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          child.kill('SIGTERM')
        }
        const until = Date.now() + 5_000
        while (child.exitCode === null && Date.now() < until) await Bun.sleep(50)
        if (child.exitCode === null && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* gone */
          }
        }
      }
      daemon.server.stop(true)
      proxy?.stop(true)
      rmSync(dir, {recursive: true, force: true})
    },
  }
}
