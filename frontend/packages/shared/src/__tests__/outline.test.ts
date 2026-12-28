import {HMBlockNode, HMDocument} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it} from 'vitest'
import {getDraftMentionRefs, getDraftNodesOutline, getNodesOutline, getOutlineEmbedLinks} from '../outline'
import {hmId} from '../utils'

function getDraftOutline(blocks: any[], resolvedNames?: Record<string, string>) {
  return getDraftNodesOutline(blocks, undefined, undefined, resolvedNames)
}

describe('getDraftNodesOutline', () => {
  it('returns empty outline for empty content', () => {
    expect(getDraftOutline([])).toEqual([])
  })

  it('extracts headings from editor-format blocks', () => {
    // This simulates the format returned by editor.topLevelBlocks
    const blocks = [
      {
        id: 'block-1',
        type: 'heading',
        props: {level: '2'},
        content: [{type: 'text', text: 'Introduction', styles: {}}],
        children: [],
      },
      {
        id: 'block-2',
        type: 'paragraph',
        props: {},
        content: [{type: 'text', text: 'Some text', styles: {}}],
        children: [],
      },
      {
        id: 'block-3',
        type: 'heading',
        props: {level: '2'},
        content: [{type: 'text', text: 'Conclusion', styles: {}}],
        children: [],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(2)
    expect(outline[0]!.id).toBe('block-1')
    expect(outline[0]!.title).toBe('Introduction')
    expect(outline[1]!.id).toBe('block-3')
    expect(outline[1]!.title).toBe('Conclusion')
  })

  it('extracts headings nested inside non-heading blocks', () => {
    const blocks = [
      {
        id: 'block-1',
        type: 'paragraph',
        props: {},
        content: [{type: 'text', text: 'Intro', styles: {}}],
        children: [
          {
            id: 'block-2',
            type: 'heading',
            props: {level: '2'},
            content: [{type: 'text', text: 'Nested Heading', styles: {}}],
            children: [],
          },
        ],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.id).toBe('block-2')
    expect(outline[0]!.title).toBe('Nested Heading')
  })

  it('handles headings with children', () => {
    const blocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [{type: 'text', text: 'Parent Section', styles: {}}],
        children: [
          {
            id: 'h2',
            type: 'heading',
            props: {level: '2'},
            content: [{type: 'text', text: 'Child Section', styles: {}}],
            children: [],
          },
        ],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.title).toBe('Parent Section')
    expect(outline[0]!.children).toHaveLength(1)
    expect(outline[0]!.children![0]!.title).toBe('Child Section')
  })

  it('handles empty heading content', () => {
    const blocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [],
        children: [],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.title).toBeUndefined()
  })

  it('handles heading with mixed inline content (text + link)', () => {
    const blocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [
          {type: 'text', text: 'Hello ', styles: {}},
          {type: 'link', href: 'https://example.com', content: [{type: 'text', text: 'world', styles: {}}]},
          {type: 'text', text: '!', styles: {}},
        ],
        children: [],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.title).toBe('Hello world!')
  })

  it('uses link text for a heading that is entirely a link', () => {
    const blocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [
          {
            type: 'link',
            href: 'https://github.com/seed-hypermedia/seed/pull/1206',
            content: [{type: 'text', text: 'https://github.com/seed-hypermedia/seed/pull/1206', styles: {}}],
          },
        ],
        children: [],
      },
    ] as any

    const outline = getDraftOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.title).toBe('https://github.com/seed-hypermedia/seed/pull/1206')
  })

  it('replaces mentions with resolved names and drops unresolved ones', () => {
    const blocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [
          {type: 'text', text: 'Thanks ', styles: {}},
          {type: 'inline-embed', link: 'hm://alice', mentionKind: 'account', styles: {}},
          {type: 'text', text: '!', styles: {}},
        ],
        children: [],
      },
    ] as any

    expect(getDraftOutline(blocks, {'account:hm://alice': 'Alice'})[0]!.title).toBe('Thanks Alice!')
    expect(getDraftOutline(blocks)[0]!.title).toBe('Thanks !')
  })

  it('produces updated outline when blocks change (simulating editor updates)', () => {
    // Initial state: one heading
    const initialBlocks = [
      {
        id: 'h1',
        type: 'heading',
        props: {level: '1'},
        content: [{type: 'text', text: 'First Section', styles: {}}],
        children: [],
      },
    ] as any

    const outline1 = getDraftOutline(initialBlocks)
    expect(outline1).toHaveLength(1)

    // After edit: two headings
    const updatedBlocks = [
      ...initialBlocks,
      {
        id: 'h2',
        type: 'heading',
        props: {level: '1'},
        content: [{type: 'text', text: 'Second Section', styles: {}}],
        children: [],
      },
    ] as any

    const outline2 = getDraftOutline(updatedBlocks)
    expect(outline2).toHaveLength(2)
    expect(outline2[1]!.title).toBe('Second Section')
  })
})

