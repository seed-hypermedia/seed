import {describe, expect, it, vi} from 'vitest'
import {HMDocumentInfo} from '@seed-hypermedia/client/hm-types'
import {SortAttribute} from '../../client/.generated/documents/v3alpha/documents_pb'
import {LIST_PAGE_SIZE} from '../../list-all-pages'
import {hmId} from '../../utils/entity-id-url'

vi.mock('../entity', () => ({
  prepareHMDocumentInfo: vi.fn((doc) => doc),
}))

import {createQueryResolver} from '../directory'

function makeEntry(
  overrides: Partial<{
    id: ReturnType<typeof hmId>
    path: string[]
    name: string
    createTime: string
    updateTime: string
    latestChangeTime: string
    latestCommentTime: string
    authors: string[]
    displayPublishTime: string
  }>,
): HMDocumentInfo {
  const path = overrides.path ?? ['projects', 'a']
  return {
    type: 'document',
    id: overrides.id ?? hmId('alice', {path}),
    path,
    authors: overrides.authors ?? [],
    createTime: overrides.createTime ?? '2024-01-01T00:00:00Z',
    updateTime: overrides.updateTime ?? '2024-01-01T00:00:00Z',
    sortTime: new Date(overrides.updateTime ?? '2024-01-01T00:00:00Z'),
    genesis: '',
    version: '',
    breadcrumbs: [],
    activitySummary: {
      latestChangeTime: overrides.latestChangeTime ?? overrides.updateTime ?? '2024-01-01T00:00:00Z',
      latestCommentTime: overrides.latestCommentTime,
      latestCommentId: '',
      commentCount: 0,
      isUnread: false,
    },
    generationInfo: {genesis: '', generation: 0n},
    metadata: {
      name: overrides.name ?? path[path.length - 1] ?? 'Untitled',
      displayPublishTime: overrides.displayPublishTime,
    },
    visibility: 'DEFAULT',
  } as unknown as HMDocumentInfo
}

