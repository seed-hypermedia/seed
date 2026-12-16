import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {resolveCanonicalAgentServerUrl} from '../agents/client'
import {canonicalizeKnownAgentServerUrls} from '../agents/models'
import {setAgentsPlatform, type AgentsPlatform} from '../agents/platform'

/**
 * One app environment answers at several URLs: its gateway path, its own host name, an older host
 * name. The app remembers a server under the one URL the server itself names (`publicUrl` in its
 * health), and only when the server answering there is the same one (`serverId`).
 */

const GATEWAY = 'https://site.example/hm/api/apps'
const HOST = 'https://apps.example.com/hm/api/apps'
const OLD_HOST = 'https://old.example.com'
const OTHER = 'https://other.example/hm/api/apps'

type Health = {serverId?: string; publicUrl?: string | null} | 'down' | 'page'

/** Health per health-endpoint URL; anything unlisted fails to connect. */
function serveHealth(servers: Record<string, Health>) {
  const asked: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      asked.push(url)
      const health = servers[url]
      if (!health || health === 'down') throw new TypeError('fetch failed')
      if (health === 'page') return new Response('<html></html>', {headers: {'content-type': 'text/html'}})
      return new Response(JSON.stringify({status: 'ok', ...health}), {headers: {'content-type': 'application/json'}})
    }),
  )
  return asked
}

function registerSettings(initial: Record<string, unknown>, defaultServerUrl: string | null = null) {
  const settings = new Map(Object.entries(initial))
  setAgentsPlatform({
    defaultServerUrl: () => defaultServerUrl,
    getSigner: vi.fn(),
    getSetting: async (key: string) => settings.get(key),
    setSetting: async (key: string, value: unknown) => void settings.set(key, value),
    useAccountUid: () => null,
    useNavigate: () => vi.fn(),
    useOpenUrl: () => vi.fn(),
    CommentEditor: () => null,
  } as AgentsPlatform)
  return settings
}

const PROD = {serverId: 'server-1', publicUrl: GATEWAY}

describe('resolveCanonicalAgentServerUrl', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('takes the URL the server names when the same server answers there', async () => {
    serveHealth({[`${HOST}/health`]: PROD, [`${GATEWAY}/health`]: PROD})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(GATEWAY)
  })

  it('reads a legacy origin on its legacy health path', async () => {
    const asked = serveHealth({[`${OLD_HOST}/agents/api/health`]: PROD, [`${GATEWAY}/health`]: PROD})
    expect(await resolveCanonicalAgentServerUrl(`${OLD_HOST}/`)).toBe(GATEWAY)
    expect(asked).toEqual([`${OLD_HOST}/agents/api/health`, `${GATEWAY}/health`])
  })

  it('asks once when the server is already known by the URL it names', async () => {
    const asked = serveHealth({[`${GATEWAY}/health`]: PROD})
    expect(await resolveCanonicalAgentServerUrl(GATEWAY)).toBe(GATEWAY)
    expect(asked).toHaveLength(1)
  })

  it('keeps the URL when another server answers at the named one', async () => {
    serveHealth({
      [`${HOST}/health`]: {serverId: 'server-1', publicUrl: OTHER},
      [`${OTHER}/health`]: {serverId: 'server-2', publicUrl: OTHER},
    })
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
  })

  it('keeps the URL when the named one does not answer as an app environment', async () => {
    serveHealth({[`${HOST}/health`]: PROD, [`${GATEWAY}/health`]: 'page'})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
    serveHealth({[`${HOST}/health`]: PROD})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
  })

  it('keeps the URL of a server that names none, has no id, or is down', async () => {
    serveHealth({[`${HOST}/health`]: {serverId: 'server-1', publicUrl: null}})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
    serveHealth({[`${HOST}/health`]: {publicUrl: GATEWAY}, [`${GATEWAY}/health`]: {publicUrl: GATEWAY}})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
    serveHealth({})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
  })

  it('never trades https for http, or takes a URL with credentials', async () => {
    const plain = 'http://site.example/hm/api/apps'
    serveHealth({
      [`${HOST}/health`]: {serverId: 'server-1', publicUrl: plain},
      [`${plain}/health`]: {serverId: 'server-1', publicUrl: plain},
    })
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
    const asked = serveHealth({[`${HOST}/health`]: {serverId: 'server-1', publicUrl: 'https://me:secret@site.example'}})
    expect(await resolveCanonicalAgentServerUrl(HOST)).toBe(HOST)
    expect(asked).toHaveLength(1)
  })
})

describe('canonicalizeKnownAgentServerUrls', () => {
  beforeEach(() => {
    serveHealth({
      [`${HOST}/health`]: PROD,
      [`${OLD_HOST}/agents/api/health`]: PROD,
      [`${GATEWAY}/health`]: PROD,
      [`${OTHER}/health`]: {serverId: 'server-2', publicUrl: OTHER},
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('remembers one URL for a server remembered under two', async () => {
    const settings = registerSettings({'agent-server-urls': [OLD_HOST, HOST, OTHER], 'agent-server-url': HOST})
    expect(await canonicalizeKnownAgentServerUrls()).toBe(true)
    expect(settings.get('agent-server-urls')).toEqual([GATEWAY, OTHER])
    expect(settings.get('agent-server-url')).toBe(GATEWAY)
    // Nothing left to do the second time.
    expect(await canonicalizeKnownAgentServerUrls()).toBe(false)
  })

  it('leaves a memory that is already one URL per server alone', async () => {
    const settings = registerSettings({'agent-server-urls': [GATEWAY, OTHER], 'agent-server-url': OTHER})
    const setSetting = vi.spyOn(settings, 'set')
    expect(await canonicalizeKnownAgentServerUrls()).toBe(false)
    expect(setSetting).not.toHaveBeenCalled()
  })

  it('keeps a server that does not answer', async () => {
    const down = 'https://down.example/hm/api/apps'
    const settings = registerSettings({'agent-server-urls': [down, HOST]})
    expect(await canonicalizeKnownAgentServerUrls()).toBe(true)
    expect(settings.get('agent-server-urls')).toEqual([down, GATEWAY])
  })

  it('does not store a list for an app that only has the built-in default', async () => {
    const settings = registerSettings({}, GATEWAY)
    expect(await canonicalizeKnownAgentServerUrls()).toBe(false)
    expect(settings.has('agent-server-urls')).toBe(false)
  })

  it('respects an emptied memory', async () => {
    const settings = registerSettings({'agent-server-urls': []}, GATEWAY)
    expect(await canonicalizeKnownAgentServerUrls()).toBe(false)
    expect(settings.get('agent-server-urls')).toEqual([])
  })
})
