import {QueryClient, QueryObserver} from '@tanstack/react-query'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {queryKeys} from '@shm/shared/models/query-keys'

// ---- Mocks for heavy Electron/gRPC deps ----

const appInvalidateQueriesMock = vi.fn()

vi.mock('../app-invalidation', () => ({
  appInvalidateQueries: appInvalidateQueriesMock,
}))

vi.mock('../app-focus', () => ({
  isAnyWindowFocused: () => true,
  onAppFocusChange: vi.fn(),
}))

vi.mock('../app-trpc', () => ({
  t: {
    procedure: {
      input: vi.fn().mockReturnThis(),
      query: vi.fn().mockReturnThis(),
      mutation: (handler: unknown) => handler,
      subscription: vi.fn().mockReturnThis(),
    },
    router: vi.fn((routes: any) => routes),
  },
}))

vi.mock('@/grpc-client', () => ({
  grpcClient: {
    activityFeed: {listEvents: vi.fn()},
    entities: {discoverEntity: vi.fn()},
    resources: {getResource: vi.fn()},
    documents: {getContact: vi.fn()},
    comments: {getComment: vi.fn().mockRejectedValue(new Error('not mocked'))},
    daemon: {},
    networking: {},
  },
}))

async function getGrpcClientMock() {
  const {grpcClient} = await import('@/grpc-client')
  return grpcClient as any
}

// ---- Helpers to build test events ----

async function loadModule() {
  const mod = await import('../app-sync')
  return mod
}

function makeBlobEvent(blobType: string, resource: string, author: string = 'z6MkAuthor', extraAttrs = '') {
  // We build a plain object that matches the Event shape consumed by processEvents.
  // The real Event class uses a `case`/`value` discriminated union via protobuf-es.
  return {
    data: {
      case: 'newBlob' as const,
      value: {
        cid: `bafytest-${blobType.toLowerCase()}`,
        blobType,
        author,
        resource,
        extraAttrs,
        blobId: BigInt(1),
        isPinned: false,
      },
    },
  } as any
}

