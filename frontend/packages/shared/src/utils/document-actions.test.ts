import {describe, expect, it} from 'vitest'
import {hmId} from './entity-id-url'
import {
  canUseDocumentDestination,
  canShowMoveDocumentAction,
  canShowRepublishDocumentAction,
  canUseDocumentAsDestinationParent,
  getChildMoveDestinationPath,
  getChildMoveRoots,
  isMoveTargetParentBlocked,
  isMoveTargetSameSite,
  canUseMoveTargetParent,
} from './document-actions'

describe('document action visibility', () => {
  it('hides move and republish for home documents', () => {
    const homeId = hmId('site-a')

    expect(canShowMoveDocumentAction({id: homeId, selectedAccountUid: 'site-a', canWriteSource: true})).toBe(false)
    expect(canShowRepublishDocumentAction({id: homeId, selectedAccountUid: 'site-a'})).toBe(false)
  })

  it('shows republish for signed-in users without requiring source write access', () => {
    const docId = hmId('site-a', {path: ['docs', 'api']})

    expect(canShowRepublishDocumentAction({id: docId, selectedAccountUid: 'writer-b'})).toBe(true)
  })

  it('shows move only for non-root documents when the selected account can write the source', () => {
    const docId = hmId('site-a', {path: ['docs', 'api']})

    expect(canShowMoveDocumentAction({id: docId, selectedAccountUid: 'writer-b', canWriteSource: true})).toBe(true)
    expect(canShowMoveDocumentAction({id: docId, selectedAccountUid: 'writer-b', canWriteSource: false})).toBe(false)
    expect(canShowMoveDocumentAction({id: docId, selectedAccountUid: null, canWriteSource: true})).toBe(false)
  })
})

describe('move target validation', () => {
  it('blocks moving a document into itself or one of its descendants', () => {
    const sourceId = hmId('site-a', {path: ['specs']})

    expect(isMoveTargetParentBlocked(sourceId, hmId('site-a', {path: ['specs']}))).toBe(true)
    expect(isMoveTargetParentBlocked(sourceId, hmId('site-a', {path: ['specs', 'api']}))).toBe(true)
    expect(isMoveTargetParentBlocked(sourceId, hmId('site-a', {path: ['design']}))).toBe(false)
    expect(isMoveTargetParentBlocked(sourceId, hmId('site-b', {path: ['specs', 'api']}))).toBe(false)
  })

  it('keeps move targets inside the source site', () => {
    const sourceId = hmId('site-a', {path: ['docs', 'api']})

    expect(isMoveTargetSameSite(sourceId, hmId('site-a', {path: ['docs']}))).toBe(true)
    expect(isMoveTargetSameSite(sourceId, hmId('site-b', {path: ['docs']}))).toBe(false)
    expect(canUseMoveTargetParent(sourceId, hmId('site-a', {path: ['docs']}))).toBe(true)
    expect(canUseMoveTargetParent(sourceId, hmId('site-a', {path: ['docs', 'api']}))).toBe(false)
    expect(canUseMoveTargetParent(sourceId, hmId('site-b', {path: ['docs']}))).toBe(false)
  })

  it('excludes private documents as destination parents', () => {
    expect(canUseDocumentAsDestinationParent({visibility: 'PRIVATE', version: 'v1'})).toBe(false)
    expect(canUseDocumentAsDestinationParent(undefined)).toBe(false)
    expect(canUseDocumentAsDestinationParent({visibility: 'DEFAULT'})).toBe(false)
    expect(canUseDocumentAsDestinationParent({visibility: 'DEFAULT', version: 'v1'})).toBe(true)
  })
})

describe('document destination occupancy', () => {
  const source = hmId('site', {path: ['new']})
  const destination = hmId('site', {path: ['old']})
  it('allows moving back over a direct move redirect to the current source', () => {
    expect(
      canUseDocumentDestination({type: 'redirect', id: destination, redirectTarget: source, republish: false}, source),
    ).toBe(true)
  })
  it('rejects real documents, unrelated redirects, republished paths, and unknown results', () => {
    expect(canUseDocumentDestination({type: 'document', id: destination, document: {} as any}, source)).toBe(false)
    expect(
      canUseDocumentDestination(
        {type: 'redirect', id: destination, redirectTarget: hmId('site', {path: ['other']}), republish: false},
        source,
      ),
    ).toBe(false)
    expect(
      canUseDocumentDestination({type: 'redirect', id: destination, redirectTarget: source, republish: true}, source),
    ).toBe(false)
    expect(
      canUseDocumentDestination(
        {type: 'redirect', id: destination, redirectTarget: hmId('other', {path: ['new']}), republish: false},
        source,
      ),
    ).toBe(false)
    expect(canUseDocumentDestination(undefined, source)).toBe(false)
    expect(canUseDocumentDestination({type: 'error', id: destination, message: 'offline'}, source)).toBe(false)
  })
  it('rejects pinned redirect targets but compares source permalinks by document identity', () => {
    expect(
      canUseDocumentDestination(
        {type: 'redirect', id: destination, redirectTarget: {...source, version: 'old-version'}, republish: false},
        source,
      ),
    ).toBe(false)
    expect(
      canUseDocumentDestination(
        {type: 'redirect', id: destination, redirectTarget: source, republish: false},
        {...source, version: 'current-version'},
      ),
    ).toBe(true)
  })
  it('does not let drafts or republishing reuse a redirect', () => {
    expect(
      canUseDocumentDestination({type: 'redirect', id: destination, redirectTarget: source, republish: false}),
    ).toBe(false)
  })
  it('allows empty and deleted destinations', () => {
    expect(canUseDocumentDestination({type: 'not-found', id: destination})).toBe(true)
    expect(canUseDocumentDestination({type: 'tombstone', id: destination})).toBe(true)
  })
})

describe('child move roots', () => {
  const doc = (path: string[]) => ({path, isRedirect: false})
  const redirect = (path: string[]) => ({path, isRedirect: true})

  it('returns only the shallowest real descendants', () => {
    expect(
      getChildMoveRoots(
        ['parent'],
        [
          doc(['parent', 'a']),
          doc(['parent', 'a', 'deep']),
          doc(['parent', 'a', 'deep', 'deeper']),
          doc(['parent', 'b']),
        ],
      ),
    ).toEqual([
      ['parent', 'a'],
      ['parent', 'b'],
    ])
  })

  it('skips redirects but keeps real documents under a redirect path', () => {
    expect(
      getChildMoveRoots(
        ['parent'],
        [redirect(['parent', 'moved']), doc(['parent', 'moved', 'real']), doc(['parent', 'child'])],
      ),
    ).toEqual([
      ['parent', 'child'],
      ['parent', 'moved', 'real'],
    ])
  })

  it('ignores documents outside the parent subtree and the parent itself', () => {
    expect(
      getChildMoveRoots(
        ['parent'],
        [doc(['parent']), doc(['parent', 'child']), doc(['other', 'child']), doc(['parental', 'x'])],
      ),
    ).toEqual([['parent', 'child']])
  })

  it('computes the destination path as target plus the last segment', () => {
    expect(getChildMoveDestinationPath(['parent', 'a', 'deep'], ['target', 'loc'])).toEqual(['target', 'loc', 'deep'])
  })
})
