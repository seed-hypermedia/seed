// pkg:read — a thin read-only Seed API client: `GET {server}/api/{Key}?…` → superjson envelope `{json, meta}`.
import {decodeEnvelope} from './superjson'

export class SeedError extends Error {
  constructor(message: string) {
    super(message)
  }
}

const TIMEOUT = 15000

async function getJson(url: string): Promise<any> {
  let res: Response
  try {
    res = await fetch(url, {headers: {Accept: 'application/json'}, exactTimeout: TIMEOUT} as any)
  } catch (e: any) {
    throw new SeedError(`Couldn't reach the server.`)
  }
  if (!res.ok) throw new SeedError(`The server answered ${res.status}.`)
  try {
    return await res.json()
  } catch {
    throw new SeedError('The server sent something unreadable.')
  }
}

export function apiUrl(server: string, key: string, params: Record<string, unknown>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    q.set(k, typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v))
  }
  const qs = q.toString()
  return `${server.replace(/\/+$/, '')}/api/${key}${qs ? `?${qs}` : ''}`
}

export async function api(server: string, key: string, params: Record<string, unknown>): Promise<any> {
  const body = await getJson(apiUrl(server, key, params))
  try {
    return decodeEnvelope(body)
  } catch {
    throw new SeedError('The server sent something unreadable.')
  }
}

export async function siteConfig(server: string): Promise<{registeredAccountUid?: string}> {
  return getJson(`${server.replace(/\/+$/, '')}/hm/api/config`)
}