describe('activity event processing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  describe('extractResource', () => {
    it('extracts resource from newBlob event', async () => {
      const {extractResource} = await loadModule()
      const event = makeBlobEvent('Ref', 'hm://z6MkOwner/some-path?v=abc')
      expect(extractResource(event)).toBe('hm://z6MkOwner/some-path')
    }, 30000)

    it('returns null for events with empty resource', async () => {
      const {extractResource} = await loadModule()
      const event = makeBlobEvent('Ref', '')
      expect(extractResource(event)).toBeNull()
    })
  })

  describe('getUnconditionalInvalidations', () => {
    const expectedProfileInvalidations = [
      [queryKeys.ACCOUNT],
      [queryKeys.LIST_ACCOUNTS],
      [queryKeys.DOCUMENT_COLLABORATORS],
      [queryKeys.SEARCH],
      [queryKeys.ACTIVITY_FEED],
      [queryKeys.FEED],
      [queryKeys.LIST_ROOT_DOCUMENTS],
      [queryKeys.ROOT_DOCUMENTS],
    ]

    it('returns account, collaborator, and name/avatar-ripple invalidations for Profile events', async () => {
      const {getUnconditionalInvalidations} = await loadModule()
      const event = makeBlobEvent('Profile', 'hm://z6MkUser123')
      expect(getUnconditionalInvalidations(event)).toEqual(expectedProfileInvalidations)
    })

    it('returns empty for non-Profile non-Capability events', async () => {
      const {getUnconditionalInvalidations} = await loadModule()
      expect(getUnconditionalInvalidations(makeBlobEvent('Ref', 'hm://z6MkOwner/doc'))).toEqual([])
      expect(getUnconditionalInvalidations(makeBlobEvent('Comment', 'hm://z6MkOwner/doc'))).toEqual([])
      expect(getUnconditionalInvalidations(makeBlobEvent('Contact', 'hm://z6MkOwner'))).toEqual([])
    })

    it('returns collaborator invalidation for Capability events', async () => {
      const {getUnconditionalInvalidations} = await loadModule()
      expect(getUnconditionalInvalidations(makeBlobEvent('Capability', 'hm://z6MkOwner/doc'))).toEqual([
        [queryKeys.CAPABILITIES, 'z6MkOwner'],
        [queryKeys.DOCUMENT_COLLABORATORS, 'z6MkOwner'],
      ])
    })

    it('returns the same blanket invalidations regardless of resource', async () => {
      const {getUnconditionalInvalidations} = await loadModule()
      // Aliases make per-uid targeting unreliable, so Profile events blanket-invalidate
      const event = makeBlobEvent('Profile', 'hm://z6MkUser?v=abc')
      expect(getUnconditionalInvalidations(event)).toEqual(expectedProfileInvalidations)
    })
  })

  describe('processEvents integration', () => {
    it('refreshes active collection results when a comment arrives', async () => {
      const {processEvents} = await loadModule()
      const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
      const queryKey = [queryKeys.QUERY_BLOCK, {sort: [{term: 'activity', reverse: true}]}]
      let documents = ['recent-update', 'old-document']
      const queryFn = async () => documents
      await client.fetchQuery({queryKey, queryFn})
      const observer = new QueryObserver(client, {queryKey, queryFn})
      const unsubscribe = observer.subscribe(() => {})
      const pendingInvalidations: Promise<void>[] = []
      appInvalidateQueriesMock.mockImplementation((key) => {
        pendingInvalidations.push(client.invalidateQueries({queryKey: key}))
      })

      try {
        documents = ['old-document', 'recent-update']
        processEvents([
          makeBlobEvent(
            'Comment',
            'hm://z6MkAuthor/comment',
            'z6MkAuthor',
            JSON.stringify({target: 'hm://z6MkOwner/old-document'}),
          ),
        ])
        await Promise.all(pendingInvalidations)
        expect(client.getQueryData(queryKey)).toEqual(['old-document', 'recent-update'])
      } finally {
        unsubscribe()
        client.clear()
        appInvalidateQueriesMock.mockReset()
      }
    })

    describe('account list', () => {
      const orderInvalidations = () =>
        appInvalidateQueriesMock.mock.calls.filter(
          (call) => JSON.stringify(call[0]) === JSON.stringify([queryKeys.LIST_ACCOUNTS]),
        ).length
      const comment = () =>
        makeBlobEvent(
          'Comment',
          'hm://z6MkAuthor/comment',
          'z6MkAuthor',
          JSON.stringify({target: 'hm://z6MkOwner/doc'}),
        )

      beforeEach(() => {
        vi.useFakeTimers()
      })
      afterEach(() => {
        vi.useRealTimers()
      })

      it('is refreshed at once by a document change and by a comment', async () => {
        const {processEvents} = await loadModule()
        processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner/doc?v=abc')])
        expect(orderInvalidations()).toBe(1)

        vi.resetModules()
        appInvalidateQueriesMock.mockClear()
        const fresh = await loadModule()
        fresh.processEvents([comment()])
        expect(orderInvalidations()).toBe(1)
      })

      it('is refreshed by a deleted document, which moves its space too', async () => {
        const {processEvents} = await loadModule()
        processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner/doc', 'z6MkOwner', JSON.stringify({tombstone: true}))])
        expect(orderInvalidations()).toBe(1)
      })

      it('is left alone by blobs that do not move a space', async () => {
        const {processEvents} = await loadModule()
        processEvents([makeBlobEvent('Contact', 'hm://z6MkOwner'), makeBlobEvent('DagPB', '')])
        expect(orderInvalidations()).toBe(0)
      })

      it('is refreshed by a capability, which lets the daemon index documents it was holding back', async () => {
        const {processEvents} = await loadModule()
        processEvents([makeBlobEvent('Capability', 'hm://z6MkOwner/doc')])
        expect(orderInvalidations()).toBe(1)
      })

      it('merges a burst into one refresh that still reports the last change', async () => {
        const {processEvents} = await loadModule()
        processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner/a')])
        expect(orderInvalidations()).toBe(1)

        // A sync keeps delivering: nothing more goes out until the interval ends.
        for (let i = 0; i < 4; i++) {
          await vi.advanceTimersByTimeAsync(1_000)
          processEvents([makeBlobEvent('Ref', `hm://z6MkOwner/b${i}`), comment()])
        }
        expect(orderInvalidations()).toBe(1)

        await vi.advanceTimersByTimeAsync(1_000)
        expect(orderInvalidations()).toBe(2)

        // The burst is over: no refresh without a change.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(orderInvalidations()).toBe(2)

        // And the next change after the quiet stretch is immediate again.
        processEvents([comment()])
        expect(orderInvalidations()).toBe(3)
      })
    })

    it('ripples profile invalidations across account, collaborators, search, and feed', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Profile', 'hm://z6MkProfileUser')])
      // Blanket [ACCOUNT] prefix catches aliases (A→B means [ACCOUNT, A] stores B's data)
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACCOUNT])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ACCOUNTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS])
      // Mention picker and global search show account names — invalidate so they refetch
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.SEARCH])
      // Feed rows display author names/avatars derived from the profile
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACTIVITY_FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ROOT_DOCUMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ROOT_DOCUMENTS])
    })

    it('blanket-invalidates account-derived queries once even for multiple Profile events', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Profile', 'hm://z6MkUserA'), makeBlobEvent('Profile', 'hm://z6MkUserB')])
      // Single blanket invalidation covers both profiles + any aliases
      const accountCalls = appInvalidateQueriesMock.mock.calls.filter(
        (call) => Array.isArray(call[0]) && call[0].length === 1 && call[0][0] === queryKeys.ACCOUNT,
      )
      expect(accountCalls).toHaveLength(1)
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ACCOUNTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS])
    })

    it('leaves the root-document caches alone for child Ref events', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner/doc?v=abc')])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.QUERY_BLOCK])
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.LIST_ROOT_DOCUMENTS])
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.ROOT_DOCUMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACTIVITY_FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.FEED])
    })

    it('invalidates root-document caches for root Ref events', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner?v=abc')])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ROOT_DOCUMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ROOT_DOCUMENTS])
    })

    it('does not invalidate search for a plain Ref (new document / new version)', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Ref', 'hm://z6MkOwner/doc?v=abc', 'z6MkOwner', JSON.stringify({generation: 1}))])
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.SEARCH])
    })

    it('invalidates search for a tombstone Ref (deleted document)', async () => {
      const {processEvents} = await loadModule()
      processEvents([
        makeBlobEvent(
          'Ref',
          'hm://z6MkOwner/doc',
          'z6MkOwner',
          JSON.stringify({tombstone: true, generation: 1779287923338}),
        ),
      ])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.SEARCH])
    })

    it('invalidates search only once for a batch with several tombstone Refs', async () => {
      const {processEvents} = await loadModule()
      processEvents([
        makeBlobEvent('Ref', 'hm://z6MkOwner/a', 'z6MkOwner', JSON.stringify({tombstone: true})),
        makeBlobEvent('Ref', 'hm://z6MkOwner/b', 'z6MkOwner', JSON.stringify({tombstone: true})),
      ])
      const searchCalls = appInvalidateQueriesMock.mock.calls.filter(
        (call) => Array.isArray(call[0]) && call[0].length === 1 && call[0][0] === queryKeys.SEARCH,
      )
      expect(searchCalls).toHaveLength(1)
    })

    it('falls back to broad listing invalidations for malformed Ref resources', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Ref', 'not-an-hm-url')])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ROOT_DOCUMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ROOT_DOCUMENTS])
    })

    it('targets string-keyed comment caches for Comment events when target and author are known', async () => {
      const {processEvents} = await loadModule()
      processEvents([
        makeBlobEvent(
          'Comment',
          'hm://z6MkCommentAuthor/comment-tsid',
          'z6MkCommentAuthor',
          JSON.stringify({target: 'hm://z6MkOwner/doc'}),
        ),
      ])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COMMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_DISCUSSION])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.BLOCK_DISCUSSIONS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.COMMENTS, 'hm://z6MkOwner/doc'])
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.COMMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.AUTHORED_COMMENTS, 'hm://z6MkCommentAuthor'])
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.AUTHORED_COMMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([
        queryKeys.DOCUMENT_INTERACTION_SUMMARY,
        'hm://z6MkOwner/doc',
      ])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.COMMENT_VERSIONS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACTIVITY_FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.FEED])
    })

    it('falls back to broad comment index invalidations when Comment target data is missing', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Comment', 'hm://z6MkOwner/doc', '', '')])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.COMMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.AUTHORED_COMMENTS])
    })

    it('batches invalidations for mixed event types', async () => {
      const {processEvents} = await loadModule()
      processEvents([
        makeBlobEvent('Ref', 'hm://z6MkOwner/doc'),
        makeBlobEvent('Profile', 'hm://z6MkUserC'),
        makeBlobEvent('Comment', 'hm://z6MkOwner/doc'),
      ])
      // Profile → blanket account-derived queries
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACCOUNT])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.LIST_ACCOUNTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS])
      // Ref → collection caches
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.QUERY_BLOCK])
      // Comment → comment caches
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COMMENTS])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_DISCUSSION])
      // Feed → invalidated once for the batch
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACTIVITY_FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.FEED])
    })

    it('invalidates collaborator caches for Capability events', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Capability', 'hm://z6MkOwner/docs/child')])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.CAPABILITIES, 'z6MkOwner', 'docs', 'child'])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([
        queryKeys.DOCUMENT_COLLABORATORS,
        'z6MkOwner',
        'docs',
        'child',
      ])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS, 'z6MkOwner', 'docs'])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS, 'z6MkOwner'])
    })

    it('invalidates CONTACTS, collaborators, search, and feed for Contact events', async () => {
      const {processEvents} = await loadModule()
      processEvents([makeBlobEvent('Contact', 'hm://z6MkOwner', 'z6MkContactAuthor')])
      // Targeted: this author's following list
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.CONTACTS_ACCOUNT, 'z6MkContactAuthor'])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.DOCUMENT_COLLABORATORS])
      // Blanket: covers site members (useSiteMembers) + follower lists for all subjects,
      // since the contact's subject pubkey row id in extraAttrs isn't a usable uid.
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.CONTACTS_SUBJECT])
      // Contacts carry display-name aliases shown in the mention picker
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.SEARCH])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACTIVITY_FEED])
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.FEED])
    })
  })

  describe('activity monitor startup', () => {
    it('rediscovers the original link after sign-in and refreshes it even without an activity event', async () => {
      const {syncApi} = await loadModule()
      const {hmId} = await import('@shm/shared/utils/entity-id-url')
      const {Code, ConnectError} = await import('@connectrpc/connect')
      const grpcClient = await getGrpcClientMock()
      grpcClient.entities.discoverEntity.mockResolvedValue({version: 'v1'})
      grpcClient.resources.getResource.mockRejectedValue(new ConnectError('not found', Code.NotFound))
      const input = hmId('z6MkOwner', {path: ['notes', 'doc'], version: 'v1'})
      expect(await (syncApi.rediscover as any)({input})).toBe(false)
      expect(grpcClient.entities.discoverEntity).toHaveBeenCalledWith({
        id: 'hm://z6MkOwner/notes/doc/**',
        version: 'v1',
        refresh: true,
      })
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ENTITY, input.id])
      appInvalidateQueriesMock.mockClear()
      grpcClient.resources.getResource.mockRejectedValue(new ConnectError('Offline', Code.Unavailable))
      expect(await (syncApi.rediscover as any)({input})).toBe(false)
      expect(appInvalidateQueriesMock).not.toHaveBeenCalled()
    })

    it('uses profile discovery ids for profile-scoped subscriptions', async () => {
      vi.useFakeTimers()
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
      const grpcClient = await getGrpcClientMock()
      grpcClient.activityFeed.listEvents.mockReturnValue(new Promise(() => {}))
      grpcClient.entities.discoverEntity.mockResolvedValue({version: 'v1'})
      grpcClient.resources.getResource.mockRejectedValue(new Error('not found'))

      const {subscribe} = await loadModule()
      const unsubscribe = subscribe({
        id: {id: 'hm://z6MkProfileUser', uid: 'z6MkProfileUser', path: null},
        scope: 'profile',
      } as any)

      await vi.advanceTimersByTimeAsync(200)

      expect(grpcClient.entities.discoverEntity).toHaveBeenCalledWith(
        expect.objectContaining({id: 'hm://z6MkProfileUser/:profile'}),
      )

      unsubscribe()
      randomSpy.mockRestore()
      vi.useRealTimers()
    })

    it('discovers the target of a redirect and refreshes the redirecting address when it arrives', async () => {
      vi.useFakeTimers()
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
      const {Code, ConnectError} = await import('@connectrpc/connect')
      const grpcClient = await getGrpcClientMock()
      grpcClient.activityFeed.listEvents.mockReturnValue(new Promise(() => {}))
      grpcClient.entities.discoverEntity.mockResolvedValue({version: 'v1'})
      // The old address is known locally as a redirect; its target lives in a space never synced here.
      grpcClient.resources.getResource.mockImplementation(async ({iri}: {iri: string}) => {
        if (iri === 'hm://z6MkOldSpace/notes/doc') {
          throw new ConnectError(
            "document 'hm://z6MkOldSpace/notes/doc' has a redirect to hm://z6MkNewSpace/moved/doc (republish = true)",
            Code.FailedPrecondition,
          )
        }
        throw new ConnectError('document not found', Code.NotFound)
      })

      const {subscribe, processEvents} = await loadModule()
      const unsubscribe = subscribe({
        id: {id: 'hm://z6MkOldSpace/notes/doc', uid: 'z6MkOldSpace', path: ['notes', 'doc']},
      } as any)

      await vi.advanceTimersByTimeAsync(200)

      expect(grpcClient.entities.discoverEntity).toHaveBeenCalledWith(
        expect.objectContaining({id: 'hm://z6MkOldSpace/notes/doc'}),
      )
      expect(grpcClient.entities.discoverEntity).toHaveBeenCalledWith(
        expect.objectContaining({id: 'hm://z6MkNewSpace/moved/doc'}),
      )

      // The target's blobs arrive: the address the reader is on must refetch.
      appInvalidateQueriesMock.mockClear()
      processEvents([makeBlobEvent('Ref', 'hm://z6MkNewSpace/moved/doc?v=abc')])
      await vi.advanceTimersByTimeAsync(200)
      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ENTITY, 'hm://z6MkOldSpace/notes/doc'])

      // Once the subscription ends, the target no longer refreshes anything.
      unsubscribe()
      appInvalidateQueriesMock.mockClear()
      processEvents([makeBlobEvent('Ref', 'hm://z6MkNewSpace/moved/doc?v=def')])
      await vi.advanceTimersByTimeAsync(200)
      expect(appInvalidateQueriesMock).not.toHaveBeenCalledWith([queryKeys.ENTITY, 'hm://z6MkOldSpace/notes/doc'])

      randomSpy.mockRestore()
      vi.useRealTimers()
    })

    it('starts the monitor only once when subscriptions are created before the first poll resolves', async () => {
      const grpcClient = await getGrpcClientMock()
      grpcClient.activityFeed.listEvents.mockReturnValue(new Promise(() => {}))

      const {subscribe} = await loadModule()

      const unsubscribeA = subscribe({id: {id: 'hm://z6MkOwner/doc-a', uid: 'z6MkOwner', path: ['doc-a']}} as any)
      const unsubscribeB = subscribe({id: {id: 'hm://z6MkOwner/doc-b', uid: 'z6MkOwner', path: ['doc-b']}} as any)

      expect(grpcClient.activityFeed.listEvents).toHaveBeenCalledTimes(1)

      unsubscribeA()
      unsubscribeB()
    })

    it('processes the first events that arrive after an empty feed', async () => {
      vi.useFakeTimers()
      const grpcClient = await getGrpcClientMock()
      // A fresh database has no events on the first poll.
      grpcClient.activityFeed.listEvents
        .mockResolvedValueOnce({events: []})
        .mockResolvedValue({events: [makeBlobEvent('Profile', 'hm://z6MkProfileUser')]})
      grpcClient.entities.discoverEntity.mockReturnValue(new Promise(() => {}))

      const {subscribe} = await loadModule()
      const unsubscribe = subscribe({id: {id: 'hm://z6MkOwner/doc', uid: 'z6MkOwner', path: ['doc']}} as any)

      await vi.advanceTimersByTimeAsync(1_100)

      expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.ACCOUNT])

      unsubscribe()
      vi.useRealTimers()
    })
  })
})
