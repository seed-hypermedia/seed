import {describe, expect, test, spyOn} from 'bun:test'
import * as dns from 'node:dns/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import * as events from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as assets from './publication-assets'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'

const CID = 'bafkreihz3ude43b6lilnvunejpnkr4d7sbjwrldflbfffkcg637l7uppbu'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const image = (url: string): assets.PublicationAsset => ({url, kind: 'Image'})
const good = async () => ({status: 206, contentType: 'image/png', sample: PNG})
const node = (url: string, children: HMBlockNode[] = []) =>
  ({block: {id: 'image', type: 'Image', link: url, attributes: {}}, children}) as HMBlockNode

describe('publication asset collection and validation', () => {
  test('does not silently omit a media block with no URL', () => {
    expect(() => assets.collectPublicationAssets([node('')])).toThrow('no asset URL')
    expect(() => assets.collectPublicationAssets([node('   ')])).toThrow('no asset URL')
  })
  test('uses parsed nested block URLs and metadata, deduplicates, ignores paragraph links', () => {
    expect(
      assets.collectPublicationAssets([node('https://one', [node('https://two')]), node('https://one')], {
        icon: 'https://three',
        cover: 'https://two',
      }),
    ).toEqual([image('https://one'), image('https://two'), image('https://three')])
  })
  test('checks the exact HTTP URL even when its CID works at the base endpoint', async () => {
    // A controlled fixture models a broken literal URL on our own server; the
    // base CID endpoint still responds successfully and must not mask the error.
    const failingURL = `https://hyper.media/ipfs/${CID}?fixture=unavailable`
    const urls: string[] = []
    const probe = async (url: string) => {
      urls.push(url)
      return url === failingURL ? {...(await good()), status: 429} : good()
    }
    await expect(
      assets.checkPublicationAssets([image(failingURL)], {gateway: 'https://hyper.media', probe}),
    ).rejects.toThrow('HTTP 429')
    expect(urls).toEqual([failingURL])
    expect(
      await assets.checkPublicationAssets([image(`https://hyper.media/ipfs/${CID}`)], {
        gateway: 'https://hyper.media',
        probe,
      }),
    ).toMatchObject([{status: 'checked', bytes: PNG.length}])
  })
  test('requires content type AND signature, rejects empty bodies', async () => {
    for (const probe of [
      async () => ({...(await good()), contentType: 'text/html'}),
      async () => ({...(await good()), sample: Buffer.from('<html>not image</html>')}),
      async () => ({...(await good()), sample: new Uint8Array()}),
    ])
      await expect(
        assets.checkPublicationAssets([image('https://example.com/a')], {gateway: 'https://hyper.media', probe}),
      ).rejects.toThrow()
  })
  test('accepts supported image/video signatures and arbitrary nonempty file bodies', async () => {
    for (const [kind, type, sample] of [
      ['Image', 'image/jpeg', Buffer.from('ffd8ff', 'hex')],
      ['Image', 'image/gif', Buffer.from('GIF89a')],
      [
        'Image',
        'image/svg+xml',
        Buffer.from(
          '<?xml version="1.0"?><!--first--><!--second--><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg>',
        ),
      ],
      ['Image', 'image/svg+xml', Buffer.from('<!DOCTYPE svg [<!ENTITY title "example">]><svg>')],
      ['Image', 'image/svg+xml', Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">')],
      ['Video', 'video/mp4', Buffer.from('000000186674797069736f6d', 'hex')],
      ['File', 'text/plain', Buffer.from('report')],
    ] as const)
      expect(
        await assets.checkPublicationAssets([{url: 'https://example.com/a', kind}], {
          gateway: 'https://hyper.media',
          probe: async () => ({status: 200, contentType: type, sample}),
        }),
      ).toMatchObject([{status: 'checked'}])
  })
  test('deduplicates requests but validates each media use', async () => {
    let calls = 0
    await expect(
      assets.checkPublicationAssets([{url: 'https://example.com/a', kind: 'File'}, image('https://example.com/a')], {
        gateway: 'https://hyper.media',
        probe: async () => {
          calls++
          return {...(await good()), contentType: 'text/plain'}
        },
      }),
    ).rejects.toThrow('Expected image')
    expect(calls).toBe(1)
  })
  test('staged IPFS roots defer availability; remote IPFS uses the explicit serving gateway', async () => {
    let calls = 0
    const probe = async (url: string) => {
      calls++
      expect(url).toBe(`https://hyper.media/ipfs/${CID}`)
      return good()
    }
    expect(
      await assets.checkPublicationAssets([image(`ipfs://${CID}`)], {
        gateway: 'https://hyper.media',
        deferIpfs: true,
        probe,
      }),
    ).toMatchObject([{status: 'pending-publication'}])
    expect(calls).toBe(0)
    await assets.checkPublicationAssets([image(`ipfs://${CID}`)], {gateway: 'https://hyper.media', probe})
    expect(calls).toBe(1)
  })
  test('limits URL count, simultaneous requests, and elapsed time', async () => {
    const many = Array.from({length: 64}, (_, i) => image(`https://example.com/${i}`))
    let active = 0,
      peak = 0,
      calls = 0
    const probe = async () => {
      calls++
      peak = Math.max(peak, ++active)
      await Bun.sleep(1)
      active--
      return good()
    }
    await assets.checkPublicationAssets(many, {gateway: 'https://hyper.media', probe})
    expect(calls).toBe(64)
    expect(peak).toBe(4)
    await expect(
      assets.checkPublicationAssets([...many, image('https://example.com/extra')], {
        gateway: 'https://hyper.media',
        probe,
      }),
    ).rejects.toThrow('64')
    const stalled: typeof assets.probePublicAsset = async (_url, signal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}))
    await expect(
      assets.checkPublicationAssets([image('https://example.com')], {
        gateway: 'https://hyper.media',
        probe: stalled,
        timeoutMs: 10,
      }),
    ).rejects.toThrow('deadline')
  })
})