describe('getDraftMentionRefs', () => {
  it('collects mentions from nested blocks and links', () => {
    const blocks = [
      {
        id: 'p1',
        type: 'paragraph',
        props: {},
        content: [{type: 'inline-embed', link: 'hm://alice', mentionKind: 'account', styles: {}}],
        children: [
          {
            id: 'h1',
            type: 'heading',
            props: {level: '2'},
            content: [
              {
                type: 'link',
                href: 'https://example.com',
                content: [{type: 'inline-embed', link: 'hm://site/doc', styles: {}}],
              },
            ],
            children: [],
          },
        ],
      },
      {id: 'img', type: 'image', props: {url: 'ipfs://x'}, content: [], children: []},
    ] as any

    expect(getDraftMentionRefs(blocks)).toEqual([
      {link: 'hm://alice', mentionKind: 'account'},
      {link: 'hm://site/doc', mentionKind: undefined},
    ])
  })
})

describe('getNodesOutline', () => {
  it('returns empty for empty content', () => {
    expect(getNodesOutline([])).toEqual([])
  })

  it('extracts Heading blocks', () => {
    const blocks: HMBlockNode[] = [
      {
        block: {id: 'b1', type: 'Heading', text: 'Title', attributes: {}},
        children: [],
      },
    ]
    const outline = getNodesOutline(blocks)
    expect(outline).toHaveLength(1)
    expect(outline[0]!.title).toBe('Title')
    expect(outline[0]!.id).toBe('b1')
  })

  it('replaces mentions after multi-unit characters with resolved names', () => {
    const blocks: HMBlockNode[] = [
      {
        block: {
          id: 'b1',
          type: 'Heading',
          text: '🌱 \uFFFC and \uFFFC',
          annotations: [
            {type: 'Embed', starts: [2], ends: [3], link: 'hm://alice', attributes: {mentionKind: 'account'}},
            {type: 'Embed', starts: [8], ends: [9], link: 'hm://site/doc'},
          ],
          attributes: {},
        },
        children: [],
      },
    ]
    const names = {'account:hm://alice': 'Alice', 'hm://site/doc': 'Roadmap'}
    expect(getNodesOutline(blocks, undefined, undefined, names)[0]!.title).toBe('🌱 Alice and Roadmap')
  })

  const embedBlock = (link: string): HMBlockNode => ({
    block: {id: 'embed-1', type: 'Embed', link, text: '', attributes: {view: 'Content'}},
    children: [],
  })

  it('leaves out an embed whose document is not loaded, such as a comment', () => {
    const blocks: HMBlockNode[] = [
      {block: {id: 'h1', type: 'Heading', text: 'Notes', attributes: {}}, children: []},
      embedBlock('hm://z6MkAuthor/z6KaComment'),
    ]
    expect(getNodesOutline(blocks)).toEqual([expect.objectContaining({id: 'h1', title: 'Notes'})])
  })

  const heading = (id: string, text: string, children: HMBlockNode[] = []): HMBlockNode => ({
    block: {id, type: 'Heading', text, attributes: {}},
    children,
  })
  const doc = (name: string | undefined, content: HMBlockNode[]) =>
    ({metadata: {name}, path: '/plan', content}) as unknown as HMDocument

  it('lists an embedded document by its name, with its headings marked as shown by the embed', () => {
    const link = 'hm://z6MkSite/plan'
    const plan = doc('Plan', [heading('p1', 'Goals', [heading('p2', 'First goal')])])
    expect(getNodesOutline([embedBlock(link)], undefined, {[link]: plan})).toMatchObject([
      {
        id: 'embed-1',
        title: 'Plan',
        children: [
          {id: 'p1', title: 'Goals', embedBlockId: 'embed-1', children: [{id: 'p2', embedBlockId: 'embed-1'}]},
        ],
      },
    ])
  })

  it('points headings of nested embeds at the embed block of the page', () => {
    const planLink = 'hm://z6MkSite/plan'
    const notesLink = 'hm://z6MkSite/notes'
    const inner = {...embedBlock(notesLink), block: {...embedBlock(notesLink).block, id: 'inner-embed'}} as HMBlockNode
    const embeds = {[planLink]: doc('Plan', [inner]), [notesLink]: doc('Notes', [heading('n1', 'Today')])}
    const [plan] = getNodesOutline([embedBlock(planLink)], undefined, embeds)
    expect(plan!.children).toMatchObject([
      {id: 'inner-embed', embedBlockId: 'embed-1', children: [{id: 'n1', embedBlockId: 'embed-1'}]},
    ])
  })

  it('lists headings under an embedded heading only when the embed shows them', () => {
    const plan = doc('Plan', [heading('p1', 'Goals', [heading('p2', 'First goal')])])
    const outlineOf = (link: string) => getNodesOutline([embedBlock(link)], undefined, {[link]: plan})
    expect(outlineOf('hm://z6MkSite/plan#p1')).toMatchObject([{id: 'embed-1', title: 'Goals', children: []}])
    expect(outlineOf('hm://z6MkSite/plan#p1+')).toMatchObject([
      {id: 'embed-1', title: 'Goals', children: [{id: 'p2', title: 'First goal'}]},
    ])
  })

  it.each(['Card', 'Link', 'Comments'] as const)('leaves out a %s embed, which shows no content', (view) => {
    const link = 'hm://z6MkSite/plan'
    const block = embedBlock(link)
    const blocks = [{...block, block: {...block.block, attributes: {view}}}] as HMBlockNode[]
    expect(getNodesOutline(blocks, undefined, {[link]: doc('Plan', [heading('p1', 'Goals')])})).toEqual([])
    expect(getOutlineEmbedLinks(blocks)).toEqual([])
  })

  it('leaves out a document embedded in itself', () => {
    const link = 'hm://z6MkSite/plan'
    const content = [heading('p1', 'Goals'), embedBlock(link)]
    const outline = getNodesOutline(content, hmId('z6MkSite', {path: ['plan']}), {[link]: doc('Plan', content)})
    expect(outline.map((node) => node.id)).toEqual(['p1'])
  })
})

