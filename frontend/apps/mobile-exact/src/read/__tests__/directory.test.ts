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
})
