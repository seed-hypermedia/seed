import {expect, test} from 'bun:test'
import {handle} from './routes'

test('opt-in local reading mode serves synthetic notify documents and never falls through to the network', async () => {
  const original = process.env.EXACT_LOCAL_READ
  const fetch = globalThis.fetch
  let calls = 0
  process.env.EXACT_LOCAL_READ = '1'
  globalThis.fetch = (() => {
    calls++
    throw new Error('Network forbidden in this test')
  }) as typeof fetch
  try {
    const response = await handle(
      new Request('http://127.0.0.1:4790/api/Resource?id=hm%3A%2F%2Fz6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      json: {
        type: 'document',
        document: {metadata: {name: 'Hypermedia'}, content: [{block: {text: 'Welcome to Hypermedia.'}}]},
      },
    })
    const missing = await handle(new Request('http://127.0.0.1:4790/api/Resource?id=hm://unavailable'))
    expect(await missing.json()).toEqual({json: {type: 'not-found'}})
    expect((await handle(new Request('http://127.0.0.1:4790/api/Unknown'))).status).toBe(404)
    expect(
      (await handle(new Request('http://127.0.0.1:4790/api/PublishBlobs', {method: 'POST', body: 'synthetic'}))).status,
    ).toBe(404)
    expect((await handle(new Request('http://127.0.0.1:4790/hm/unknown'))).status).toBe(404)
    expect(calls).toBe(0)
  } finally {
    globalThis.fetch = fetch
    if (original === undefined) delete process.env.EXACT_LOCAL_READ
    else process.env.EXACT_LOCAL_READ = original
  }
})

test('local Activity document fixture includes every API required by the reader loader', async () => {
  const {loadDoc} = await import('../../src/read/load')
  const original = process.env.EXACT_LOCAL_READ
  process.env.EXACT_LOCAL_READ = '1'
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: handle})
  try {
    const page = await loadDoc(
      server.url.origin,
      server.url.origin + '/hm/z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB',
    )
    expect(page.error).toBe('')
    expect(page.title).toBe('Hypermedia')
    expect(page.blocks[0]?.md).toBe('Welcome to Hypermedia.')
    expect(page.children.length).toBe(21)
  } finally {
    server.stop(true)
    if (original === undefined) delete process.env.EXACT_LOCAL_READ
    else process.env.EXACT_LOCAL_READ = original
  }
})