describe('getOutlineEmbedLinks', () => {
  it('collects each embed link once, from published and draft blocks', () => {
    const embed = (link: string) => ({block: {id: link, type: 'Embed', link, text: '', attributes: {}}, children: []})
    const parent = {block: {id: 'h1', type: 'Heading', text: 'A', attributes: {}}, children: [embed('hm://a/x')]}
    expect(getOutlineEmbedLinks([parent, embed('hm://a/x'), embed('hm://a/y')] as any)).toEqual([
      'hm://a/x',
      'hm://a/y',
    ])
    expect(
      getOutlineEmbedLinks([
        {id: 'p', type: 'paragraph', props: {}, children: [{id: 'e', type: 'embed', props: {url: 'hm://a/x'}}]},
      ] as any),
    ).toEqual(['hm://a/x'])
  })
})

describe('getDraftNodesOutline embeds', () => {
  it('leaves out an embed whose document is not loaded', () => {
    const blocks = [{id: 'embed-1', type: 'embed', props: {url: 'hm://z6MkAuthor/z6KaComment', view: 'Content'}}]
    expect(getDraftOutline(blocks)).toEqual([])
  })

  it('lists an embedded document with its headings', () => {
    const url = 'hm://z6MkSite/plan'
    const plan = {
      metadata: {name: 'Plan'},
      content: [{block: {id: 'p1', type: 'Heading', text: 'Goals', attributes: {}}, children: []}],
    } as unknown as HMDocument
    const blocks = [{id: 'embed-1', type: 'embed', props: {url, view: 'Content'}}] as any
    expect(getDraftNodesOutline(blocks, undefined, {[url]: plan})).toMatchObject([
      {id: 'embed-1', title: 'Plan', children: [{id: 'p1', title: 'Goals', embedBlockId: 'embed-1'}]},
    ])
  })
})