describe('createQueryResolver', () => {
  it.each([false, true])('keeps the latest generation across pages (older first: %s)', async (olderFirst) => {
    const older = {
      ...makeEntry({path: ['projects', 'republished'], name: 'Research', authors: ['former-author']}),
      generationInfo: {genesis: 'same-genesis', generation: 1n},
    }
    const latest = {
      ...older,
      authors: ['current-author'],
      generationInfo: {genesis: 'same-genesis', generation: 2n},
    }
    // A separate document with the same title must remain in the results.
    const sameTitle = makeEntry({path: ['projects', 'another'], name: 'Research', authors: ['current-author']})
    const listDirectory = vi
      .fn()
      .mockResolvedValueOnce({documents: [olderFirst ? older : latest, sameTitle], nextPageToken: 'next'})
      .mockResolvedValueOnce({documents: [olderFirst ? latest : older], nextPageToken: ''})
    const resolver = createQueryResolver({documents: {listDirectory}} as any)

    const result = await resolver({
      includes: [{space: 'alice', path: '/projects', mode: 'AllDescendants'}],
    })

    expect(listDirectory).toHaveBeenCalledTimes(2)
    expect(listDirectory.mock.calls[1]?.[0].pageToken).toBe('next')
    expect(result?.results).toHaveLength(2)
    expect(result?.results).toEqual(expect.arrayContaining([latest, sameTitle]))
  })

  it('uses listDirectory for children queries, maps supported sort options, and filters the parent document', async () => {
    const parent = makeEntry({id: hmId('alice', {path: ['projects']}), path: ['projects'], name: 'Projects'})
    const childOlder = makeEntry({
      id: hmId('alice', {path: ['projects', 'older']}),
      path: ['projects', 'older'],
      name: 'Older',
      latestChangeTime: '2024-01-01T00:00:00Z',
    })
    const childNewer = makeEntry({
      id: hmId('alice', {path: ['projects', 'newer']}),
      path: ['projects', 'newer'],
      name: 'Newer',
      latestChangeTime: '2024-03-01T00:00:00Z',
    })

    const listDirectory = vi.fn().mockResolvedValue({documents: [parent, childOlder, childNewer]})
    const resolver = createQueryResolver({documents: {listDirectory}} as any)

    const result = await resolver({
      includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
      sort: [{term: 'activity', reverse: true}],
    })

    expect(listDirectory).toHaveBeenCalledWith({
      account: 'alice',
      directoryPath: '/projects',
      recursive: false,
      pageSize: LIST_PAGE_SIZE,
      pageToken: '',
      sortOptions: {
        attribute: SortAttribute.ACTIVITY_TIME,
        descending: true,
      },
    })
    expect(result?.results.map((doc) => doc.metadata.name)).toEqual(['Newer', 'Older'])
  })

  it('filters results by author before sorting', async () => {
    const parent = makeEntry({id: hmId('alice', {path: ['projects']}), path: ['projects'], name: 'Projects'})
    const authoredByAlice = makeEntry({
      id: hmId('alice', {path: ['projects', 'alice']}),
      path: ['projects', 'alice'],
      name: 'Alice',
      authors: ['alice-author', 'co-author'],
      updateTime: '2024-01-01T00:00:00Z',
    })
    const authoredByBob = makeEntry({
      id: hmId('alice', {path: ['projects', 'bob']}),
      path: ['projects', 'bob'],
      name: 'Bob',
      authors: ['bob-author'],
      updateTime: '2024-03-01T00:00:00Z',
    })

    const listDirectory = vi.fn().mockResolvedValue({documents: [parent, authoredByBob, authoredByAlice]})
    const resolver = createQueryResolver({documents: {listDirectory}} as any)

    const result = await resolver({
      includes: [{space: 'alice', path: '/projects', mode: 'AllDescendants'}],
      sort: [{term: 'UpdateTime', reverse: false}],
      filters: [{type: 'Author', uid: 'alice-author'}],
    })

    expect(result?.results.map((doc) => doc.metadata.name)).toEqual(['Alice'])
  })

  it('matches any selected author filter before sorting', async () => {
    const parent = makeEntry({id: hmId('alice', {path: ['projects']}), path: ['projects'], name: 'Projects'})
    const authoredByAlice = makeEntry({
      id: hmId('alice', {path: ['projects', 'alice']}),
      path: ['projects', 'alice'],
      name: 'Alice',
      authors: ['alice-author'],
    })
    const authoredByBob = makeEntry({
      id: hmId('alice', {path: ['projects', 'bob']}),
      path: ['projects', 'bob'],
      name: 'Bob',
      authors: ['bob-author'],
    })
    const authoredByCarol = makeEntry({
      id: hmId('alice', {path: ['projects', 'carol']}),
      path: ['projects', 'carol'],
      name: 'Carol',
      authors: ['carol-author'],
    })

    const listDirectory = vi
      .fn()
      .mockResolvedValue({documents: [parent, authoredByCarol, authoredByBob, authoredByAlice]})
    const resolver = createQueryResolver({documents: {listDirectory}} as any)

    const result = await resolver({
      includes: [{space: 'alice', path: '/projects', mode: 'AllDescendants'}],
      sort: [{term: 'Title', reverse: false}],
      filters: [
        {type: 'Author', uid: 'alice-author'},
        {type: 'Author', uid: 'bob-author'},
      ],
    })

    expect(result?.results.map((doc) => doc.metadata.name)).toEqual(['Alice', 'Bob'])
  })

  it('still uses listDirectory for unsupported server sorts and applies client-side sorting', async () => {
    const parent = makeEntry({id: hmId('alice', {path: ['projects']}), path: ['projects'], name: 'Projects'})
    const older = makeEntry({
      id: hmId('alice', {path: ['projects', 'older']}),
      path: ['projects', 'older'],
      name: 'Older',
      updateTime: '2024-01-01T00:00:00Z',
    })
    const newer = makeEntry({
      id: hmId('alice', {path: ['projects', 'newer']}),
      path: ['projects', 'newer'],
      name: 'Newer',
      updateTime: '2024-03-01T00:00:00Z',
    })

    const listDirectory = vi.fn().mockResolvedValue({documents: [parent, older, newer]})
    const resolver = createQueryResolver({documents: {listDirectory}} as any)

    const result = await resolver({
      includes: [{space: 'alice', path: '/projects', mode: 'AllDescendants'}],
      sort: [{term: 'updated', reverse: true}],
    })

    expect(listDirectory).toHaveBeenCalledWith({
      account: 'alice',
      directoryPath: '/projects',
      recursive: true,
      pageSize: LIST_PAGE_SIZE,
      pageToken: '',
    })
    expect(result?.results.map((doc) => doc.metadata.name)).toEqual(['Newer', 'Older'])
  })
})
