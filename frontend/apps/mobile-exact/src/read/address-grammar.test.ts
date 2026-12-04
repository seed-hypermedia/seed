import {expect, test} from 'bun:test'
import {parseSeedAddress, planSeedRead} from './address'

// READ-14 acceptance matrix: hm://z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTuHRd83RwLgMKc4nGU3/z6KnFhkJnkhXu6
// D/V/B/C are captured identifiers. Other variants are grammar fixtures, not evidence of fetched data or UI behavior.
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const author = 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTuHRd83RwLgMKc4nGU3'
const tsid = 'z6KmsxQDfzDCeW'
const C = `${author}/${tsid}`
const home = `hm://${uid}`
const D = `${home}/i/mobile-every-seed-address`
const V = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const V2 = 'bafyreidvpdmrexn2bhhuyys2ha4qtmfmvk75dqyw3r2mzvevnealg44vre'
const B = 'Qrxw_QGI'
const origin = 'https://hyper.media'
const site = {origin, uid}
const gateway = D.replace('hm://', `${origin}/hm/`)

function read(requested: string, registration?: typeof site) {
  const plan = planSeedRead(parseSeedAddress(requested), registration)
  if (plan.kind !== 'read') throw Error(`Expected read plan; got ${plan.kind}: ${requested}`)
  expect(plan.requested).toBe(requested)
  expect(plan.address.requested).toBe(requested)
  return plan
}

for (const [suffix, version, fragment] of [
  ['', {kind: 'latest'}, null],
  [`#${B}`, {kind: 'latest'}, {kind: 'block', block: B}],
  [
    `?v=${V}#${B}[0:6]`,
    {kind: 'pinned', value: V, heads: [V]},
    {kind: 'range', block: B, start: 0, end: 6, unit: 'code-point'},
  ],
  [`?v=${V}&l#${B}+`, {kind: 'latest-with-citation', value: V, heads: [V]}, {kind: 'subtree', block: B}],
] as const) {
  test(`A1/A2 exact request, lookup version and focus: ${suffix || 'latest'}`, () => {
    for (const base of [D, gateway]) {
      const p = read(base + suffix)
      expect(p.uid).toBe(uid)
      expect(p.origin).toBe(base === D ? null : origin)
      expect(p.address.target).toEqual({kind: 'publication', path: ['i', 'mobile-every-seed-address'], version})
      expect(p.address.fragment).toEqual(fragment)
    }
  })
}
test('A1 preserve multipart heads, query order, repeats, spelling and flag versus empty', () => {
  const q = `%76=${V2}.${V}&q=%2b&q=a+b&&flag&flag=`
  const a = read(`${D}?${q}#${B}%2B`).address
  expect(a.rawPath).toBe('/i/mobile-every-seed-address')
  expect(a.rawQuery).toBe(q)
  expect(a.rawFragment).toBe(`${B}%2B`)
  expect(a.fragment).toEqual({kind: 'subtree', block: B})
  expect(a.query.map((f) => [f.raw, f.key, f.value])).toEqual([
    [`%76=${V2}.${V}`, 'v', `${V2}.${V}`],
    ['q=%2b', 'q', '+'],
    ['q=a+b', 'q', 'a b'],
    ['', '', null],
    ['flag', 'flag', null],
    ['flag=', 'flag', ''],
  ])
  expect(a.target.version).toEqual({kind: 'pinned', value: `${V2}.${V}`, heads: [V2, V]})
  expect(read(`${D}?`).address.rawQuery).toBe('')
})
test('A1 range indices count code points (synthetic passage)', () => {
  const f = read(`${D}#${B}[1:3]`).address.fragment
  if (f?.kind !== 'range') throw Error('expected range')
  expect(f.unit).toBe('code-point')
  expect(Array.from('x🌱yz').slice(f.start, f.end).join('')).toBe('🌱y')
})

