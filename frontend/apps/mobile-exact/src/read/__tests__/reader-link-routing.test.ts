import {expect, test} from 'bun:test'
import {blocksToRows, inlineMarkdown} from '../markdown'
import {treeOrder} from '../load'
import {docHref, linkTarget} from '../ids'
import {createTrailSource, type TrailArgs} from '../trail-source'
import {type TrailFiles, type TrailSnapshot} from '../trails'

const server = 'https://reading.example:8443'
const web = 'http://other.example:8080/story%2Fpart?q=a+b#section'

test('inline links and linked document blocks share integrated web ingress', () => {
  const href = `/web/${encodeURIComponent(web)}`
  expect(inlineMarkdown('Read more', [{type: 'Link', starts: [0], ends: [9], link: web}], {server})).toBe(
    `[Read more](${href})`,
  )
  const rows = blocksToRows(
    ['Embed', 'Button', 'WebEmbed', 'File', 'Video'].map((type, i) => ({block: {id: `link-${i}`, type, link: web}})),
    {server},
  )
  expect(rows.map((row) => row.href)).toEqual(Array(5).fill(href))
  expect(linkTarget('hm://example/child', server)).toBe(docHref('example/child'))
  expect(linkTarget(`${server}/child`, server)).toBe(docHref(`${server}/child`))
})

test('Directory and web destinations extend only the selected trail and restore the reader context and offset', async () => {
  const source = createTrailSource()
  let saved: TrailSnapshot | undefined
  const fs: TrailFiles = {
    async readFile() {
      throw Object.assign(new Error('missing'), {code: 'ENOENT'})
    },
    async atomicWriteFile(_path, data) {
      saved = JSON.parse(new TextDecoder().decode(data))
    },
  }
  const command = (...args: TrailArgs) => source(args, {}, {fs})
  const first = await command('resume', '', '', '', '', '', 0, -1)
  const second = await command('new-tab', '', '', '', '', '', 0, -1)
  expect(second.selected).not.toBe(first.selected)
  const original = `${server}/hm/example/article?l#intro`
  const reader = await command('navigate', second.token, 'seed', original, server, '', second.selected, -1)
  await command('commit', reader.token, 'seed', original, server, 'Article', second.selected, -1)

  // Directory rows remain native document ingress; the root scopes the ref to the reader's server.
  const [row] = treeOrder(server, 'example', [{path: ['child'], metadata: {name: 'Child'}}])
  expect(row!.href).toBe(docHref('example/child'))
  const directoryUrl = `${server}/hm/${decodeURIComponent(row!.href.slice('/d/'.length))}`
  const child = await command('navigate', reader.token, 'seed', directoryUrl, server, '', second.selected, 432)
  expect(child).toMatchObject({selected: second.selected, url: directoryUrl, server, canBack: true, error: ''})
  await command('commit', child.token, 'seed', directoryUrl, server, 'Child', second.selected, -1)
  const href = linkTarget(web, server)
  expect(href.startsWith('/web/')).toBe(true)
  const browser = await command(
    'navigate',
    child.token,
    'web',
    decodeURIComponent(href.slice('/web/'.length)),
    '',
    '',
    second.selected,
    125,
  )
  expect(browser).toMatchObject({kind: 'web', url: web, server: '', selected: second.selected, error: ''})
  expect(saved!.tabs.find((tab) => tab.id === first.selected)!.entries).toHaveLength(0)
  expect(saved!.tabs.find((tab) => tab.id === second.selected)!.entries).toHaveLength(3)
  const backChild = await command('back', browser.token, '', '', '', '', second.selected, -1)
  expect(backChild).toMatchObject({url: directoryUrl, server, y: 125, canForward: true, error: ''})
  const backReader = await command('back', backChild.token, '', '', '', '', second.selected, -1)
  expect(backReader).toMatchObject({url: original, server, y: 432, canForward: true, error: ''})
})
