import {expect, test} from 'bun:test'
import {treeOrder} from '../load'

const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const server = 'https://other.example'
const row = (path: string[], type = '', collection = false) => ({path, metadata: {name: 'Same title', type}, isCollection: collection})

test('same-title resources retain independent identities, indexed kinds and tree depth', () => {
  const rows = treeOrder(server, uid, [row(['a']), row(['a', 'list'], '', true), row(['app name'], 'hm://hyper.media/app'), row(['ion'], 'hm://hyper.media/agent', true), {...row(['private']), visibility: 2}])
  expect(rows.map((r) => [r.path, r.depth, r.kind])).toEqual([
    ['ion', 0, 'Agent'], ['app name', 0, 'App'], ['a', 0, 'Document'], ['a/list', 1, 'Collection'],
  ])
  expect(rows.map((r) => r.resourceUrl)).toEqual([`${server}/hm/${uid}/ion`, `${server}/hm/${uid}/app%20name`, '', ''])
})

test('a typed row cannot choose its own origin or escape the space path', () => {
  for (const [site, path] of [['http://other.example','app'], ['https://user@other.example','app'], [server,'..'], [server,'a/b'], [server,':profile']]) {
    expect(treeOrder(site!, uid, [row([path!], 'hm://hyper.media/app')])[0]!.resourceUrl).toBe('')
  }
})
