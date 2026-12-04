import {
  b64url,
  randomBytes,
  encrypt,
  decrypt,
  serializeState,
  deserializeState,
  sha256,
  createEmpty,
  type State,
} from '../../src/crypto'
import {buildBearerAuth} from '../../src/vault/api'

const ORIGIN = 'http://127.0.0.1:4790'
const BASE = `${ORIGIN}/vault`
const secret = new Uint8Array(32).fill(11)
const dek = new Uint8Array(64).fill(12)
const credentialId = 'fixture-device'
let state: State = createEmpty()
let version = 1
let conflicts = 0
let corruptDEK = false
let writes = 0
let reads = 0
const mailboxes = new Map<string, string>()
const encoder = new TextEncoder()
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
}
const json = (body: unknown, status = 200) => Response.json(body, {status, headers})

/** Isolated throwaway vault routes; mount in the app's one test server. */
export function handle(req: Request): Response | Promise<Response> | null {
  const url = new URL(req.url)
  if (!url.pathname.startsWith('/vault/')) return null
  return route(req, url)
}

async function route(req: Request, url: URL): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, {headers})
  if (url.pathname === '/vault/__test/reset' && req.method === 'POST') {
    state = {
      version: 2,
      accounts: [{name: 'remote-alice', seed: new Uint8Array(32).fill(3), createTime: 123, delegations: []}],
    }
    version = 1
    conflicts = 0
    corruptDEK = false
    writes = 0
    reads = 0
    mailboxes.clear()
    return json({ok: true})
  }
  if (url.pathname === '/vault/__test/configure' && req.method === 'POST') {
    const body = await req.json()
    if (typeof body.conflicts === 'number') conflicts = body.conflicts
    if (typeof body.corruptDEK === 'boolean') {
      corruptDEK = body.corruptDEK
      version++
    }
    return json({ok: true})
  }
  if (url.pathname === '/vault/__test/approve' && req.method === 'POST') {
    const body = await req.json()
    const token = b64url.decode(body.token)
    if (token.length !== 32) return json({error: 'Invalid token'}, 400)
    const payload = {
      vaultUrl: body.vaultUrl ?? BASE,
      userId: 'fixture-user',
      credentialId,
      secret: b64url.encode(secret),
    }
    const encrypted = await encrypt(encoder.encode(JSON.stringify(payload)), body.wrongKey ? randomBytes(32) : token)
    mailboxes.set(b64url.encode(sha256(token)), b64url.encode(encrypted))
    return json({ok: true})
  }
  if (url.pathname === '/vault/__test/remote-add' && req.method === 'POST') {
    state.accounts.push({name: 'remote-bob', seed: new Uint8Array(32).fill(4), createTime: 124, delegations: []})
    version++
    return json({ok: true})
  }
  if (url.pathname === '/vault/__test/state')
    return json({names: state.accounts.map((a) => a.name), version, writes, reads})
  if (url.pathname === '/vault/connect') {
    return new Response(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>Mock vault approval</title><h1>Connect this device?</h1><p>Throwaway test identities only.</p><button id="approve">Approve</button><p id="status"></p><script>document.querySelector('#approve').onclick=async()=>{const token=new URLSearchParams(location.hash.slice(1)).get('token');const r=await fetch('/vault/__test/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});document.querySelector('#status').textContent=r.ok?'Approved. Return to Seed.':'Approval failed.'}</script>`,
      {headers: {...headers, 'Content-Type': 'text/html'}},
    )
  }
  if (url.pathname.startsWith('/vault/api/vault-connect/')) {
    const id = decodeURIComponent(url.pathname.slice('/vault/api/vault-connect/'.length))
    const payload = mailboxes.get(id)
    if (!payload) return json({found: false}, 404)
    mailboxes.delete(id)
    return json({found: true, payload})
  }
  if (req.headers.get('Authorization') !== `Bearer ${buildBearerAuth(credentialId, secret)}`)
    return json({error: 'Invalid credential'}, 401)
  if (url.pathname === '/vault/api/vault' && req.method === 'GET') {
    reads++
    if (Number(url.searchParams.get('knownVersion')) === version) return json({unchanged: true})
    return json({
      version,
      encryptedData: b64url.encode(await encrypt(await serializeState(state), dek)),
      credentials: [
        {
          kind: 'secret',
          credentialId,
          wrappedDEK: b64url.encode(await encrypt(dek, corruptDEK ? new Uint8Array(32).fill(99) : secret)),
        },
      ],
    })
  }
  if (url.pathname === '/vault/api/vault' && req.method === 'POST') {
    writes++
    const body = await req.json()
    if (conflicts > 0) {
      conflicts--
      version++
      return json({error: 'remote vault write conflict'}, 409)
    }
    if (body.version !== version) return json({error: 'remote vault write conflict'}, 409)
    state = await deserializeState(await decrypt(b64url.decode(body.encryptedData), dek))
    version++
    return json({success: true})
  }
  if (url.pathname.startsWith('/vault/api/credentials/secret/') && req.method === 'DELETE') return json({success: true})
  return json({error: 'Not found'}, 404)
}
