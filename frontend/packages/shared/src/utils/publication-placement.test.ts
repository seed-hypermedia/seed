import {expect, it, vi} from 'vitest'
import {documentPlacementFixtures} from '../../../client/src/__fixtures__/document-placement'
import {deriveDocumentType} from '../models/document-machine'
import {hmId} from './entity-id-url'
import {planDocumentCardAppend, planPublishedDocumentCardAppend} from './document-card-cleanup'
import {HM_APP_TYPE, HM_TOOL_TYPE} from '@seed-hypermedia/client/app-types'

it.each(documentPlacementFixtures)('view and actor append agree: $name', ({content, collection, covered}) => {
  expect(deriveDocumentType(content, hmId('alice', {path: ['parent']}))).toBe(collection ? 'collection' : 'document')
  const before = structuredClone(content)
  const plan = planDocumentCardAppend(
    {content},
    'hm://alice/parent',
    'hm://alice/parent/child?v=child-version&l',
    'card',
  )
  expect(plan.addedBlockIds).toEqual(covered ? [] : ['card'])
  expect(content).toEqual(before)
})

it('places a Card in schema-only text and refuses unrelated Collections', () => {
  expect(
    planDocumentCardAppend(
      {content: [], metadata: {childAttributesSchema: 'hm://alice/type'}},
      'hm://alice/parent',
      'hm://alice/parent/child',
      'card',
    ).addedBlockIds,
  ).toEqual(['card'])
  expect(() =>
    planDocumentCardAppend(
      {content: documentPlacementFixtures[0]!.content},
      'hm://bob/other',
      'hm://alice/parent/child',
      'card',
    ),
  ).toThrow('Choose its own Collection')
})

it('persists the known version with latest and reuses it when retrying after a newer child publication', async () => {
  const request = vi.fn().mockResolvedValue({type: 'document', document: {version: 'v1', metadata: {}}})
  const first = await planPublishedDocumentCardAppend(
    request,
    {content: []},
    'hm://alice/parent',
    'hm://alice/parent/child',
    'stable-card',
  )
  expect(first.targetLink).toBe('hm://alice/parent/child?v=v1&l')
  expect(first.changes.find((change) => change.op.case === 'replaceBlock')?.op.value).toMatchObject({
    id: 'stable-card',
    link: first.targetLink,
  })
  request.mockResolvedValue({type: 'document', document: {version: 'v2', metadata: {}}})
  const retry = await planPublishedDocumentCardAppend(
    request,
    {content: []},
    'hm://alice/parent',
    'hm://alice/parent/child',
    'stable-card',
    first.targetLink,
  )
  expect(retry).toEqual(first)
})

it.each([
  ['hm://alice/parent/child?v=pinned', 'hm://alice/parent/child?v=pinned'],
  ['hm://alice/parent/child#block', 'hm://alice/parent/child?v=v1#block'],
])('preserves pinning when adding %s', async (target, link) => {
  const request = vi.fn().mockResolvedValue({type: 'document', document: {version: 'v1', metadata: {}}})
  const plan = await planPublishedDocumentCardAppend(request, {content: []}, 'hm://alice/parent', target, 'card')
  expect(plan.targetLink).toBe(link)
})

it('requires a published child version before creating its Card', async () => {
  const request = vi.fn().mockResolvedValue({type: 'document', document: {metadata: {}}})
  await expect(
    planPublishedDocumentCardAppend(request, {content: []}, 'hm://alice/parent', 'hm://alice/parent/child', 'card'),
  ).rejects.toThrow('not yet available')
})

it('does not mistake an inline host reference for registered tool content', async () => {
  const request = vi
    .fn()
    .mockResolvedValue({type: 'document', document: {version: 'v1', metadata: {type: HM_TOOL_TYPE}}})
  const resolvedReference = vi.fn().mockResolvedValue(true)
  const document = {
    metadata: {type: HM_APP_TYPE},
    content: [
      {
        block: {
          id: 'text',
          type: 'Paragraph' as const,
          text: 'tool',
          attributes: {},
          annotations: [{type: 'Link' as const, link: 'hm://alice/parent/child', starts: [0], ends: [4]}],
        },
        children: [],
      },
    ],
  }
  const plan = await planPublishedDocumentCardAppend(
    request,
    document,
    'hm://alice/parent',
    'hm://alice/parent/child',
    'registered-tool',
    undefined,
    resolvedReference,
  )
  expect(plan.addedBlockIds).toEqual(['registered-tool'])
  expect(resolvedReference).not.toHaveBeenCalled()
})
