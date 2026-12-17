import type {HMDocumentInfo} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {filterQueryBlockDocuments, getQueryBlockFilterOptions} from '@shm/shared/models/query-block-filter'
import {describe, expect, it} from 'vitest'
import {
  buildQueryTableColumns,
  filterQueryTableItems,
  getDocumentTags,
  getQuerySortColumns,
  getQueryTableAccountIds,
  inferAttributeType,
  moveQueryTableColumn,
  queryTableItemMatchesSearch,
  queryTableValueToDisplayString,
} from '../query-block-table-model'

function item(name: string, metadata: Record<string, unknown>): HMDocumentInfo {
  return {
    type: 'document',
    id: {id: `hm://${name}`, uid: 'alice', path: [name]},
    path: [name],
    authors: ['alice'],
    createTime: '2026-01-01T00:00:00Z',
    updateTime: '2026-02-01T00:00:00Z',
    sortTime: new Date('2026-02-01'),
    genesis: 'genesis',
    version: 'version',
    breadcrumbs: [],
    activitySummary: {commentCount: 0, latestCommentTime: null},
    generationInfo: {},
    metadata: {name, ...metadata},
    visibility: 'DEFAULT',
  } as unknown as HMDocumentInfo
}

describe('query block table model', () => {
  it('returns the core query table columns in the expected order', () => {
    const columns = buildQueryTableColumns()

    expect(columns.map((column) => [column.id, column.defaultVisible])).toEqual([
      ['title', true],
      ['space', false],
      ['updated', true],
      ['children', true],
      ['comments', true],
      ['citations', true],
      ['authors', false],
      ['created', false],
      ['path', false],
    ])
  })

  it('discovers custom metadata fields without exposing built-in page metadata', () => {
    const columns = buildQueryTableColumns([
      item('One', {
        status: 'Ready',
        priority: 2,
        type: 'hm://hyper.media/page',
        html: 'ipfs://bundle',
        inputSchema: 'hm://hyper.media/page-input',
      }),
      item('Two', {status: 'Draft', priority: 5}),
    ])

    expect(columns.filter((column) => column.id.startsWith('metadata:'))).toEqual([
      {id: 'metadata:priority', label: 'Priority', type: 'number', defaultVisible: false},
      {id: 'metadata:status', label: 'Status', type: 'text', defaultVisible: false},
    ])
  })

  it('does not turn unrelated metadata attributes into tags', () => {
    expect(getDocumentTags(item('One', {type: 'Collection', status: 'Ready'}))).toEqual([])
    expect(getDocumentTags(item('Two', {tags: ['one', 'two'], type: 'Collection'}))).toEqual(['one', 'two'])
  })

  it('keeps filter attributes and their types when the displayed results are empty', () => {
    const columns = buildQueryTableColumns([], {
      'metadata:priority': {type: 'number', values: ['2', '5']},
      'metadata:status': {type: 'text', values: ['Done', 'Ready']},
    })

    expect(columns.slice(-2)).toEqual([
      {id: 'metadata:priority', label: 'Priority', type: 'number', defaultVisible: false},
      {id: 'metadata:status', label: 'Status', type: 'text', defaultVisible: false},
    ])
  })

  it('matches individual list values and includes missing attributes for IS NOT', () => {
    const items = [
      item('Both', {tags: ['Red', 'Blue']}),
      item('Blue', {tags: ['Blue']}),
      item('Missing', {}),
      item('Null', {tags: null}),
      item('Empty', {tags: []}),
    ]

    expect(
      filterQueryTableItems(items, [{columnId: 'tags', operator: 'equals', value: 'red'}]).map(
        (result) => result.metadata.name,
      ),
    ).toEqual(['Both'])
    expect(
      filterQueryTableItems(items, [{columnId: 'tags', operator: 'notEquals', value: 'red'}]).map(
        (result) => result.metadata.name,
      ),
    ).toEqual(['Blue', 'Missing', 'Null', 'Empty'])
  })

  it('does not apply an IS NOT condition until a value is selected', () => {
    const items = [item('One', {status: 'Done'}), item('Two', {})]
    expect(filterQueryTableItems(items, [{columnId: 'metadata:status', operator: 'notEquals', value: ''}])).toEqual(
      items,
    )
  })

  it('uses the same equality rules as the collection request for all available values', () => {
    const items = [
      item('Strings', {tags: ['null', '[object Object]', 'Red,Blue'], enabled: false, priority: 0}),
      item('Non-scalars', {tags: [null, {}, ['Red', 'Blue']]}),
      item('Tags', {tags: 'Red, Blue'}),
      item('Missing', {}),
    ]
    for (const [columnId, {values}] of Object.entries(getQueryBlockFilterOptions(items))) {
      for (const value of values) {
        for (const operator of ['equals', 'notEquals'] as const) {
          const filters = [{columnId, operator, value}]
          expect(filterQueryTableItems(items, filters)).toEqual(filterQueryBlockDocuments(items, {filters}))
        }
      }
    }
  })

  it('offers every predefined column and only visible custom columns for sorting', () => {
    const columns = buildQueryTableColumns([item('One', {status: 'Ready', priority: 2})])

    expect(
      getQuerySortColumns(columns, {'metadata:status': true, 'metadata:priority': false}).map(({id}) => id),
    ).toEqual([
      'title',
      'space',
      'updated',
      'children',
      'comments',
      'citations',
      'authors',
      'created',
      'path',
      'metadata:status',
    ])
  })

  it('infers consistent primitive types and falls back to text for mixed values', () => {
    expect(inferAttributeType([1, 2, null])).toBe('number')
    expect(inferAttributeType([true, false])).toBe('boolean')
    expect(inferAttributeType([['a'], ['b', 'c']])).toBe('list')
    expect(inferAttributeType(['2026-01-01', '2026-02-02'])).toBe('date')
    expect(inferAttributeType([1, 'high'])).toBe('text')
  })

  it('recognizes only known bare account references', () => {
    const context = {accountsMetadata: {alice: {id: hmId('alice'), metadata: {name: 'Alice'}}}}

    expect(getQueryTableAccountIds('hm://alice', context)).toEqual([hmId('alice')])
    expect(getQueryTableAccountIds(['hm://alice', 'hm://missing'], context)).toEqual([hmId('alice')])
    expect(getQueryTableAccountIds('hm://alice/document', context)).toEqual([])
    expect(getQueryTableAccountIds('Ready', context)).toEqual([])
  })

  it('labels known account refs and preserves non-account and unknown refs in mixed values', () => {
    const context = {accountsMetadata: {alice: {id: hmId('alice'), metadata: {name: 'Alice'}}}}
    expect(queryTableValueToDisplayString('hm://alice', context)).toBe('Alice')
    expect(queryTableValueToDisplayString('hm://alice?v=version', context)).toBe('Alice')
    expect(queryTableValueToDisplayString('hm://alice#block', context)).toBe('Alice')
    expect(queryTableValueToDisplayString('hm://missing?v=version', context)).toBe('hm://missing?v=version')
    expect(queryTableValueToDisplayString('hm://alice/note?v=version', context)).toBe('hm://alice/note?v=version')
    expect(queryTableValueToDisplayString('hm://alice')).toBe('hm://alice')
    expect(queryTableValueToDisplayString(['hm://alice', 'hm://missing', 'hm://alice/note', 'Ready'], context)).toBe(
      'Alice, hm://missing, hm://alice/note, Ready',
    )
    expect(
      queryTableValueToDisplayString('hm://alice', {accountsMetadata: {alice: {id: hmId('alice'), metadata: {}}}}),
    ).toBe('hm://alice')
  })

  it('searches all row data, including values belonging to hidden columns', () => {
    expect(queryTableItemMatchesSearch(item('One', {secret: 'Needle'}), 'needle', buildQueryTableColumns())).toBe(true)
  })

  it('searches rows containing BigInt-backed activity values without throwing', () => {
    const row = item('One', {secret: 'Needle'}) as HMDocumentInfo & {activitySummary: {commentCount: bigint}}
    ;(row as any).activitySummary = {commentCount: 1n}

    const descriptors = buildQueryTableColumns()
    expect(() => queryTableItemMatchesSearch(row, 'needle', descriptors)).not.toThrow()
    expect(queryTableItemMatchesSearch(row, 'needle', descriptors)).toBe(true)
  })

  it('combines typed attribute filters with AND', () => {
    const items = [item('One', {priority: 2, status: 'Draft'}), item('Two', {priority: 5, status: 'Ready'})]

    expect(
      filterQueryTableItems(items, [
        {columnId: 'metadata:priority', operator: 'greaterThan', value: '3'},
        {columnId: 'metadata:status', operator: 'contains', value: 'read'},
      ]).map((result) => result.metadata.name),
    ).toEqual(['Two'])
  })

  it('filters date columns using greaterThan and lessThan by comparing timestamps', () => {
    const early = {...item('Early', {}), updateTime: '2026-01-01T00:00:00Z'} as HMDocumentInfo
    const late = {...item('Late', {}), updateTime: '2026-03-01T00:00:00Z'} as HMDocumentInfo

    expect(
      filterQueryTableItems([early, late], [{columnId: 'updated', operator: 'greaterThan', value: '2026-02-15'}]).map(
        (result) => result.metadata.name,
      ),
    ).toEqual(['Late'])

    expect(
      filterQueryTableItems([early, late], [{columnId: 'updated', operator: 'lessThan', value: '2026-02-15'}]).map(
        (result) => result.metadata.name,
      ),
    ).toEqual(['Early'])
  })

  it('moves a configured column without losing the others', () => {
    expect(moveQueryTableColumn(['title', 'metadata:status', 'updated'], 'metadata:status', -1)).toEqual([
      'metadata:status',
      'title',
      'updated',
    ])
  })
})

