import {afterEach, beforeEach, expect, spyOn, test} from 'bun:test'
import {forget, loadDoc} from '../load'
import {openSite} from '../open-site'

const configured = 'https://hyper.media'
const dev = 'https://dev.hyper.media'
const other = 'https://other-reader.test'
const gateway = 'https://gateway.test'
const alias = 'https://content-alias.test'
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const aliasUid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const v = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const sourceId = `hm://${uid}/context-source`
const targetId = `hm://${uid}/context-caf%C3%A9/100%2520?v=${v}`
const raw = `hM://${uid}/context-caf%c3%a9/100%2520?%76=${v}&tag=a%2fb&tag=a+b`
const explicit = `https://GATEWAY.test:443/hm/${uid}/context-caf%c3%a9/100%2520?%76=${v}&tag=a%2fb`
const aliasLink = `hm://CONTENT-ALIAS.test/context-caf%c3%a9/100%2520?%76=${v}&tag=a%2fb`
const aliasId = targetId.replace(uid, aliasUid)
const normal = `hm://${uid}/context-latest?tag=a%2fb`
const paragraph = (id: string, link: string) => ({
  block: {id, type: 'Paragraph', text: 'Read', annotations: [{type: 'Link', starts: [0], ends: [4], link}]},
})
const content = [
  paragraph('pin', raw),
  paragraph('explicit', explicit),
  paragraph('alias', aliasLink),
  {block: {id: 'button', type: 'Button', text: 'Open pin', link: raw}},
  {block: {id: 'embed', type: 'Embed', link: normal}},
]

let fetchSpy: ReturnType<typeof spyOn>
beforeEach(() => {
  for (const origin of [configured, dev, other, gateway, alias]) forget(origin)
})
afterEach(() => fetchSpy?.mockRestore())

function transport({failDevOnce = false} = {}) {
  const reads: [string, string][] = []
  const configs: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config') {
      configs.push(url.origin)
      return Response.json({registeredAccountUid: aliasUid})
    }
    if (url.pathname !== '/api/Resource') return Response.json({json: {results: []}})
    const id = url.searchParams.get('id')!
    reads.push([url.origin, id])
    if (url.origin === dev && id === targetId && failDevOnce) {
      failDevOnce = false
      return Response.json({json: {type: 'not-found'}})
    }
    return Response.json({
      json: {
        type: 'document',
        document: {
          version: v,
          metadata: {name: url.origin},
          content: id === sourceId ? content : [],
          authors: [],
        },
      },
    })
  })
  return {reads, configs}
}

// Follow the destination emitted by the renderer, as `/d/:ref` does when tapped.
function tapRef(href: string): string {
  expect(href).toStartWith('/d/')
  return decodeURIComponent(href.slice(3))
}

async function source(origin: string) {
  const page = await loadDoc(configured, `${origin}/hm/${uid}/context-source`)
  expect(page).toMatchObject({server: origin, error: ''})
  const block = (id: string) => page.blocks.find((b) => b.id === id)!
  return {
    inline: (id: string) => tapRef(block(id).md.match(/^\[Read\]\((.*)\)$/)![1]!),
    card: (id: string) => tapRef(block(id).href),
  }
}

test('content tap and Retry keep the visible origin, historical Resource ID and original Share bytes', async () => {
  const {reads, configs} = transport({failDevOnce: true})
  const page = await source(dev)
  reads.length = 0
  const ref = page.inline('pin')
  const failed = await loadDoc(configured, ref)
  expect(reads).toEqual([[dev, targetId]])
  expect(failed).toMatchObject({ref, server: dev, shareUrl: raw, uid: '', blocks: []})
  expect(failed.error).not.toBe('')

  // The app Retry re-runs readDocs with the same stack ref and configured server.
  const retried = await loadDoc(configured, failed.ref)
  expect(reads).toEqual([
    [dev, targetId],
    [dev, targetId],
  ])
  expect(retried).toMatchObject({ref, server: dev, shareUrl: raw, title: dev, error: ''})
  expect(configs).toEqual([])
})

test('content markdown and card taps are isolated by origin; OS and Open site use the configured origin', async () => {
  const {reads, configs} = transport()
  const devPage = await source(dev)
  const otherPage = await source(other)
  reads.length = 0
  // Overlap the loads to exercise in-flight isolation as well as the cache on the second pass.
  const refs = [devPage.inline('pin'), otherPage.card('button')]
  const tapped = await Promise.all(refs.map((ref) => loadDoc(configured, ref)))
  expect(reads).toEqual([
    [dev, targetId],
    [other, targetId],
  ])
  expect(tapped.map((p) => [p.title, p.shareUrl])).toEqual([
    [dev, raw],
    [other, raw],
  ])
  expect(await loadDoc(configured, devPage.card('button'))).toBe(tapped[0])
  expect(await loadDoc(configured, otherPage.inline('pin'))).toBe(tapped[1])
  expect(reads).toHaveLength(2)
  expect(await loadDoc(configured, devPage.card('embed'))).toMatchObject({server: dev, shareUrl: normal, error: ''})
  expect(reads.at(-1)).toEqual([dev, `hm://${uid}/context-latest`])

  const os = await loadDoc(configured, encodeURIComponent(raw))
  const typed = await loadDoc(configured, openSite(raw).url)
  for (const page of [os, typed]) expect(page).toMatchObject({server: configured, shareUrl: raw, title: configured})
  expect(reads.slice(-2)).toEqual([
    [configured, targetId],
    [configured, targetId],
  ])
  expect(configs).toEqual([])
})

test('gateway and alias content URLs use their own origins, not the containing page', async () => {
  const {reads, configs} = transport()
  const page = await source(dev)
  reads.length = 0
  const direct = await loadDoc(configured, page.inline('explicit'))
  const named = await loadDoc(configured, page.inline('alias'))
  expect(reads).toEqual([
    [gateway, targetId],
    [alias, aliasId],
  ])
  expect(configs).toEqual([alias])
  expect(direct).toMatchObject({server: gateway, shareUrl: explicit, title: gateway, error: ''})
  expect(named).toMatchObject({server: alias, shareUrl: aliasLink, title: alias, error: ''})
})
