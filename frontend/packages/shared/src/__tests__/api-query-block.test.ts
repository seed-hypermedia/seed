import {describe, expect, it, vi} from 'vitest'
import {HMDocumentInfo} from '@seed-hypermedia/client/hm-types'
import {QueryBlock} from '../api-query-block'
import {MAX_REDIRECT_HOPS} from '../redirects'
import {hmId} from '../utils/entity-id-url'

vi.mock('../models/entity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../models/entity')>()
  return {
    ...actual,
    prepareHMDocumentInfo: vi.fn((doc) => doc),
  }
})

const queryTarget = hmId('alice', {path: ['projects']})
const docA = hmId('alice', {path: ['projects', 'a'], version: 'v1', latest: true})
const docB = hmId('alice', {path: ['projects', 'b'], version: 'v2', latest: true})

const resultA: HMDocumentInfo = {
  type: 'document',
  id: docA,
  path: ['projects', 'a'],
  authors: ['author-a'],
  createTime: {seconds: 1, nanos: 0},
  updateTime: {seconds: 1, nanos: 0},
  sortTime: new Date('2024-01-01T00:00:00Z'),
  genesis: 'genesis-a',
  version: 'v1',
  breadcrumbs: [],
  activitySummary: {
    latestCommentTime: undefined,
    latestCommentId: '',
    commentCount: 2,
    latestChangeTime: {seconds: 1, nanos: 0},
    isUnread: false,
  },
  generationInfo: {generation: 0n, genesis: 'genesis-a'},
  metadata: {name: 'Doc A'},
  visibility: 'DEFAULT',
}

const resultB: HMDocumentInfo = {
  type: 'document',
  id: docB,
  path: ['projects', 'b'],
  authors: ['author-b'],
  createTime: {seconds: 2, nanos: 0},
  updateTime: {seconds: 2, nanos: 0},
  sortTime: new Date('2024-01-02T00:00:00Z'),
  genesis: 'genesis-b',
  version: 'v2',
  breadcrumbs: [],
  activitySummary: {
    latestCommentTime: undefined,
    latestCommentId: '',
    commentCount: 0,
    latestChangeTime: {seconds: 2, nanos: 0},
    isUnread: false,
  },
  generationInfo: {generation: 0n, genesis: 'genesis-b'},
  metadata: {name: 'Doc B'},
  visibility: 'DEFAULT',
}