describe('buildQueryTableColumns attribute key discovery', () => {
  it('lists keys saved on any item, including keys empty on every item', () => {
    const columns = buildQueryTableColumns([
      item('One', {Priority: 'High', Assignee: '', Empty: null, Blank: []}),
      item('Two', {Priority: 'Low', Assignee: '', Empty: '', Blank: []}),
      item('Three', {Object: {id: 'x'}, Assignee: ''}),
    ])
    expect(
      columns
        .filter((c) => c.id.startsWith('metadata:'))
        .map((c) => c.label)
        .sort(),
    ).toEqual(['Assignee', 'Blank', 'Empty', 'Object', 'Priority'].sort())
  })

  it('never lists schema-binding keys, whether they come from items or from filterOptions metadata keys', () => {
    const columns = buildQueryTableColumns(
      [
        item('One', {
          attributesSchema: 'hm://hyper.media/example/article',
          childAttributesSchema: 'hm://hyper.media/example/article',
        }),
      ],
      {
        'metadata:attributesSchema': {type: 'text', values: ['hm://hyper.media/example/article']},
        'metadata:childAttributesSchema': {type: 'text', values: ['hm://hyper.media/example/article']},
      },
    )
    expect(columns.filter((c) => c.id.startsWith('metadata:')).map((c) => c.label)).toEqual([])
  })
})

