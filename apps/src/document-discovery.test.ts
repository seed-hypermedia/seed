import {beforeEach, describe, expect, test} from 'bun:test'
import {unpackHmId} from '@seed-hypermedia/client/hm-types'
import {
  DISCOVERY_TIMEOUT_MS,
  describeMissingDocument,
  discoverDocument,
  discoverMissingDocument,
  resetDocumentDiscovery,
} from '@/document-discovery'

const DOC = unpackHmId('hm://z6MkSpace/notes/plan')!

/** A node whose search answers `states` in order, repeating the last one. */
function node(states: Array<'pending' | 'found' | 'failed' | 'down'>) {
  const inputs: unknown[] = []
  const client = {
    request: async (key: string, input: unknown) => {
      expect(key).toBe('DiscoveryStatus')
      inputs.push(input)
      const state = states[Math.min(inputs.length, states.length) - 1]
      if (state === 'down') throw new Error('node unreachable')
      return {state}
    },
  } as never
  return {client, inputs}
}

/** A clock that only moves when the code under test sleeps. */
function clock() {
  let at = 1_000_000
  return {now: () => at, sleep: async (ms: number) => void (at += ms), advance: (ms: number) => void (at += ms)}
}

beforeEach(() => resetDocumentDiscovery())

describe('discoverDocument', () => {
  test('polls the node until the document arrives', async () => {
    const {client, inputs} = node(['pending', 'pending', 'found'])
    expect(await discoverDocument(client, DOC, DISCOVERY_TIMEOUT_MS, clock())).toBe('found')
    expect(inputs).toEqual(Array(3).fill({uid: 'z6MkSpace', path: ['notes', 'plan'], latest: true}))
  })

  test('searches for the version an address pins', async () => {
    const {client, inputs} = node(['found'])
    await discoverDocument(client, {...DOC, version: 'bafyVersion', latest: false}, DISCOVERY_TIMEOUT_MS, clock())
    expect(inputs).toEqual([{uid: 'z6MkSpace', path: ['notes', 'plan'], version: 'bafyVersion', latest: false}])
  })

  test('reports a search the network did not answer, one that outlasts the wait, and a node it cannot ask', async () => {
    expect(await discoverDocument(node(['pending', 'failed']).client, DOC, DISCOVERY_TIMEOUT_MS, clock())).toBe(
      'failed',
    )
    const slow = node(['pending'])
    expect(await discoverDocument(slow.client, DOC, 6_000, clock())).toBe('pending')
    expect(slow.inputs.length).toBe(5)
    expect(await discoverDocument(node(['down']).client, DOC, DISCOVERY_TIMEOUT_MS, clock())).toBe('unavailable')
  })
})

describe('discoverMissingDocument', () => {
  test('waits once for a document nobody has, then answers at once for a minute', async () => {
    const time = clock()
    const {client, inputs} = node(['pending', 'pending', 'failed', 'pending'])
    expect(await discoverMissingDocument(client, DOC, DISCOVERY_TIMEOUT_MS, time)).toBe('failed')
    expect(inputs.length).toBe(3)

    // Asked again straight away: the node is poked once more, the caller is not held, and the
    // search that just ended is still the answer.
    const before = time.now()
    expect(await discoverMissingDocument(client, DOC, DISCOVERY_TIMEOUT_MS, time)).toBe('failed')
    expect(inputs.length).toBe(4)
    expect(time.now()).toBe(before)

    // After a minute the miss is no longer trusted and the caller waits for a search again.
    time.advance(61_000)
    expect(await discoverMissingDocument(client, DOC, 3_000, time)).toBe('pending')
    expect(time.now()).toBeGreaterThan(before + 61_000)
  })

  test('a remembered miss does not hide a document that has since arrived', async () => {
    const time = clock()
    const {client} = node(['failed', 'found'])
    expect(await discoverMissingDocument(client, DOC, DISCOVERY_TIMEOUT_MS, time)).toBe('failed')
    expect(await discoverMissingDocument(client, DOC, DISCOVERY_TIMEOUT_MS, time)).toBe('found')
  })
})

describe('describeMissingDocument', () => {
  test('never says the document does not exist', () => {
    for (const outcome of ['failed', 'pending', 'unavailable'] as const) {
      const notice = describeMissingDocument('hm://z6MkSpace/notes/plan', 'https://site.example', outcome)
      expect(notice).toContain('https://site.example does not hold hm://z6MkSpace/notes/plan')
      expect(notice).toContain('It may still exist on a node this server cannot reach')
    }
  })
})
