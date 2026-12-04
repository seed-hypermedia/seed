// pkg:read — offline tests for blocks → rows/Markdown and the id helpers. Fixtures are real hyper.media responses
// (captured 2026-11-09, `GET /api/Resource?id=…` etc.).
import {describe, expect, test} from 'bun:test'
import {docHref, mediaUrl, parseRef, refFromUrl, shortId} from '../ids'
import {formatDate, itemOf, treeOrder} from '../load'
import {
  blocksToRows,
  hasQueryTargetingSelf,
  inlineMarkdown,
  mentionLinks,
  plainText,
  referencedRefs,
  type HMBlockNode,
  type Pending,
} from '../markdown'

const S = 'https://hyper.media'
const fx = (name: string) => require(`./fixtures/${name}`)
const doc = (name: string) => fx(name).json.document as {content: HMBlockNode[]; metadata: any}
const HM = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const ctx = {server: S}
const scopedUidHref = `/d/${encodeURIComponent(`@read:${S}|hm://${HM}/`)}`

describe('ids', () => {
  test('hm and gateway URLs become refs; others are not documents', () => {
    expect(refFromUrl(`hm://${HM}/protocol/documents`)).toBe(`${HM}/protocol/documents`)
    expect(refFromUrl(`hm://${HM}/a?v=bafy&l#blk[1:5]`)).toBe(`${HM}/a`)
    expect(refFromUrl(`https://hyper.media/hm/${HM}/why`)).toBe(`${HM}/why`)
    expect(refFromUrl('https://github.com/seed-hypermedia/seed')).toBeNull()
    expect(refFromUrl('https://seed.hyper.media/hm/create-site')).toBeNull()
    expect(refFromUrl('mailto:a@b.c')).toBeNull()
  })
  test('refs round-trip through the doc route', () => {
    const ref = `${HM}/protocol/documents`
    const href = docHref(ref)
    expect(href).toBe(`/d/${HM}%2Fprotocol%2Fdocuments`)
    expect(parseRef(decodeURIComponent(href.slice(3)))).toEqual({uid: HM, path: ['protocol', 'documents']})
    expect(parseRef(`${HM}%2Fwhy`)).toEqual({uid: HM, path: ['why']})
  })
  test('media and short ids', () => {
    expect(mediaUrl(S, 'ipfs://bafyX')).toBe(`${S}/ipfs/bafyX`)
    expect(mediaUrl(S, 'ipfs://bafyX', 'S')).toBe(`${S}/hm/api/image/bafyX?size=S`)
    expect(mediaUrl(S, '')).toBe('')
    expect(shortId(HM)).toBe('z6Mkfz…AsmB')
  })
})

describe('inline Markdown', () => {
  test('bold, italic, strike, code, links', () => {
    const md = inlineMarkdown(
      'Hello bold italic struck code link end',
      [
        {type: 'Bold', starts: [6], ends: [10]},
        {type: 'Italic', starts: [11], ends: [17]},
        {type: 'Strike', starts: [18], ends: [24]},
        {type: 'Code', starts: [25], ends: [29]},
        {type: 'Link', starts: [30], ends: [34], link: `hm://${HM}/why`},
      ],
      ctx,
    )
    expect(md).toBe(`Hello **bold** _italic_ ~~struck~~ \`code\` [link](${scopedUidHref}why) end`)
  })
  test('offsets are code points: an emoji before a link does not shift it', () => {
    const md = inlineMarkdown('😀 hi there', [{type: 'Bold', starts: [2], ends: [4]}], ctx)
    expect(md).toBe('😀 **hi** there')
  })
  test('overlapping marks stay well-formed, a link keeps one label', () => {
    const md = inlineMarkdown(
      'abc def ghi',
      [
        {type: 'Bold', starts: [0], ends: [7]},
        {type: 'Link', starts: [4], ends: [11], link: 'https://example.com'},
      ],
      ctx,
    )
    expect(md).toBe('**abc** [**def** ghi](https://example.com)')
  })
  test('Markdown syntax in plain text is escaped; underline has no Markdown and is dropped', () => {
    expect(inlineMarkdown('# not a heading *x* [y]', [], ctx)).toBe('\\# not a heading \\*x\\* \\[y\\]')
    expect(inlineMarkdown('under', [{type: 'Underline', starts: [0], ends: [5]}], ctx)).toBe('under')
    expect(inlineMarkdown('1. no list', [], ctx)).toBe('1\\. no list')
  })
  test('marks skip edge spaces (CommonMark flanking)', () => {
    expect(inlineMarkdown('a bold b', [{type: 'Bold', starts: [1], ends: [7]}], ctx)).toBe('a **bold** b')
  })
  test('code containing backticks gets a longer fence', () => {
    expect(inlineMarkdown('x a`b y', [{type: 'Code', starts: [2], ends: [5]}], ctx)).toBe('x ``a`b`` y')
  })
  test('an inline mention (Embed annotation) reads its target name', () => {
    const link = `hm://${HM}/why`
    const md = inlineMarkdown('see ￼ now', [{type: 'Embed', starts: [4], ends: [5], link}], {
      server: S,
      names: {[link]: 'Why Hypermedia'},
    })
    expect(md).toBe(`see [Why Hypermedia](${scopedUidHref}why) now`)
  })
})

