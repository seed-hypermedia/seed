import {hmId} from '@shm/shared/utils/entity-id-url'
import {describe, expect, it} from 'vitest'
import {readCollection, collectionBlock, defaultCollectionSettings} from './collection-model'

const container = hmId('studio', {path: ['parent']})
const table = {columns: [{id: 'title', visible: true, width: 182}]}

function queryBlock(includes: unknown[]) {
  return {
    type: 'query',
    id: 'existing',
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

describe('editing an existing Query', () => {
  it('displays the implicit source while leaving raw source and presentation props alone', () => {
    const block = queryBlock([])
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
    expect(collectionBlock(source, container, {...source.settings, style: 'List'})).toEqual({
      type: 'query',
      props: {style: 'List'},
    })
  })
  it('replaces only the primary relative source and keeps all secondary sources', () => {
    const second = {space: 'remote', path: 'projects', mode: 'Children'}
    const block = queryBlock([{space: '', path: 'assets', mode: 'AllDescendants'}, second])
    const source = readCollection(block, container)!
    expect(source?.target?.id).toBe('hm://studio/assets')
    const replacement = hmId('elsewhere', {path: ['team']})
    expect(collectionBlock(source, replacement, source.settings)).toEqual({
      type: 'query',
      props: {queryIncludes: JSON.stringify([{space: 'elsewhere', path: 'team', mode: 'AllDescendants'}, second])},
    })
  })
})

it('turns the selected document into a live Query with the chosen settings', () => {
  const target = hmId('studio', {path: ['team', 'assets'], blockRef: 'some-block', version: 'pinned'})
  const settings = {
    ...defaultCollectionSettings(),
    table,
    limit: 8,
    filters: [{type: 'Author' as const, uid: 'alice'}],
  }
  const query = collectionBlock(null, target, settings)
  expect(query.type).toBe('query')
  expect(query.props).not.toHaveProperty('url')
  expect(query.props).not.toHaveProperty('view')
  expect(readCollection({...query, id: 'list'} as Parameters<typeof readCollection>[0], container)).toMatchObject({
    target: {id: 'hm://studio/team/assets'},
    includes: [{space: 'studio', path: 'team/assets', mode: 'Children'}],
    settings: {...settings, style: 'Card', sort: [{term: 'created', reverse: true}], columnCount: 3, banner: false},
  })
})
