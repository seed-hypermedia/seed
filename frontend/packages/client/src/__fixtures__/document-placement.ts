import type {HMBlockNode} from '../hm-types'

const query = (includes?: unknown[], extra = {}): HMBlockNode => ({
  block: {
    id: 'query',
    type: 'Query',
    attributes: {query: {...extra, ...(includes === undefined ? {} : {includes})}},
  } as any,
  children: [],
})
const text = (children: HMBlockNode[] = []): HMBlockNode => ({
  block: {id: 'text', type: 'Paragraph', text: 'Notes', attributes: {}},
  children,
})

/** Shared contract fixtures used by client policy, view, planner and platform worker tests. */
export const documentPlacementFixtures = [
  {name: 'missing includes', content: [query()], collection: true, covered: true},
  {name: 'empty includes', content: [query([])], collection: true, covered: true},
  {name: 'empty target', content: [query([{}])], collection: true, covered: true},
  {
    name: 'explicit self Children',
    content: [query([{space: 'alice', path: '/parent', mode: 'Children'}])],
    collection: true,
    covered: true,
  },
  {name: 'relative self', content: [query([{path: '/parent'}])], collection: true, covered: true},
  {name: 'relative other path', content: [query([{path: '/elsewhere'}])], collection: false, covered: false},
  {name: 'nested self query', content: [text([query([{}])])], collection: false, covered: true},
  {name: 'multiple includes with self', content: [query([{path: '/elsewhere'}, {}])], collection: false, covered: true},
  {
    name: 'multiple other includes',
    content: [query([{path: '/elsewhere'}, {space: 'bob', path: '/parent'}])],
    collection: false,
    covered: false,
  },
  {name: 'self AllDescendants', content: [query([{mode: 'AllDescendants'}])], collection: true, covered: true},
  {
    name: 'ancestor AllDescendants',
    content: [query([{space: 'alice', path: '', mode: 'AllDescendants'}])],
    collection: false,
    covered: true,
  },
  {
    name: 'ancestor Children',
    content: [query([{space: 'alice', path: '', mode: 'Children'}])],
    collection: false,
    covered: false,
  },
  {
    name: 'filtered sorted limited Collection',
    content: [
      query([{}], {limit: 1, sort: [{term: 'updated', reverse: true}], filters: [{term: 'archived', value: false}]}),
    ],
    collection: true,
    covered: true,
  },
  {name: 'ordinary text with self query', content: [text(), query([{}])], collection: false, covered: true},
]
