import {expect, test} from 'bun:test'
import {parseSeedAddress, planSeedRead} from './address'
import {addressRouteOfRef, docHref, linkOfRef, linkTarget} from './ids'
import {openSite} from './open-site'

const d = 'hm://z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno/i/mobile-every-seed-address'
const v = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
for (const suffix of ['', '#Qrxw_QGI', `?v=${v}#Qrxw_QGI[0:6]`, `?v=${v}&l#Qrxw_QGI+`]) {
  test(`A1 round trip: ${suffix || 'latest'}`, () => {
    const url = d + suffix
    // Exercise the content-link boundary, not just the route encoder in isolation.
    const href = linkTarget(url, 'https://hyper.media')
    expect(href.startsWith('/d/')).toBe(true)
    const route = decodeURIComponent(href.slice(3))
    expect(addressRouteOfRef(route)).toEqual({link: url, contextOrigin: 'https://hyper.media'})
    expect(addressRouteOfRef(encodeURIComponent(route))).toEqual(addressRouteOfRef(route))
    expect(docHref(route)).toBe(href)
    expect(openSite(url)).toEqual({url, error: ''})
    const parsed = parseSeedAddress(linkOfRef(route))
    expect(parsed.kind).toBe('seed')
    const plan = planSeedRead(parsed)
    expect(plan.kind).toBe('read')
    if (plan.kind !== 'read') throw new Error('expected read')
    expect(plan.requested).toBe(url)
    expect(plan.address.target.path).toEqual(['i', 'mobile-every-seed-address'])
    expect(plan.address.target.version.kind).toBe(
      suffix.includes('&l') ? 'latest-with-citation' : suffix.includes('?v=') ? 'pinned' : 'latest',
    )
    expect(plan.address.fragment?.kind ?? null).toBe(
      suffix.includes('[0:6]') ? 'range' : suffix.endsWith('+') ? 'subtree' : suffix ? 'block' : null,
    )
  })
}

test('content routes preserve origin and every encoded path, query and fragment byte', () => {
  const uid = d.slice(5).split('/')[0]!
  for (const url of [
    `https://DEV.hyper.media:443/hm/${uid}/caf%C3%A9/100%2520?v=${v}&l&tag=a%2fb#Qrxw_QGI%5B0%3A6%5D`,
    `hm://dev.hyper.media/caf%C3%A9?v=${v}#Qrxw_QGI+`,
    `https://DEV.hyper.media:443/caf%C3%A9?v=${v}&l#Qrxw_QGI+`,
  ]) {
    const href = linkTarget(url, 'https://dev.hyper.media')
    expect(href.startsWith('/d/')).toBe(true)
    const raw = linkOfRef(decodeURIComponent(href.slice(3)))
    expect(raw).toBe(url)
    expect(planSeedRead(parseSeedAddress(raw), {origin: 'https://dev.hyper.media', uid}).requested).toBe(url)
  }
})

test('non-Seed external links keep the existing safe URL policy', () => {
  for (const url of ['https://other.example/a?b=1#c', 'mailto:a@b.test', 'tel:123', '/relative', '#block'])
    expect(linkTarget(url, 'https://dev.hyper.media')).toBe(url)
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', '//other.example/a', 'dev.hyper.media/a'])
    expect(linkTarget(url, 'https://dev.hyper.media')).toBe('')
  for (const url of [
    'https://dev.hyper.media/api/Resource',
    'https://dev.hyper.media/image.png',
    'http://dev.hyper.media/a',
    'https://user@dev.hyper.media/a',
  ])
    expect(linkTarget(url, 'https://dev.hyper.media')).toBe(url)
})


test('unqualified native views keep the entire requested address; other selectors are not dropped', () => {
  const uid = d.slice(5).split('/')[0]!
  for (const [url, route] of [
    [`hm://${uid}/:profile`, `/a/${uid}`],
    [`hm://${uid}/:directory`, `/dir/${uid}`],
    [`${d}/:comments`, `/comments/${encodeURIComponent(d.slice(5))}`],
    [`${d}/:discussions`, `/comments/${encodeURIComponent(d.slice(5))}`],
  ]) {
    expect(linkTarget(url!, 'https://dev.hyper.media')).toBe(`${route}?bookmark=${encodeURIComponent(url!)}`)
  }
  for (const url of [`${d}/:directory`, `${d}/:comments?v=${v}`, `${d}/:comments#block`, `https://dev.hyper.media/hm/${uid}/:profile`]) {
    const href = linkTarget(url, 'https://dev.hyper.media')
    expect(href).toStartWith('/d/')
    expect(linkOfRef(decodeURIComponent(href.slice(3)))).toBe(url)
  }
})
