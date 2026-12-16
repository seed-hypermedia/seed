import {beforeEach, describe, expect, test} from 'bun:test'
import {pokeSpaceSync, resetSpaceSync, resolveCapabilitySynced} from '@/space-sync'

const SPACE = 'z6MkSpace'
const AGENT = 'z6MkAgent'

/** A node that learns the agent's grant once it has been asked to discover the space `after` times. */
function node(after: number) {
  const calls = {discover: 0, list: 0}
  const client = {
    request: async (key: string, input: unknown) => {
      if (key === 'DiscoveryStatus') {
        expect(input).toEqual({uid: SPACE, path: [], latest: true})
        calls.discover += 1
        return {state: 'pending'}
      }
      if (key === 'ListCapabilities') {
        calls.list += 1
        const capabilities =
          calls.discover >= after ? [{id: 'bafyGrant', delegate: AGENT, role: 'WRITER', path: '', account: SPACE}] : []
        return {capabilities}
      }
      throw new Error(`unexpected request ${key}`)
    },
  } as never
  return {client, calls}
}

/** A clock that only moves when the code under test sleeps. */
function clock() {
  let at = 1_000_000
  return {now: () => at, sleep: async (ms: number) => void (at += ms), advance: (ms: number) => void (at += ms)}
}

beforeEach(() => resetSpaceSync())

describe('resolveCapabilitySynced', () => {
  test('returns a grant the node already holds without asking the network', async () => {
    const {client, calls} = node(0)
    expect(await resolveCapabilitySynced(client, SPACE, AGENT, '/heron', {...clock(), timeoutMs: 12_000})).toBe(
      'bafyGrant',
    )
    expect(calls.discover).toBe(0)
  })

  test('a signer writing its own space needs no grant and no discovery', async () => {
    const {client, calls} = node(99)
    expect(await resolveCapabilitySynced(client, SPACE, SPACE, '/x', {...clock(), timeoutMs: 12_000})).toBeUndefined()
    expect(calls.discover).toBe(0)
  })

  test('a grant published through another node is found by asking the network for the space', async () => {
    const {client, calls} = node(1)
    const time = clock()
    const started = time.now()
    expect(await resolveCapabilitySynced(client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})).toBe(
      'bafyGrant',
    )
    expect(calls.discover).toBe(1)
    expect(time.now() - started).toBeLessThan(2_000)
  })

  test('a signer with no grant waits once, then is refused at once while the miss is fresh', async () => {
    const {client, calls} = node(Infinity)
    const time = clock()
    const started = time.now()
    expect(await resolveCapabilitySynced(client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})).toBeUndefined()
    expect(time.now() - started).toBeGreaterThanOrEqual(10_000)
    expect(time.now() - started).toBeLessThanOrEqual(12_000)

    const again = time.now()
    expect(await resolveCapabilitySynced(client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})).toBeUndefined()
    expect(time.now()).toBe(again)

    // Once the miss is stale the next write waits for the network again, and finds a late grant.
    time.advance(61_000)
    const late = node(1)
    expect(await resolveCapabilitySynced(late.client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})).toBe(
      'bafyGrant',
    )
    expect(calls.discover).toBeGreaterThan(0)
  })

  test('a grant that arrives during a fresh miss is still used', async () => {
    const missing = node(Infinity)
    const time = clock()
    await resolveCapabilitySynced(missing.client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})
    const arrived = node(0)
    expect(await resolveCapabilitySynced(arrived.client, SPACE, AGENT, '/heron', {...time, timeoutMs: 12_000})).toBe(
      'bafyGrant',
    )
  })
})

describe('pokeSpaceSync', () => {
  test('asks at most once per interval for one space, and survives a node that cannot be asked', async () => {
    let asked = 0
    const client = {
      request: async () => {
        asked += 1
        throw new Error('node unreachable')
      },
    } as never
    const time = clock()
    pokeSpaceSync(client, SPACE, time)
    pokeSpaceSync(client, SPACE, time)
    expect(asked).toBe(1)
    time.advance(5_000)
    pokeSpaceSync(client, SPACE, time)
    expect(asked).toBe(2)
    await Promise.resolve()
  })
})
