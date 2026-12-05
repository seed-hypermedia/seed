import {afterEach, expect, spyOn, test} from 'bun:test'
import {loadDocs} from '../load'
import {linkTarget} from '../ids'
import {openSite} from '../open-site'

const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const d = `hm://${uid}/i/mobile-every-seed-address`
const v = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const v2 = 'bafyreidvpdmrexn2bhhuyys2ha4qtmfmvk75dqyw3r2mzvevnealg44vre'
const server = 'https://consumer.test'
const doc = (version: string) => ({
  type: 'document',
  document: {version, metadata: {name: version}, content: [], authors: []},
})
let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())

function transport(resource: (id: string) => unknown) {
  const reads: string[] = [],
    configs: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config') {
      configs.push(url.origin)
      return Response.json({registeredAccountUid: uid})
    }
    if (url.pathname === '/api/Resource') {
      const id = url.searchParams.get('id')!
      reads.push(id)
      return Response.json({json: resource(id)})
    }
    return Response.json({json: {results: []}})
  })
  return {reads, configs}
}

test('a pin loads the packed heads; latest-with-citation loads latest. Share takes the requested URL, not the lookup ID', async () => {
  const heads = `${v2}.${v}`
  const gateway = `https://GATEWAY.test:443/hm/${uid}/i/mobile-every-seed-address`
  const {reads} = transport((id) => doc(id.includes('?v=') ? `${v}.${v2}` : v2))
  const urls = [`${gateway}?%76=${heads}&q=a%2Bb&q=a+b`, `${d}?v=${v}&l`, d]
  const refs = urls.map((url) => decodeURIComponent(linkTarget(url, server).slice(3)))
  const pages = await loadDocs(server, refs)
  expect(reads).toEqual([`${d}?v=${heads}`, d, d])
  expect(pages.map((p) => p.error)).toEqual(['', '', ''])
  expect(pages.map((p) => p.title)).toEqual([`${v}.${v2}`, v2, v2])
  expect(pages.map((p) => p.ref)).toEqual(refs)
  // DocScreen.shareDoc supplies page.shareUrl to the host; never resurrect a URL from returned metadata.
  expect(pages.map((p) => p.shareUrl)).toEqual(urls)
  expect(pages.map((p) => p.shareAsUrl)).toEqual([true, false, false])
})

test('Retry compares CID identity across heads and encodings without changing the address for Share', async () => {
  const alt = 'zdpuB3EqYVZAsZsYX5XywjfhMeHSs1FoJgYJtywiQ4EvozfaU' // v in base58btc
  const pin = `${d}?v=${alt}.${v2}`
  const raw = `${pin}&tag=a%2fb`
  const versions = ['', 'not-a-cid', v, `${v}.${v}`, `${v2}.${v}`]
  const {reads} = transport(() => doc(versions.shift()!))
  for (let i = 0; i < 5; i++) {
    const [page] = await loadDocs(server, [raw])
    expect(page!.shareUrl).toBe(raw)
    if (i < 4) expect(page!.error).toContain('requested document version')
    else expect(page).toMatchObject({title: `${v2}.${v}`, error: ''})
  }
  expect(reads).toEqual(Array(5).fill(pin))
})

test('failed pins retry the same requested address, never a redirect, home or latest body', async () => {
  const responses = [
    {type: 'not-found'},
    {type: 'redirect', redirectTarget: `hm://${uid}/new`},
    doc(v2),
    {type: 'document', document: {...doc(v).document, account: uid, path: ''}},
    doc(v),
  ]
  const {reads, configs} = transport(() => responses.shift())
  const url = `${d}?v=${v}`
  const ref = encodeURIComponent(url) // also accepted at the OS protocol boundary
  for (let i = 0; i < 5; i++) {
    const [page] = await loadDocs(server, [ref])
    expect(page!.ref).toBe(ref)
    expect(page!.shareUrl).toBe(url)
    if (i < 4) {
      expect(page!.error).not.toBe('')
      expect([page!.uid, page!.title, page!.blocks]).toEqual(['', '', []])
    } else expect(page!.title).toBe(v)
  }
  expect(reads).toEqual([url, url, url, url, url])
  expect(configs).toEqual([])
})