describe('public-only pinned transport', () => {
  test('rejects private, mapped, transition and reserved addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '172.16.1.2',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::ffff:127.0.0.1',
      'fc00::1',
      'fe80::1',
      '2002:7f00:1::',
      '2001:db8::1',
      '3fff::1',
    ])
      expect(assets.isPublicAssetAddress(address)).toBe(false)
    for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888'])
      expect(assets.isPublicAssetAddress(address)).toBe(true)
  })
  test('refuses forbidden schemes, credentials, ports and private literals before connecting', async () => {
    for (const url of [
      'file:///etc/passwd',
      'http://127.0.0.1',
      'http://[::1]',
      'https://user:pass@example.com',
      'https://example.com:8443',
    ])
      await expect(assets.probePublicAsset(url, AbortSignal.timeout(1000))).rejects.toThrow()
  })
  test('rejects mixed DNS and connects to the checked address; redirect to private is not fetched', async () => {
    const lookup = spyOn(dns, 'lookup').mockResolvedValue([
      {address: '1.1.1.1', family: 4},
      {address: '127.0.0.1', family: 4},
    ] as never)
    const get = spyOn(https, 'get')
    try {
      await expect(assets.probePublicAsset('https://example.com/a', AbortSignal.timeout(1000))).rejects.toThrow(
        'not public',
      )
      expect(get).not.toHaveBeenCalled()
      lookup.mockResolvedValue([
        {address: '2606:4700:4700::1111', family: 6},
        {address: '1.1.1.1', family: 4},
      ] as never)
      get.mockImplementation(((url: URL, options: any, receive: any) => {
        expect(url.href).toBe('https://1.1.1.1/a')
        expect(options.agent).toBe(false)
        expect(options.servername).toBe('example.com')
        expect(options.headers.Host).toBe('example.com')
        const request = new events.EventEmitter()
        queueMicrotask(() => receive({statusCode: 302, headers: {location: 'http://127.0.0.1/secret'}, destroy() {}}))
        return request
      }) as never)
      await expect(assets.probePublicAsset('https://example.com/a', AbortSignal.timeout(1000))).rejects.toThrow(
        'not public',
      )
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      lookup.mockRestore()
      get.mockRestore()
    }
  })
  test('falls back to the next checked address when one does not answer', async () => {
    const lookup = spyOn(dns, 'lookup').mockResolvedValue([
      {address: '2606:4700:4700::1111', family: 6},
      {address: '1.1.1.1', family: 4},
    ] as never)
    const tried: string[] = []
    const get = spyOn(https, 'get').mockImplementation(((url: URL, _options: any, receive: any) => {
      tried.push(url.hostname)
      const request = new events.EventEmitter()
      queueMicrotask(() =>
        tried.length === 1
          ? request.emit('error', new Error('unreachable'))
          : receive({statusCode: 404, headers: {}, destroy() {}}),
      )
      return request
    }) as never)
    try {
      expect((await assets.probePublicAsset('https://example.com/a', AbortSignal.timeout(1000))).status).toBe(404)
      expect(tried).toEqual(['1.1.1.1', '[2606:4700:4700::1111]'])
    } finally {
      lookup.mockRestore()
      get.mockRestore()
    }
  })
  // Mocked requests cannot see which name the TLS handshake uses, so this one is real. Only the port and the trusted
  // certificate are changed on the way to a local server.
  test('verifies the certificate against the original host, not the pinned address', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asset-tls-'))
    const files = {key: join(dir, 'key.pem'), cert: join(dir, 'cert.pem')}
    execFileSync(
      'openssl',
      // prettier-ignore
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=example.com',
        '-addext', 'subjectAltName=DNS:example.com', '-keyout', files.key, '-out', files.cert],
      {stdio: 'ignore'},
    )
    const cert = readFileSync(files.cert, 'utf8')
    const hosts: (string | null)[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: {key: readFileSync(files.key, 'utf8'), cert},
      fetch: (request) => {
        hosts.push(request.headers.get('host'))
        return new Response(PNG, {headers: {'content-type': 'image/png'}})
      },
    })
    const lookup = spyOn(dns, 'lookup').mockResolvedValue([{address: '1.1.1.1', family: 4}] as never)
    const realGet = https.get
    const get = spyOn(https, 'get').mockImplementation(((url: URL, options: any, receive: any) => {
      const local = new URL(url)
      if (local.hostname === '1.1.1.1') local.hostname = '127.0.0.1'
      local.port = String(server.port)
      return realGet(local, {...options, ca: cert}, receive)
    }) as never)
    try {
      const probe = await assets.probePublicAsset('https://example.com/a', AbortSignal.timeout(5000))
      expect(probe).toMatchObject({status: 200, contentType: 'image/png'})
      expect(hosts).toEqual(['example.com'])
      await expect(assets.probePublicAsset('https://other.example/a', AbortSignal.timeout(5000))).rejects.toThrow()
      expect(hosts).toHaveLength(1)
    } finally {
      get.mockRestore()
      lookup.mockRestore()
      server.stop(true)
      rmSync(dir, {recursive: true, force: true})
    }
  })
  test('caps actual response retention even when server ignores Range', async () => {
    const get = spyOn(http, 'get').mockImplementation(((_url: URL, options: any, receive: any) => {
      expect(options.headers.Range).toBe('bytes=0-1023')
      const response = Object.assign(new events.EventEmitter(), {
        statusCode: 200,
        headers: {'content-type': 'image/png'},
        destroy() {},
      })
      queueMicrotask(() => {
        receive(response)
        response.emit('data', Buffer.alloc(65536, 1))
        response.emit('end')
      })
      return new events.EventEmitter()
    }) as never)
    try {
      expect((await assets.probePublicAsset('http://1.1.1.1/a', AbortSignal.timeout(1000))).sample.length).toBe(1024)
    } finally {
      get.mockRestore()
    }
  })
})