test('A2 only matching registered origins interpret site paths as Seed; aliases never become UIDs', () => {
  for (const s of [origin, 'hyper.media', `${origin}/agent/guide?v=${V}#${B}`]) {
    const parsed = parseSeedAddress(s)
    expect(planSeedRead(parsed).kind).toBe('web')
    expect(read(s, site)).toMatchObject({uid, origin, address: {source: {kind: 'site', origin}}})
  }
  const alias = `hm://hyper.media/agent/guide?v=${V}#${B}`
  expect(planSeedRead(parseSeedAddress(alias))).toEqual({kind: 'resolve-site', origin, requested: alias})
  expect(planSeedRead(parseSeedAddress(alias), {origin, uid: null}).kind).toBe('unresolved-alias')
  expect(read(alias, site).address).toMatchObject({
    source: {kind: 'alias', origin},
    target: {path: ['agent', 'guide'], version: {kind: 'pinned', value: V}},
    fragment: {block: B},
  })
  for (const s of [
    'https://ordinary.example/article?v=web#browser:state',
    'https://hyper.media.example',
    'http://hyper.media',
    `${origin}:444`,
  ]) {
    expect(planSeedRead(parseSeedAddress(s), site)).toMatchObject({kind: 'web', requested: s})
  }
  // An explicit gateway UID is not the site's registered owner, nor does the URL confer any signer privilege.
  expect(read(`${origin}/hm/${uid}/`).address.target).toMatchObject({kind: 'publication', path: []})
  const explicit = read(`https://mirror.example:8443/hm/${author}`, site)
  expect(explicit).toMatchObject({
    origin: 'https://mirror.example:8443',
    uid: author,
    address: {source: {kind: 'gateway'}},
  })
})
test('A3 a bare author/TSID can be a document, comment or contact; keep the lookup path', () => {
  expect(read(`hm://${C}?v=${V}`).address.target).toEqual({
    kind: 'resource',
    path: [tsid],
    version: {kind: 'pinned', value: V, heads: [V]},
  })
  expect(read(`${home}/z6KmsxQDfzDCeX`).address.target).toEqual({
    kind: 'resource',
    path: ['z6KmsxQDfzDCeX'],
    version: {kind: 'latest'},
  })
  expect(read(`${home}/user-story-maps`).address.target.kind).toBe('publication')
})
test('A3 a TSID-shaped publication path can carry a named view', () => {
  expect(read(`hm://${C}/:schema`).address.target).toEqual({
    kind: 'view',
    path: [tsid],
    version: {kind: 'latest'},
    view: {name: 'schema', args: [], placement: 'path'},
  })
})
test('A3 a TSID-shaped path retains document version selectors for resource resolution', () => {
  expect(read(`hm://${C}?v=${V}&l`).address.target).toEqual({
    kind: 'resource',
    path: [tsid],
    version: {kind: 'latest-with-citation', value: V, heads: [V]},
  })
  expect(read(`hm://${C}?v=${V2}.${V}`).address.target).toEqual({
    kind: 'resource',
    path: [tsid],
    version: {kind: 'pinned', value: `${V2}.${V}`, heads: [V2, V]},
  })
})
for (const name of ['comments', 'comment', 'discussions']) {
  test(`A3 /:${name} permalink pins the comment edit, not the document`, () => {
    expect(read(`${D}/:${name}/${C}?v=${V}`).address.target).toEqual({
      kind: 'record',
      record: {type: 'comment', author, tsid},
      version: {kind: 'pinned', value: V, heads: [V]},
      path: ['i', 'mobile-every-seed-address'],
      view: {name: 'comments', args: [author, tsid], placement: 'path'},
    })
  })
}
for (const panel of [`comments/${C}`, `comment%2F${author}%2F${tsid}`]) {
  for (const heads of [[V], [V2, V]]) {
    const version = heads.join('.')
    test(`A3 ?panel=${panel} retains a ${heads.length}-head document pin, not a comment edit`, () => {
      const q = `panel=${panel}&v=${version}`
      const a = read(`${gateway}?${q}`).address
      expect(a.rawQuery).toBe(q)
      expect(a.target).toEqual({
        kind: 'view',
        path: ['i', 'mobile-every-seed-address'],
        version: {kind: 'pinned', value: version, heads},
        view: {name: 'comments', args: [author, tsid], placement: 'panel'},
      })
    })
  }
}
test('A3 legacy discussion block panel retains its focus', () => {
  expect(read(`${D}?panel=discussions/${B}`).address.target).toMatchObject({
    kind: 'view',
    view: {name: 'comments', placement: 'panel', args: [B]},
  })
})
for (const [suffix, name] of [
  ['directory', 'directory'],
  ['comments', 'comments'],
  ['discussions', 'comments'],
  ['comment', 'comments'],
  ['attributes', 'attributes'],
  ['metadata', 'attributes'],
  ['schema', 'schema'],
  ['profile', 'profile'],
  ['collaborators', 'collaborators'],
  ['activity', 'activity'],
  ['activity/comments', 'activity'],
  ['activity/versions', 'activity'],
  ['activity/citations', 'activity'],
  ['membership', 'membership'],
  ['followers', 'followers'],
  [`followers/${author}`, 'followers'],
  ['following', 'following'],
  ['feed', 'feed'],
  ['all-documents', 'all-documents'],
  ['explore', 'explore'],
  ['settings', 'settings'],
]) {
  test(`A4 named read view: ${suffix}`, () => {
    const p = read(`${home}/:${suffix}?view=tree&type=collections&sort=updated&order=desc&q=two+words`)
    expect(p.address.target).toMatchObject({
      kind: 'view',
      view: {name, placement: 'path', args: suffix!.split('/').slice(1)},
    })
    expect(p.address.query.map((f) => f.value)).toEqual(['tree', 'collections', 'updated', 'desc', 'two words'])
  })
}
test('A5 publication kind is content metadata, never inferred from paths or routed to execution', () => {
  // /ion and D from the design; collection/app paths and session/call IDs below are illustrative, not fetched IDs.
  for (const url of [D, `${home}/ion`, `${home}/example-collection`, `${home}/example-app`])
    expect(read(url).address.target.kind).toBe('publication')
  for (const suffix of ['app/summary', 'sessions', 'session/example', 'triggers', 'memory', 'access', 'call/example']) {
    expect(read(`${home}/ion/:${suffix}`).address.target).toMatchObject({
      kind: 'view',
      view: {name: suffix.split('/')[0], args: suffix.split('/').slice(1)},
    })
  }
})
for (const [requested, reason] of [
  [`${D}/:future/x`, 'view'],
  [`${D}/:activity/future`, 'view'],
  [`${D}/:directory/unexpected`, 'view'],
  [`${D}/:capability`, 'view'],
  [`${D}?panel=future`, 'panel'],
  [`${D}/:profile?panel=comments`, 'panel'],
  [`${home}/**`, 'wildcard'],
  ['hm://connect/invite', 'connect'],
  [`hm://inspect/${uid}/ion`, 'inspect'],
  [`hm://c/${V}`, 'blob'],
  [`ipfs://${V}`, 'blob'],
  [`${origin}/ipfs/${V}`, 'blob'],
  [`${origin}/api/Resource`, 'service'],
  [`${origin}/assets/`, 'service'],
  [`${origin}/hm/download/`, 'service'],
  [`${origin}/hm/api/config`, 'service'],
  [`${origin}/hm/connect/payload`, 'service'],
  [`${origin}/hm/unlisted`, 'service'],
  [`${gateway}.md`, 'export'],
  [`${origin}/i/example.json/:directory`, 'export'],
]) {
  test(`A4/A5 exact fallback rather than publication: ${requested}`, () => {
    expect(planSeedRead(parseSeedAddress(requested!), site)).toMatchObject({kind: 'unsupported', reason, requested})
  })
}
test('A2 normalize one trailing slash for lookup, not for Copy', () => {
  for (const base of [D, gateway, `${origin}/i/mobile-every-seed-address`]) {
    const {address} = read(`${base}/?v=${V}`, site)
    expect(address.rawPath.endsWith('/')).toBe(true)
    expect(address.target).toEqual({
      kind: 'publication',
      path: ['i', 'mobile-every-seed-address'],
      version: {kind: 'pinned', value: V, heads: [V]},
    })
  }
})
test('A5 web service names do not reserve document paths beneath an explicit UID', () => {
  for (const base of [home, `${origin}/hm/${uid}`]) {
    for (const path of [
      'api/example',
      'hm/example',
      'ipfs/example',
      'assets/example',
      'favicon.ico',
      'robots.txt',
      '_old',
    ]) {
      expect(read(`${base}/${path}`, site).address.target).toEqual({
        kind: 'publication',
        path: path.split('/'),
        version: {kind: 'latest'},
      })
    }
  }
})
test('A1 read a reordered bare citation flag without rewriting the raw query', () => {
  const q = `l&q=%2b&v=${V2}.${V}&q=a+b`
  const a = read(`${D}?${q}#${B}+`).address
  expect(a.rawQuery).toBe(q)
  expect(a.target.version).toEqual({kind: 'latest-with-citation', value: `${V2}.${V}`, heads: [V2, V]})
  expect(a.fragment).toEqual({kind: 'subtree', block: B})
})
for (const [suffix, fragment] of [
  ['Intro.part_1', {kind: 'block', block: 'Intro.part_1'}],
  ['Intro.part_1+', {kind: 'subtree', block: 'Intro.part_1'}],
  ['Intro%2Epart_1%5B0%3A5%5D', {kind: 'range', block: 'Intro.part_1', start: 0, end: 5, unit: 'code-point'}],
] as const) {
  test(`A1 dotted block ID keeps its focus and raw fragment: ${suffix}`, () => {
    const a = read(`${gateway}#${suffix}`).address
    expect(a.rawFragment).toBe(suffix)
    expect(a.fragment).toEqual(fragment)
  })
}
test('A3 legacy discussion block panel also accepts dotted block IDs', () => {
  expect(read(`${D}?panel=discussions/Intro.part_1`).address.target).toMatchObject({
    kind: 'view',
    view: {name: 'comments', placement: 'panel', args: ['Intro.part_1']},
  })
})
for (const requested of [
  '',
  '   ',
  ` ${D}`,
  `${D}\n`,
  'hm://',
  'hm://not-a-uid',
  'file:///tmp/a',
  'javascript:alert(1)',
  'https://user@hyper.media/a',
  'hm://a.example@b.example/x',
  `${D}//child`,
  `${D}//`,
  `${D}/%2e%2e`,
  `${D}/a%2Fb`,
  `${D}?q=%zz`,
  `${D}?v=`,
  `${D}?v=bad`,
  `${D}?v=${V}.`,
  `${D}?v=${V}&v=${V2}`,
  `${D}?l`,
  `${D}?v=${V}&l=false`,
  `${D}/:comments/${C}?v=${V}&l`,
  `${D}/:comments/${C}?v=${V2}.${V}`,
  `${D}#${B}[3:2]`,
  `${D}#${B}[0:9007199254740992]`,
  `${D}#${B}[1:]`,
]) {
  test(`A6 malformed remains editable verbatim: ${JSON.stringify(requested)}`, () => {
    expect(planSeedRead(parseSeedAddress(requested), site)).toMatchObject({kind: 'invalid', requested})
  })
}
test('A6 missing-resource/version/block candidate retries identically, not as home/latest', () => {
  // Transport failures (denied/offline/redirect/missing) cannot be determined from syntax.
  const requested = `${gateway}/absent?v=${V2}#missing[1:2]`
  const address = parseSeedAddress(requested)
  const p = read(requested)
  expect(planSeedRead(address, site)).toEqual(p)
  expect(p.address.target).toMatchObject({
    path: ['i', 'mobile-every-seed-address', 'absent'],
    version: {kind: 'pinned', value: V2},
  })
  expect(p.address.fragment).toEqual({kind: 'range', block: 'missing', start: 1, end: 2, unit: 'code-point'})
})