test('a TSID-shaped slug is resolved by resource type, not spelling', async () => {
  const raw = `hm://${uid}/z6KmsxQDfzDCeW?v=${v}`
  const responses = [{type: 'comment'}, {type: 'contact'}, doc(v)]
  const {reads} = transport(() => responses.shift())
  for (const type of ['comment', 'contact']) {
    const [page] = await loadDocs(server, [raw])
    expect(page).toMatchObject({shareUrl: raw, error: expect.stringContaining(type), title: '', blocks: []})
  }
  const [page] = await loadDocs(server, [raw])
  expect(page).toMatchObject({shareUrl: raw, error: '', title: v})
  expect(reads).toEqual([raw, raw, raw])
})

test('a pin follows a republish chain, verifies the final version and stays at the mirror', async () => {
  const mirror = `hm://${uid}/mirror`
  const hop = `hm://${uid}/hop`
  const raw = `${mirror}?v=${v}`
  let returnedVersion = v2
  const {reads} = transport((id) => {
    const dest = id === raw ? hop : id === `${hop}?v=${v}` ? d : null
    return dest ? {type: 'redirect', republish: true, redirectTarget: {id: dest}} : doc(returnedVersion)
  })
  const [failed] = await loadDocs(server, [raw])
  expect(failed).toMatchObject({title: '', shareUrl: raw, error: expect.stringContaining('version')})
  returnedVersion = v
  const [page] = await loadDocs(server, [raw])
  expect(page).toMatchObject({error: '', title: v, path: 'mirror', shareUrl: raw})
  const pins = [raw, `${hop}?v=${v}`, `${d}?v=${v}`]
  expect(reads).toEqual([...pins, ...pins])
})

test('focus, records and views remain exact shareable addresses, never a substituted document', async () => {
  const {reads} = transport(() => doc(v))
  for (const url of [
    `${d}#Qrxw_QGI`,
    `${d}?v=${v}#Qrxw_QGI[0:6]`,
    `${d}?v=${v}&l#Qrxw_QGI+`,
    `${d}/:comments/${uid}/z6KmsxQDfzDCeW?v=${v}`,
    `${d}?panel=discussions/Qrxw_QGI`,
    `${d}/:profile`,
    `${d}/:future`,
    `https://qualifier.test/hm/${uid}/:future`,
  ]) {
    expect(openSite(url)).toEqual({url, error: ''})
    const href = linkTarget(url, server)
    expect(href.startsWith('/d/')).toBe(true)
    const ref = decodeURIComponent(href.slice(3))
    const [page] = await loadDocs(server, [ref])
    expect(page).toMatchObject({ref, shareUrl: url, uid: '', title: '', blocks: [], children: []})
    expect(page!.error).toMatch(/cannot/)
  }
  expect(reads).toEqual([])
})

test('bare host submissions retain spelling; legacy plain refs still share gateway URLs', async () => {
  const {reads, configs} = transport(() => doc(v))
  const raw = `bare-consumer.test/i/mobile-every-seed-address?v=${v}`
  const {url: route} = openSite(raw)
  const [site, plain] = await loadDocs(server, [route, `${uid}/i/mobile-every-seed-address`])
  expect(site).toMatchObject({shareUrl: raw, shareAsUrl: false, server: 'https://bare-consumer.test', title: v})
  expect(plain).toMatchObject({
    shareUrl: `${server}/hm/${uid}/i/mobile-every-seed-address`,
    shareAsUrl: true,
    server,
    title: v,
  })
  expect(configs).toEqual(['https://bare-consumer.test'])
  expect(reads).toEqual([d, `${d}?v=${v}`])
})

test('Share keeps literal spelling when the native URL item would need to encode an address component', async () => {
  transport(() => doc(v))
  const base = `/hm/${uid}/`
  for (const [address, shareAsUrl] of [
    [`https://reader.test${base}x#b[0:6]`, false],
    [`https://reader.test${base}x#b%5b0%3a6%5D`, true],
    [`https://reader.test${base}café?x=a+b`, false],
    [`https://reader.test${base}caf%C3%A9?q=[a]`, false],
    [`https://bücher.test${base}x`, false],
    [`http://[::1]:8080${base}caf%C3%A9?q=%5ba%5D`, true],
  ] as const) {
    const [page] = await loadDocs(server, [address])
    expect(page).toMatchObject({shareUrl: address, shareAsUrl})
  }
})
