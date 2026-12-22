import {describe, expect, it} from 'vitest'
import {documentPlacementFixtures} from './__fixtures__/document-placement'
import {
  documentHasSelfQuery,
  documentQueryCoversChild,
  isCollectionContent,
  parentPlacementStatus,
} from './document-placement'
import {hmBlocksToEditorContent} from './hmblock-to-editorblock'
import {HMBlockEmbedSchema, unpackHmId} from './hm-types'

const parent = unpackHmId('hm://alice/parent')!
const child = unpackHmId('hm://alice/parent/child')!

describe('shared placement policy', () => {
  it.each(documentPlacementFixtures)('$name', ({content, collection, covered}) => {
    expect(isCollectionContent(content, parent)).toBe(collection)
    expect(documentQueryCoversChild({content}, parent, child)).toBe(covered)
    expect(parentPlacementStatus({content}, parent, child)).toBe(
      collection ? 'collection' : covered ? 'query' : 'place',
    )
  })

  it.each([
    ['hm://alice/parent', true],
    ['hm://alice/parent?v=old#block', true],
    ['hm://alice/other', false],
    ['hm://bob/parent', false],
    ['hm:///parent', false],
    ['no link', false],
  ] as const)('handles inline collections at %s without changing layout', (link, covered) => {
    const block = HMBlockEmbedSchema.parse({
      id: 'assets01',
      type: 'Embed',
      link,
      attributes: {
        view: 'Collection',
        collection: {mode: 'Children', style: 'Card', columnCount: 3, banner: false, limit: 1},
      },
    })
    const content = [{block, children: []}]
    expect(isCollectionContent(content, parent)).toBe(false)
    expect(isCollectionContent(hmBlocksToEditorContent(content), parent)).toBe(false)
    expect(documentHasSelfQuery({content}, parent)).toBe(covered)
    expect(documentQueryCoversChild({content}, parent, child)).toBe(covered)
    expect(parentPlacementStatus({content}, parent, child)).toBe(covered ? 'query' : 'place')
  })

  it('distinguishes Children and AllDescendants for deeper records', () => {
    const grandchild = unpackHmId('hm://alice/parent/child/record')!
    for (const [mode, covered] of [
      ['Children', false],
      ['AllDescendants', true],
    ] as const) {
      const content = [{block: {id: 'q', type: 'Query', attributes: {query: {includes: [{mode}]}}}}] as any
      expect(documentQueryCoversChild({content}, parent, grandchild)).toBe(covered)
    }
  })

  it('requires host registration for supported children, and gives ordinary documents an explicit host outcome', () => {
    for (const host of ['app', 'agent']) {
      const document = {metadata: {type: `hm://hyper.media/${host}`}, content: []}
      expect(parentPlacementStatus(document, parent, child)).toBe('host')
      for (const type of ['tool', 'page', 'trigger'])
        expect(parentPlacementStatus(document, parent, child, `hm://hyper.media/${type}`)).toBe('place')
      expect(parentPlacementStatus(document, parent, child, 'hm://hyper.media/app')).toBe(
        host === 'agent' ? 'place' : 'host',
      )
    }
    expect(() => parentPlacementStatus({content: []}, parent, child, 'hm://hyper.media/trigger')).toThrow(
      'directly under an app or an agent',
    )
  })

  it('does not equate an inline link with host registration', () => {
    const document = {
      metadata: {type: 'hm://hyper.media/app'},
      content: [{block: {id: 'p', type: 'Paragraph', annotations: [{type: 'Link', link: child.id}]}}],
    } as any
    expect(parentPlacementStatus(document, parent, child, 'hm://hyper.media/tool')).toBe('place')
  })
})