describe('QueryBlock.getData', () => {
  it('returns documents without retrying every author when the account batch fails', async () => {
    const documents = {
      queryDocuments: vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''}),
      getDocumentInfo: vi.fn().mockResolvedValue({}),
      batchGetAccounts: vi.fn().mockRejectedValue(new Error('offline')),
      getAccount: vi.fn(),
    }
    const result = await QueryBlock.getData(
      {documents} as any,
      {query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]}},
      undefined as any,
    )
    expect(result?.results).toHaveLength(2)
    expect(result?.accountsMetadata).toEqual({})
    expect(documents.getAccount).not.toHaveBeenCalled()
  })

  it('keeps documents and other labels when resolving one author alias fails', async () => {
    const documents = {
      queryDocuments: vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''}),
      getDocumentInfo: vi.fn().mockResolvedValue({}),
      batchGetAccounts: vi.fn().mockResolvedValue({accounts: {'author-a': {aliasAccount: 'alias'}}, errors: {}}),
      getAccount: vi.fn(async ({id}) => {
        if (id === 'author-a') return {aliasAccount: 'alias'}
        if (id === 'alias') throw new Error('temporarily unavailable')
        return {profile: {name: 'Author B'}}
      }),
    }
    const result = await QueryBlock.getData(
      {documents} as any,
      {query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]}},
      undefined as any,
    )
    expect(documents.getAccount).toHaveBeenCalledWith({id: 'alias'})
    expect(result?.results).toHaveLength(2)
    expect(result?.accountsMetadata).toEqual({'author-b': {id: hmId('author-b'), metadata: {name: 'Author B'}}})
  })

  it('resolves results via QueryDocuments and returns only the fields needed by rendering', async () => {
    const queryDocuments = vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''})

    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const getDocumentInfo = vi.fn().mockResolvedValue({
      metadata: {
        toJson: () => ({name: 'Projects'}),
      },
    })
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo,
        getAccount: vi.fn(),
        batchGetAccounts: vi.fn().mockResolvedValue({
          accounts: {
            'author-a': {
              profile: {name: 'Author A', icon: 'author-a.png'},
              homeDocumentInfo: {version: 'va'},
            },
          },
          errors: {},
        }),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {
          includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
          sort: [{term: 'updated', reverse: true}],
          limit: 1,
        },
      },
      undefined as any,
    )

    expect(result).toEqual({
      queryTargetName: 'Projects',
      in: queryTarget,
      mode: 'Children',
      results: [resultA],
      totalMatches: 2,
      filterOptions: expect.objectContaining({title: {type: 'text', values: ['Doc A', 'Doc B']}}),
      interactionSummaries: {
        [docA.id]: {
          comments: 2,
          children: 0,
          authorUids: [],
        },
      },
      accountsMetadata: {
        'author-a': {id: hmId('author-a', {version: 'va'}), metadata: {name: 'Author A', icon: 'author-a.png'}},
      },
    })

    expect(queryDocuments).toHaveBeenCalledTimes(1)
    expect(grpcClient.documents.getDocumentInfo).toHaveBeenCalledWith({
      account: queryTarget.uid,
      path: '/projects',
    })
    // Common path: getDocumentInfo succeeded, so the redirect walk never ran.
    expect(getDocumentInfo).toHaveBeenCalledTimes(1)
    expect(grpcClient.documents.batchGetAccounts).toHaveBeenCalledWith({ids: ['author-a']})
    expect(grpcClient.documents.getAccount).not.toHaveBeenCalled()
    expect(consoleInfoSpy).toHaveBeenCalledTimes(1)
    expect(consoleInfoSpy.mock.calls[0]?.[0]).toBe('[QueryBlock perf]')

    const perfSummary = JSON.parse(String(consoleInfoSpy.mock.calls[0]?.[1]))
    expect(perfSummary.status).toBe('success')
    expect(perfSummary.resolvedItemCount).toBe(2)
    expect(perfSummary.returnedItemCount).toBe(1)
    expect(perfSummary.visibleContributorCount).toBe(1)
    expect(perfSummary.grpcRequests.byMethod['documents.queryDocuments'].count).toBe(1)
    expect(perfSummary.grpcRequests.byMethod['documents.getDocumentInfo'].count).toBe(1)
    expect(perfSummary.grpcRequests.byMethod['documents.batchGetAccounts'].count).toBe(1)

    consoleInfoSpy.mockRestore()
  })

  it.each([true, false])(
    'preserves server activity order across pages before limiting (descending=%s)',
    async (descending) => {
      // A comment makes A newer even though B has a later content-change timestamp.
      const commented = {
        ...resultA,
        authors: [],
        activitySummary: {...resultA.activitySummary, latestCommentTime: {seconds: 3, nanos: 0}},
      }
      const updated = {...resultB, authors: []}
      const ordered = descending ? [commented, updated] : [updated, commented]
      const grpcClient = {
        documents: {
          queryDocuments: vi
            .fn()
            .mockResolvedValueOnce({documents: [ordered[0]], nextPageToken: 'next'})
            .mockResolvedValueOnce({documents: [ordered[1]], nextPageToken: ''}),
          getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        },
      } as any
      const result = await QueryBlock.getData(
        grpcClient,
        {
          query: {
            includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
            sort: [{term: 'activity', reverse: descending}],
            limit: 1,
          },
        },
        undefined as any,
      )
      expect(result?.results).toEqual([ordered[0]])
      expect(result?.totalMatches).toBe(2)
    },
  )

  it('matches any saved authors before building filter options, counting or limiting', async () => {
    const documents = {
      queryDocuments: vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''}),
      getDocumentInfo: vi.fn().mockResolvedValue({}),
      batchGetAccounts: vi.fn().mockResolvedValue({accounts: {'author-b': {profile: {name: 'Author B'}}}, errors: {}}),
    }
    const result = await QueryBlock.getData(
      {documents} as any,
      {
        query: {
          includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
          filters: [
            {type: 'Author', uid: 'unknown'},
            {type: 'Author', uid: 'author-b'},
          ],
          limit: 1,
        },
      },
      undefined as any,
    )
    expect(result?.results).toEqual([resultB])
    expect(result?.totalMatches).toBe(1)
    expect(result?.filterOptions?.title?.values).toEqual(['Doc B'])
  })

  it('applies temporary viewer search before the saved result limit', async () => {
    const queryDocuments = vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''})
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts: vi.fn().mockResolvedValue({
          accounts: {'author-b': {profile: {name: 'Author B'}, homeDocumentInfo: {version: 'vb'}}},
          errors: {},
        }),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {
          includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
          limit: 1,
        },
        viewer: {search: 'doc b'},
      },
      undefined as any,
    )

    expect(result?.results).toEqual([resultB])
    expect(result?.totalMatches).toBe(1)
    expect(result?.filterOptions?.title?.values).toEqual(['Doc A', 'Doc B'])
    consoleInfoSpy.mockRestore()
  })

  it('applies temporary viewer filters before the saved result limit', async () => {
    const queryDocuments = vi.fn().mockResolvedValue({documents: [resultA, resultB], nextPageToken: ''})
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts: vi.fn().mockResolvedValue({
          accounts: {'author-b': {profile: {name: 'Author B'}, homeDocumentInfo: {version: 'vb'}}},
          errors: {},
        }),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {
          includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
          limit: 1,
        },
        viewer: {filters: [{columnId: 'comments', operator: 'equals', value: '0'}]},
      },
      undefined as any,
    )

    expect(result?.results).toEqual([resultB])
    expect(result?.totalMatches).toBe(1)
    expect(result?.filterOptions?.title?.values).toEqual(['Doc A', 'Doc B'])
    consoleInfoSpy.mockRestore()
  })

  it.each(['Children', 'AllDescendants'] as const)('keeps option values within %s scope across pages', async (mode) => {
    const nested = {
      ...resultA,
      id: hmId('alice', {path: ['projects', 'a', 'nested']}),
      path: ['projects', 'a', 'nested'],
      metadata: {name: 'Nested'},
    }
    const outside = {
      ...resultA,
      id: hmId('alice', {path: ['projects-other', 'outside']}),
      path: ['projects-other', 'outside'],
      metadata: {name: 'Outside'},
    }
    const target = {...resultA, id: queryTarget, path: ['projects'], metadata: {name: 'Target'}}
    const grpcClient = {
      documents: {
        queryDocuments: vi
          .fn()
          .mockResolvedValueOnce({documents: [resultA, target, outside], nextPageToken: 'next'})
          .mockResolvedValueOnce({documents: [resultB, nested], nextPageToken: ''}),
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
      },
    } as any
    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {includes: [{space: 'alice', path: '/projects', mode}], limit: 1},
        viewer: {search: 'no matches'},
      },
      undefined as any,
    )
    expect(result?.results).toEqual([])
    expect(result?.filterOptions?.title?.values).toEqual(
      mode === 'Children' ? ['Doc A', 'Doc B'] : ['Doc A', 'Doc B', 'Nested'],
    )
  })

  it('loads metadata for accounts referenced by attributes, not just authors', async () => {
    const owned = {
      ...resultA,
      metadata: {
        name: 'Owned',
        Owner: 'hm://owner-only',
        Reviewers: ['hm://reviewer'],
        Status: 'To Do',
        Spec: 'hm://alice/projects/spec',
      },
    }
    const batchGetAccounts = vi.fn().mockResolvedValue({
      accounts: {
        'author-a': {profile: {name: 'Author A'}, homeDocumentInfo: {version: 'va'}},
        'owner-only': {profile: {name: 'Owner'}, homeDocumentInfo: {version: 'vo'}},
        reviewer: {profile: {name: 'Reviewer'}, homeDocumentInfo: {version: 'vr'}},
      },
      errors: {},
    })
    const batchGetDocumentInfo = vi.fn().mockResolvedValue({documents: []})
    const grpcClient = {
      documents: {
        queryDocuments: vi.fn().mockResolvedValue({documents: [owned], nextPageToken: ''}),
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts,
        batchGetDocumentInfo,
      },
    } as any
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await QueryBlock.getData(
      grpcClient,
      {query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]}},
      undefined as any,
    )

    // Metadata account refs are resolved first (for labels), then any missing
    // accounts referenced by the visible results.
    expect(batchGetAccounts.mock.calls.map((call) => call[0])).toEqual([
      {ids: ['owner-only', 'reviewer']},
      {ids: ['author-a']},
    ])
    expect(batchGetDocumentInfo).toHaveBeenCalledWith({requests: [{account: 'alice', path: '/projects/spec'}]})
    expect(result?.accountsMetadata['owner-only']).toEqual({
      id: hmId('owner-only', {version: 'vo'}),
      metadata: {name: 'Owner'},
    })
    expect(result?.accountsMetadata.reviewer?.metadata?.name).toBe('Reviewer')
    consoleInfoSpy.mockRestore()
  })

  it('searches by resolved account names across the whole collection, beyond the visible page', async () => {
    const ownedA = {...resultA, metadata: {name: 'Doc A', Owner: 'hm://owner-a'}}
    const ownedB = {...resultB, metadata: {name: 'Doc B', Owner: 'hm://owner-b'}}
    const names: Record<string, string> = {
      'owner-a': 'Alice',
      'owner-b': 'Horacio',
      'author-a': 'Author A',
      'author-b': 'Author B',
    }
    const batchGetAccounts = vi.fn().mockImplementation(({ids}: {ids: string[]}) =>
      Promise.resolve({
        accounts: Object.fromEntries(ids.map((id) => [id, {profile: {name: names[id]}, homeDocumentInfo: {}}])),
        errors: {},
      }),
    )
    const grpcClient = {
      documents: {
        queryDocuments: vi.fn().mockResolvedValue({documents: [ownedA, ownedB], nextPageToken: ''}),
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts,
      },
    } as any
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}], limit: 1},
        viewer: {search: 'horac'},
      },
      undefined as any,
    )

    expect(result?.results).toEqual([ownedB])
    expect(result?.totalMatches).toBe(1)
    expect(result?.filterOptions?.['metadata:Owner']).toEqual({
      type: 'text',
      values: ['hm://owner-a', 'hm://owner-b'],
      labels: {'hm://owner-a': 'Alice', 'hm://owner-b': 'Horacio'},
    })
    // Only the visible result's authors and account refs are returned.
    expect(Object.keys(result?.accountsMetadata ?? {}).sort()).toEqual(['author-b', 'owner-b'])
    consoleInfoSpy.mockRestore()
  })

  it('resolves document reference labels via batchGetDocumentInfo', async () => {
    const owned = {...resultA, metadata: {name: 'Doc A', Spec: 'hm://alice/projects/spec'}}
    const batchGetDocumentInfo = vi.fn().mockResolvedValue({
      documents: [
        {
          account: 'alice',
          path: '/projects/spec',
          metadata: {toJson: () => ({name: 'Spec Document'})},
        },
      ],
    })
    const batchGetAccounts = vi.fn().mockImplementation(({ids}: {ids: string[]}) =>
      Promise.resolve({
        accounts: Object.fromEntries(ids.map((id) => [id, {profile: {name: id}, homeDocumentInfo: {}}])),
        errors: {},
      }),
    )
    const grpcClient = {
      documents: {
        queryDocuments: vi.fn().mockResolvedValue({documents: [owned], nextPageToken: ''}),
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts,
        batchGetDocumentInfo,
      },
    } as any
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]},
        viewer: {search: 'spec doc'},
      },
      undefined as any,
    )

    expect(batchGetDocumentInfo).toHaveBeenCalledWith({requests: [{account: 'alice', path: '/projects/spec'}]})
    expect(result?.results).toEqual([owned])
    expect(result?.filterOptions?.['metadata:Spec']?.labels).toEqual({'hm://alice/projects/spec': 'Spec Document'})
    consoleInfoSpy.mockRestore()
  })

  it('falls back to per-document lookups and keeps resolvable labels when the batch fails', async () => {
    const owned = {
      ...resultA,
      metadata: {name: 'Doc A', Spec: 'hm://alice/projects/spec', Related: 'hm://alice/projects/missing'},
    }
    const batchGetAccounts = vi.fn().mockImplementation(({ids}: {ids: string[]}) =>
      Promise.resolve({
        accounts: Object.fromEntries(ids.map((id) => [id, {profile: {name: id}, homeDocumentInfo: {}}])),
        errors: {},
      }),
    )
    // getDocumentInfo also serves the query target name, so distinguish by path.
    const getDocumentInfo = vi.fn().mockImplementation(({path}: {path: string}) => {
      if (path === '/projects') return Promise.resolve({metadata: {toJson: () => ({name: 'Projects'})}})
      if (path === '/projects/spec') return Promise.resolve({metadata: {toJson: () => ({name: 'Spec Document'})}})
      return Promise.reject(new Error('not found'))
    })
    const grpcClient = {
      documents: {
        queryDocuments: vi.fn().mockResolvedValue({documents: [owned], nextPageToken: ''}),
        getDocumentInfo,
        batchGetAccounts,
        batchGetDocumentInfo: vi.fn().mockRejectedValue(new Error('batch unavailable')),
      },
    } as any
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]},
        viewer: {search: 'spec doc'},
      },
      undefined as any,
    )

    expect(result?.results).toEqual([owned])
    expect(result?.filterOptions?.['metadata:Spec']?.labels).toEqual({'hm://alice/projects/spec': 'Spec Document'})
    expect(result?.filterOptions?.['metadata:Related']).toEqual({type: 'text', values: ['hm://alice/projects/missing']})
    consoleInfoSpy.mockRestore()
  })

  it('does not fall back to home document metadata for a person name/icon when the profile is missing', async () => {
    const queryDocuments = vi.fn().mockResolvedValue({documents: [resultA], nextPageToken: ''})
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const homeMetadata = {toJson: () => ({name: 'Home Name', icon: 'home-icon'})}
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo: vi.fn().mockResolvedValue({metadata: {toJson: () => ({name: 'Projects'})}}),
        batchGetAccounts: vi.fn().mockResolvedValue({
          accounts: {
            'author-a': {
              // No profile fields; home document carries name/icon, which must be ignored.
              homeDocumentInfo: {version: 'va', metadata: homeMetadata},
            },
          },
          errors: {},
        }),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {
        query: {
          includes: [{space: 'alice', path: '/projects', mode: 'Children'}],
          sort: [{term: 'updated', reverse: true}],
          limit: 1,
        },
      },
      undefined as any,
    )

    expect(result?.accountsMetadata['author-a']).toEqual({
      id: hmId('author-a', {version: 'va'}),
      metadata: {},
    })
    consoleInfoSpy.mockRestore()
  })

  it('returns null when there is no resolvable target and still logs perf data', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const result = await QueryBlock.getData(
      {} as any,
      {
        query: {
          includes: [{space: '', path: '', mode: 'Children'}],
        },
      },
      undefined as any,
    )

    expect(result).toBeNull()
    expect(consoleInfoSpy).toHaveBeenCalledTimes(1)

    const perfSummary = JSON.parse(String(consoleInfoSpy.mock.calls[0]?.[1]))
    expect(perfSummary.status).toBe('empty')
    expect(perfSummary.returnedItemCount).toBe(0)
    expect(perfSummary.grpcRequests.totalCount).toBe(0)

    consoleInfoSpy.mockRestore()
  })

  /**
   * Extracts the pathMatch path from a QueryDocumentsRequest built by
   * queryToQueryDocumentsRequest. The request's filter is an `and` whose
   * second child is a pathMatch with `prefix: true`.
   */
  function pathMatchPathOf(request: any): string {
    const and = request?.filter?.filter?.value
    const pathMatch = and?.filters?.find((f: any) => f?.filter?.case === 'pathMatch')?.filter?.value
    return pathMatch?.path ?? ''
  }

  it('follows a move redirect so the query targets the new path', async () => {
    const newId = hmId('alice', {path: ['new']})
    const child = {
      ...resultA,
      authors: [],
      id: hmId('alice', {path: ['new', 'child']}),
      path: ['new', 'child'],
      metadata: {name: 'New Child'},
    }
    const staleRedirectDoc = {
      ...resultA,
      authors: [],
      id: hmId('alice', {path: ['old', 'stale']}),
      path: ['old', 'stale'],
      metadata: {name: 'Stale'},
    }
    const queryDocuments = vi.fn().mockResolvedValue({documents: [child, staleRedirectDoc], nextPageToken: ''})
    const getDocumentInfo = vi
      .fn()
      .mockResolvedValueOnce({redirectInfo: {account: 'bob', path: '/bridge', republish: false}})
      .mockResolvedValueOnce({redirectInfo: {account: 'alice', path: '/new', republish: false}})
      .mockResolvedValueOnce({metadata: {toJson: () => ({name: 'New'})}})
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo,
        batchGetAccounts: vi.fn().mockResolvedValue({accounts: {}, errors: {}}),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {query: {includes: [{space: 'alice', path: '/old', mode: 'Children'}]}},
      undefined as any,
    )

    // The query target resolved through the move redirect to /new.
    expect(result?.in).toEqual(newId)
    // Only the child under /new is returned; the stale /old doc is filtered out.
    expect(result?.results).toEqual([child])
    expect(result?.queryTargetName).toBe('New')
    // The QueryDocuments request targeted the resolved path, not the stale one.
    expect(queryDocuments).toHaveBeenCalledTimes(1)
    expect(pathMatchPathOf(queryDocuments.mock.calls[0]?.[0])).toBe('/new')
    expect(getDocumentInfo.mock.calls.map(([request]) => request)).toEqual([
      {account: 'alice', path: '/old'},
      {account: 'bob', path: '/bridge'},
      {account: 'alice', path: '/new'},
    ])
    consoleInfoSpy.mockRestore()
  })

  it('does not follow a republish redirect (the republish keeps its own children)', async () => {
    const oldId = hmId('alice', {path: ['old']})
    const child = {
      ...resultA,
      authors: [],
      id: hmId('alice', {path: ['old', 'child']}),
      path: ['old', 'child'],
      metadata: {name: 'Old Child'},
    }
    const queryDocuments = vi.fn().mockResolvedValue({documents: [child], nextPageToken: ''})
    const getDocumentInfo = vi.fn().mockResolvedValue({
      metadata: {toJson: () => ({name: 'Old'})},
      redirectInfo: {account: 'alice', path: '/new', republish: true},
    })
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const grpcClient = {
      documents: {
        queryDocuments,
        getDocumentInfo,
        batchGetAccounts: vi.fn().mockResolvedValue({accounts: {}, errors: {}}),
      },
    } as any

    const result = await QueryBlock.getData(
      grpcClient,
      {query: {includes: [{space: 'alice', path: '/old', mode: 'Children'}]}},
      undefined as any,
    )

    // A republish keeps its own address, so the target stays /old.
    expect(result?.in).toEqual(oldId)
    expect(result?.queryTargetName).toBe('Old')
    expect(queryDocuments).toHaveBeenCalledTimes(1)
    expect(pathMatchPathOf(queryDocuments.mock.calls[0]?.[0])).toBe('/old')
    // The common path: getDocumentInfo succeeded, so the redirect walk never ran.
    expect(getDocumentInfo).toHaveBeenCalledTimes(1)
    expect(getDocumentInfo).toHaveBeenCalledWith({account: 'alice', path: '/old'})
    consoleInfoSpy.mockRestore()
  })

  it.each(['cycle', 'limit'] as const)('bounds an indexed move chain at a %s', async (reason) => {
    const getDocumentInfo = vi.fn(async ({path}: {path: string}) => ({
      redirectInfo: {
        account: 'alice',
        path: reason === 'cycle' && path === '/1' ? '/0' : '/' + (Number(path.slice(1)) + 1),
        republish: false,
      },
    }))
    const queryDocuments = vi.fn().mockResolvedValue({documents: [], nextPageToken: ''})
    const result = await QueryBlock.getData(
      {documents: {getDocumentInfo, queryDocuments}} as any,
      {query: {includes: [{space: 'alice', path: '/0', mode: 'Children'}]}},
      undefined as any,
    )
    expect(result?.in).toEqual(hmId('alice', {path: ['0']}))
    expect(getDocumentInfo).toHaveBeenCalledTimes(reason === 'cycle' ? 2 : MAX_REDIRECT_HOPS + 1)
    expect(pathMatchPathOf(queryDocuments.mock.calls[0]?.[0])).toBe('/0')
  })

  it('returns an empty result for a query with no includes', async () => {
    const result = await QueryBlock.getData({} as any, {query: {includes: []}}, undefined as any)
    expect(result).toBeNull()
  })
})
