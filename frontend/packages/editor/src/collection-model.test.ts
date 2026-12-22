import {hmId} from '@shm/shared/utils/entity-id-url'
import {describe, expect, it} from 'vitest'
import {readCollection, collectionBlock} from './collection-model'

const container = hmId('studio', {path: ['parent']})
const table = {columns: [{id: 'title', visible: true, width: 182}]}

function legacyBlock(includes: unknown[]) {
  return {
    type: 'query',
    id: 'legacy',
    props: {
      style: 'Table',
      columnCount: '4',
      banner: 'true',
      tableConfig: JSON.stringify(table),
      queryIncludes: JSON.stringify(includes),
      queryFilters: '[{"type":"Author","uid":"alice"}]',
      querySort: '[{"term":"authors","reverse":false},{"term":"Title","reverse":true}]',
      queryLimit: '5',
    },
  } as Parameters<typeof readCollection>[0]
}

describe('editing a legacy Query', () => {
  it('displays the implicit source while leaving raw source and presentation props alone', () => {
    const block = legacyBlock([])
    const source = readCollection(block, container)!
    expect(source?.target?.id).toBe(container.id)
    expect(source.settings).toMatchObject({
      style: 'Table',
      columnCount: 4,
      table,
      limit: 5,
      banner: true,
      filters: [{type: 'Author', uid: 'alice'}],
    })
    expect(collectionBlock(block, source, container, {...source.settings, style: 'List'}, container.id)).toEqual({
      type: 'query',
      props: {style: 'List'},
    })
  })
  it('replaces only the primary relative source and keeps all secondary sources', () => {
    const second = {space: 'remote', path: 'projects', mode: 'Children'}
    const block = legacyBlock([{space: '', path: 'assets', mode: 'AllDescendants'}, second])
    const source = readCollection(block, container)!
    expect(source?.target?.id).toBe('hm://studio/assets')
    const replacement = hmId('elsewhere', {path: ['team']})
    expect(collectionBlock(block, source, replacement, source.settings, replacement.id)).toEqual({
      type: 'query',
      props: {queryIncludes: JSON.stringify([{space: 'elsewhere', path: 'team', mode: 'AllDescendants'}, second])},
    })
  })
})

it.each(['', 'hm:///broken', 'hm://c/reply'])(
  'keeps saved settings when repairing a missing or invalid source %s',
  (url) => {
    const settings = {
      mode: 'Children',
      style: 'Table',
      columnCount: 2,
      banner: false,
      limit: 8,
      table,
      filters: [{type: 'Author', uid: 'alice'}],
    }
    const block = {
      type: 'embed',
      id: 'repair',
      props: {view: 'Collection', url, collection: JSON.stringify(settings)},
    } as Parameters<typeof readCollection>[0]
    const source = readCollection(block, container)
    expect(source).toMatchObject({target: null, input: null, settings})
    const repaired = collectionBlock(block, source, container, source!.settings, container.id)
    expect(repaired).toMatchObject({
      type: 'embed',
      props: {url: container.id, collection: JSON.stringify(source!.settings)},
    })
  },
)