describe('blocks → rows (real documents)', () => {
  test('hyper.media home: paragraphs with in-app links, headings, list markers, a table', () => {
    const rows = blocksToRows(doc('hypermedia-home.json').content, ctx)
    expect(rows.length).toBeGreaterThanOrEqual(3)
    const kinds = new Set(rows.map((r) => r.kind))
    expect(kinds.has('text')).toBe(true)
    expect(kinds.has('heading')).toBe(true)
    expect(kinds.has('table')).toBe(true)
    // every hm link points into the app
    for (const r of rows) expect(r.md).not.toContain('hm://')
    expect(rows.some((r) => r.md.includes(`](${scopedUidHref}`))).toBe(true)
    // the "Where to start" heading's children are an Unordered list
    expect(rows.some((r) => r.marker === '•')).toBe(true)
    // the table is a GFM pipe table with a header separator
    const table = rows.find((r) => r.kind === 'table')!
    expect(table.md.split('\n')[1]).toMatch(/^\|( --- \|)+$/)
    // heading section children sit at the heading's depth (Group), list items one deeper
    const heading = rows.find((r) => r.kind === 'heading')!
    expect(heading.level).toBe(0)
    expect(heading.depth).toBe(0)
  })
  test('embeds and queries are recorded for the loader', () => {
    const pending: Pending = {embeds: new Map(), queries: new Map()}
    const rows = blocksToRows(doc('ethosfera-home.json').content, ctx, pending)
    expect(rows.filter((r) => r.kind === 'embed').length).toBe(pending.embeds.size)
    expect(pending.embeds.size).toBeGreaterThan(0)
    expect(pending.queries.size).toBeGreaterThan(0)
    const embed = rows.find((r) => r.kind === 'embed')!
    expect(embed.href.startsWith('/d/')).toBe(true)
    const button = rows.find((r) => r.kind === 'button')!
    expect(button.title).not.toBe('')
    expect(button.href.startsWith('/d/')).toBe(true)
  })
  test('external buttons and videos keep external URLs', () => {
    const rows = blocksToRows(doc('seed-home.json').content, ctx)
    const video = rows.find((r) => r.kind === 'media')!
    expect(video.href.startsWith(`${S}/ipfs/`)).toBe(true)
    expect(video.symbol).toBe('symbol:play')
    expect(rows.some((r) => r.kind === 'button' && r.href.startsWith('https://'))).toBe(true)
  })
  test('images resolve through the server', () => {
    const rows = blocksToRows(doc('mcp.json').content, ctx)
    const img = rows.find((r) => r.kind === 'image')!
    expect(img.src).toMatch(/^https:\/\/hyper\.media\/hm\/api\/image\/baf[a-z0-9]+\?size=L$/)
  })
  test('ordered lists number, blockquotes quote, code keeps its text', () => {
    const rows = blocksToRows(doc('sentry.json').content, ctx)
    expect(rows.some((r) => r.quote)).toBe(true)
    expect(rows.some((r) => r.kind === 'code' && r.md.length > 0)).toBe(true)
    const unification = blocksToRows(doc('agent-unification.json').content, ctx)
    expect(unification.some((r) => r.md.includes('~~'))).toBe(true)
    expect(unification.some((r) => /^\d+\.$/.test(r.marker))).toBe(true)
  })
  test('a Slot is invisible and its list shows, at the root and under a heading', () => {
    const p = (id: string, text: string, attributes: any = {}, children: HMBlockNode[] = []): HMBlockNode =>
      ({block: {id, type: 'Paragraph', text, annotations: [], attributes}, children}) as HMBlockNode
    const slot = (id: string, childrenType: string, children: HMBlockNode[]): HMBlockNode =>
      ({block: {id, type: 'Slot', attributes: {childrenType}}, children}) as HMBlockNode
    const content: HMBlockNode[] = [
      slot('s-root', 'Unordered', [
        p('r1', 'root one'),
        p('r2', 'root two', {childrenType: 'Ordered'}, [p('r2a', 'sub')]),
      ]),
      {
        block: {id: 'h', type: 'Heading', text: 'H', annotations: [], attributes: {childrenType: 'Group'}},
        children: [
          slot('s-h', 'Ordered', [p('h1', 'first'), p('h2', 'second')]),
          p('tail', 'After para.'),
          slot('s-q', 'Blockquote', [p('q1', 'quoted')]),
          // What the parser wrote before Slots: an empty paragraph carrying the list.
          p('legacy', '', {childrenType: 'Unordered'}, [p('l1', 'legacy item')]),
          // An empty paragraph with no list is content the author left there.
          p('blank', ''),
        ],
      },
    ]
    const rows = blocksToRows(content, ctx)
    expect(rows.map((r) => [r.id, r.depth, r.marker, r.quote])).toEqual([
      ['r1', 0, '•', false],
      ['r2', 0, '•', false],
      ['r2a', 1, '1.', false],
      ['h', 0, '', false],
      ['h1', 0, '1.', false],
      ['h2', 0, '2.', false],
      ['tail', 0, '', false],
      ['q1', 0, '', true],
      ['l1', 0, '•', false],
      ['blank', 0, '', false],
    ])
    expect(plainText(content, 500)).toContain('root one')
    expect(plainText(content, 500)).toContain('second')
  })
  test('content refs and self-targeting queries', () => {
    const home = doc('hypermedia-home.json').content
    expect(referencedRefs(home).has(`${HM}/protocol/documents`)).toBe(true)
    expect(hasQueryTargetingSelf(home, HM, [])).toBe(false)
    const eric = doc('eric-home.json').content
    expect(hasQueryTargetingSelf(eric, 'z6MkgisVMELvqnsCo3dYmtVpy8PiqPGMVwfAyBWFn84vebq4', ['posts'])).toBe(true)
    expect(mentionLinks(home)).toEqual([])
  })
  test('plain text summary is bounded', () => {
    const s = plainText(doc('hypermedia-home.json').content, 120)
    expect(Array.from(s).length).toBeLessThanOrEqual(120)
    expect(s.endsWith('…')).toBe(true)
  })
})