describe('account reference fallback matching', () => {
  const context = {
    accountsMetadata: {owneruid: {id: hmId('owneruid'), metadata: {name: 'horacio'}}},
  }

  it('searches rows by the resolved account name of bare account refs', () => {
    const descriptors = buildQueryTableColumns()
    expect(queryTableItemMatchesSearch(item('One', {owner: 'hm://owneruid'}), 'horac', descriptors, context)).toBe(true)
    expect(queryTableItemMatchesSearch(item('One', {owner: 'hm://otheruid'}), 'horac', descriptors, context)).toBe(
      false,
    )
  })

  it('matches reference URL searches by ref equality', () => {
    const descriptors = buildQueryTableColumns()
    const row = item('One', {owner: 'hm://owneruid'})
    expect(queryTableItemMatchesSearch(row, 'hm://owneruid?v=abc', descriptors, context)).toBe(true)
    expect(queryTableItemMatchesSearch(row, 'https://hyper.media/hm/owneruid', descriptors, context)).toBe(true)
    expect(queryTableItemMatchesSearch(row, 'hm://otheruid', descriptors, context)).toBe(false)
  })

  it('matches reference searches only by exact ref key, never as a substring', () => {
    const descriptors = buildQueryTableColumns()
    const owner = item('Owner', {owner: 'hm://owneruid'})
    const spec = item('Spec', {spec: 'hm://owneruid/docs/x'})
    const plain = item('Plain', {})
    for (const row of [owner, spec, plain]) {
      expect(queryTableItemMatchesSearch(row, 'hm://owneruid', descriptors, context)).toBe(row === owner)
      expect(queryTableItemMatchesSearch(row, 'hm://owneruid/docs/x?v=1', descriptors, context)).toBe(row === spec)
    }
  })

  it('matches contains filters by account name and ref key', () => {
    const rows = [item('One', {owner: 'hm://owneruid'}), item('Two', {owner: 'hm://otheruid'})]
    expect(
      filterQueryTableItems(rows, [{columnId: 'metadata:owner', operator: 'contains', value: 'horac'}], context).map(
        (entry) => entry.metadata.name,
      ),
    ).toEqual(['One'])
    expect(
      filterQueryTableItems(
        rows,
        [{columnId: 'metadata:owner', operator: 'contains', value: 'hm://owneruid?v=x'}],
        context,
      ).map((entry) => entry.metadata.name),
    ).toEqual(['One'])
  })
})