describe('lists', () => {
  test('query results become rows', () => {
    const qb = fx('query-block-posts.json').json
    const item = itemOf(S, qb.results[0])
    expect(item.href.startsWith('/d/z6MkgisV')).toBe(true)
    expect(item.title).not.toBe('')
    expect(item.date).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/)
    expect(item.image.startsWith(`${S}/hm/api/image/`)).toBe(true)
  })
  test('directory is a tree: children follow their parent, deeper', () => {
    const all = fx('all-descendants.json').json.results
    const items = treeOrder(S, HM, all)
    expect(items.length).toBeGreaterThan(10)
    for (let i = 1; i < items.length; i++) {
      const it = items[i]!
      if (it.depth > 0) {
        // the nearest shallower item above is its ancestor
        const parent = items
          .slice(0, i)
          .reverse()
          .find((p) => p.depth < it.depth)!
        expect(it.path.startsWith(parent.path + '/')).toBe(true)
      }
    }
  })
  test('dates', () => {
    expect(formatDate({seconds: '1793956355', nanos: 0})).toBe('Nov 6, 2026')
    expect(formatDate('2026-09-24T11:28:24.957Z')).toBe('Sep 24, 2026')
    expect(formatDate(null)).toBe('')
  })
})

test('inline links, mentions, embeds and buttons route the original address, not its lookup ref', () => {
  const url = `hm://${HM}/caf%C3%A9?v=bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su&l#Qrxw_QGI[0:6]`
  for (const type of ['Link', 'Embed']) {
    const md = inlineMarkdown('link', [{type, starts: [0], ends: [4], link: url}], ctx)
    const href = /\]\(([^)]+)\)/.exec(md)![1]!
    expect(decodeURIComponent(href.slice(3))).toBe(`@read:${S}|${url}`)
  }
  const pending: Pending = {embeds: new Map(), queries: new Map()}
  const rows = blocksToRows(
    ['Embed', 'Button'].map((type) => ({block: {id: type, type, link: url}})),
    ctx,
    pending,
  )
  for (const row of rows) expect(decodeURIComponent(row.href.slice(3))).toBe(`@read:${S}|${url}`)
  expect(pending.embeds.get('Embed')).toBe(url)
})
