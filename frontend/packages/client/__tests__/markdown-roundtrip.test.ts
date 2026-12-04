import {describe, it, expect} from 'vitest'
import {blocksToMarkdown} from '../src/blocks-to-markdown'
import {
  parseMarkdown,
  parseInlineFormatting,
  markdownBlockNodesToHMBlockNodes,
  hmAccountMentionUid,
} from '../src/markdown-to-blocks'
import type {HMBlockNode, HMDocument} from '../src/hm-types'

function doc(content: HMBlockNode[]): HMDocument {
  return {
    account: 'test',
    path: '',
    version: 'v1',
    metadata: {},
    authors: [],
    content,
    createTime: {seconds: 0n, nanos: 0},
    updateTime: {seconds: 0n, nanos: 0},
    genesis: 'g1',
  } as unknown as HMDocument
}

function roundtrip(content: HMBlockNode[]): HMBlockNode[] {
  const md = blocksToMarkdown(doc(content))
  const {tree} = parseMarkdown(md)
  return markdownBlockNodesToHMBlockNodes(tree)
}

describe('markdown round-trip', () => {
  it('preserves sibling paragraph blocks under a heading', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Heading',
          id: 'H1',
          text: 'Section',
          annotations: [],
          attributes: {childrenType: 'Group'},
          link: '',
          revision: '',
        },
        children: [
          {
            block: {
              type: 'Paragraph',
              id: 'P1',
              text: 'first child',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
          {
            block: {
              type: 'Paragraph',
              id: 'P2',
              text: 'second child',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
          {
            block: {
              type: 'Paragraph',
              id: 'P3',
              text: 'third child',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
        ],
      },
    ]

    const md = blocksToMarkdown(doc(tree))
    // Each paragraph is separated from the next by a blank line
    expect(md).toMatch(/first child <!-- id:P1 -->\n\n.*second child <!-- id:P2 -->\n\n.*third child <!-- id:P3 -->/)
    // No HTML-comment markers leaking into any text field after round-trip
    expect(md).not.toMatch(/--&gt;|&lt;!--/)

    const result = roundtrip(tree)
    expect(result).toHaveLength(1)
    const heading = result[0]!
    expect(heading.block.id).toBe('H1')
    expect(heading.children).toHaveLength(3)
    expect(heading.children![0]!.block.id).toBe('P1')
    expect(heading.children![1]!.block.id).toBe('P2')
    expect(heading.children![2]!.block.id).toBe('P3')
    expect(heading.children![0]!.block.text).toContain('first child')
    expect(heading.children![1]!.block.text).toContain('second child')
    expect(heading.children![2]!.block.text).toContain('third child')
  })

  it('serializes Embed annotations as CommonMark autolinks', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Paragraph',
          id: 'P1',
          text: 'cc ￼',
          annotations: [
            {
              type: 'Embed',
              starts: [3],
              ends: [4],
              link: 'hm://z6Mktest/:profile',
              attributes: {},
            },
          ],
          attributes: {},
          link: '',
          revision: '',
        },
        children: [],
      },
    ]

    const md = blocksToMarkdown(doc(tree))
    expect(md).toContain('<hm://z6Mktest/:profile>')
    // No ￼ placeholder leaks into the markdown output
    expect(md).not.toContain('￼')
    // No `[↗ profile]` link-label remnants
    expect(md).not.toContain('↗')
  })

  it('parses hm:// autolinks as Embed annotations', () => {
    const {text, annotations} = parseInlineFormatting('cc <hm://z6Mktest/:profile>')
    expect(text).toBe('cc ￼')
    expect(annotations).toHaveLength(1)
    expect(annotations[0]!.type).toBe('Embed')
    expect(annotations[0]!.link).toBe('hm://z6Mktest/:profile')
    expect(annotations[0]!.starts).toEqual([3])
    expect(annotations[0]!.ends).toEqual([4])
  })

  it('parses external autolinks as Link annotations spanning the URL text', () => {
    // Embed annotations are rendered as mention chips and break (showing
    // "ERROR") when the link is not an hm:// resource. External autolinks
    // must therefore be Link annotations, not Embeds.
    const {text, annotations} = parseInlineFormatting('See <https://example.com/foo> please')
    expect(text).toBe('See https://example.com/foo please')
    expect(text).not.toContain('￼')
    expect(annotations).toHaveLength(1)
    expect(annotations[0]!.type).toBe('Link')
    expect(annotations[0]!.link).toBe('https://example.com/foo')
    expect(annotations[0]!.starts).toEqual([4])
    expect(annotations[0]!.ends).toEqual([4 + 'https://example.com/foo'.length])
  })

  it('keeps bracketed links as Link annotations (not Embed)', () => {
    const {text, annotations} = parseInlineFormatting('[Julio](hm://z6Mktest/:profile)')
    expect(text).toBe('Julio')
    expect(annotations).toHaveLength(1)
    expect(annotations[0]!.type).toBe('Link')
    expect(annotations[0]!.link).toBe('hm://z6Mktest/:profile')
  })

  // The resolved markdown an agent reads prints an account mention as `[@Name](hm://uid/:profile)`.
  // Writing that back must produce the same inline Embed, or the "mention" is a dead Link that
  // notifies nobody and activates no agent (seen on hyper.media: Ion "mentioning" Artist).
  it('parses an @-labelled link to a profile as an account mention', () => {
    const {text, annotations} = parseInlineFormatting('cc [@Julio](hm://z6Mktest/:profile) please')
    expect(text).toBe('cc ￼ please')
    expect(annotations).toEqual([
      {type: 'Embed', starts: [3], ends: [4], link: 'hm://z6Mktest/:profile', attributes: {mentionKind: 'account'}},
    ])
  })

  it('parses an @-labelled link to an account root as an account mention', () => {
    const {text, annotations} = parseInlineFormatting('[@Artist](hm://z6Mktest)')
    expect(text).toBe('￼')
    expect(annotations).toEqual([
      {type: 'Embed', starts: [0], ends: [1], link: 'hm://z6Mktest', attributes: {mentionKind: 'account'}},
    ])
  })

  it('parses a bare-@ link as a mention: the label text is ignored', () => {
    const {text, annotations} = parseInlineFormatting('hey [@](hm://z6Mktest/:profile)')
    expect(text).toBe('hey ￼')
    expect(annotations).toEqual([
      {type: 'Embed', starts: [4], ends: [5], link: 'hm://z6Mktest/:profile', attributes: {mentionKind: 'account'}},
    ])
  })

  it('parses an @-labelled link to a document as a document mention', () => {
    const {text, annotations} = parseInlineFormatting('see [@Notes](hm://z6Mktest/notes)')
    expect(text).toBe('see ￼')
    expect(annotations).toEqual([
      {type: 'Embed', starts: [4], ends: [5], link: 'hm://z6Mktest/notes', attributes: {mentionKind: 'document'}},
    ])
  })

  it('keeps @-labelled links to non-hm URLs as Links', () => {
    const web = parseInlineFormatting('[@seed](https://x.com/seed)')
    expect(web.text).toBe('@seed')
    expect(web.annotations[0]!.type).toBe('Link')
    const bare = parseInlineFormatting('[@](https://x.com/seed)')
    expect(bare.text).toBe('@')
    expect(bare.annotations[0]!.type).toBe('Link')
  })

  it('absorbs a literal @ in front of an account autolink', () => {
    const {text, annotations} = parseInlineFormatting('ping @<hm://z6Mktest/:profile> now')
    expect(text).toBe('ping ￼ now')
    expect(annotations).toEqual([
      {type: 'Embed', starts: [5], ends: [6], link: 'hm://z6Mktest/:profile', attributes: {mentionKind: 'account'}},
    ])
  })

  it('round-trips an account mention through resolved-style markdown and back', () => {
    const first = parseInlineFormatting('[@Julio](hm://z6Mktest/:profile)')
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Paragraph',
          id: 'P1',
          text: first.text,
          annotations: first.annotations as HMBlockNode['block']['annotations'],
          attributes: {},
          link: '',
          revision: '',
        },
        children: [],
      },
    ]
    const md = blocksToMarkdown(doc(tree))
    expect(md).toContain('<hm://z6Mktest/:profile>')
    const again = parseMarkdown(md).tree[0]!.block
    expect(again.annotations.filter((a) => a.type === 'Embed')).toHaveLength(1)
  })

  it('hmAccountMentionUid names accounts, not documents', () => {
    expect(hmAccountMentionUid('hm://z6Mktest')).toBe('z6Mktest')
    expect(hmAccountMentionUid('hm://z6Mktest/')).toBe('z6Mktest')
    expect(hmAccountMentionUid('hm://z6Mktest/:profile')).toBe('z6Mktest')
    expect(hmAccountMentionUid('hm://z6Mktest/notes')).toBeNull()
    expect(hmAccountMentionUid('hm://z6Mktest/:comments')).toBeNull()
    expect(hmAccountMentionUid('hm://z6Mktest?v=1')).toBeNull()
    expect(hmAccountMentionUid('https://hyper.media/hm/z6Mktest')).toBeNull()
  })

  it('round-trips Embed annotations without downgrading to Link', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Paragraph',
          id: 'P1',
          text: 'cc ￼ ￼',
          annotations: [
            {
              type: 'Embed',
              starts: [3],
              ends: [4],
              link: 'hm://z6Mkone/:profile',
              attributes: {},
            },
            {
              type: 'Embed',
              starts: [5],
              ends: [6],
              link: 'hm://z6Mktwo/:profile',
              attributes: {},
            },
          ],
          attributes: {},
          link: '',
          revision: '',
        },
        children: [],
      },
    ]

    const result = roundtrip(tree)
    expect(result).toHaveLength(1)
    const block = result[0]!.block as {annotations: Array<{type: string; link?: string}>}
    const embedAnns = block.annotations.filter((a) => a.type === 'Embed')
    expect(embedAnns).toHaveLength(2)
    expect(embedAnns[0]!.link).toBe('hm://z6Mkone/:profile')
    expect(embedAnns[1]!.link).toBe('hm://z6Mktwo/:profile')
    // Must not have been downgraded to Link annotations
    const linkAnns = block.annotations.filter((a) => a.type === 'Link')
    expect(linkAnns).toHaveLength(0)
  })

  it('round-trips the full damage scenario — heading with children + inline embeds', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Paragraph',
          id: 'intro',
          text: 'Discussion from PR. cc ￼ ￼',
          annotations: [
            {type: 'Embed', starts: [23], ends: [24], link: 'hm://a/:profile', attributes: {}},
            {type: 'Embed', starts: [25], ends: [26], link: 'hm://b/:profile', attributes: {}},
          ],
          attributes: {},
          link: '',
          revision: '',
        },
        children: [],
      },
      {
        block: {
          type: 'Heading',
          id: 'section',
          text: 'Agent Attribution',
          annotations: [],
          attributes: {childrenType: 'Group'},
          link: '',
          revision: '',
        },
        children: [
          {
            block: {
              type: 'Paragraph',
              id: 'julio1',
              text: 'Julio: opening thought',
              annotations: [{type: 'Bold', starts: [0], ends: [6], attributes: {}}],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
          {
            block: {
              type: 'Paragraph',
              id: 'eric1',
              text: 'Eric: response',
              annotations: [{type: 'Bold', starts: [0], ends: [5], attributes: {}}],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
        ],
      },
    ]

    const result = roundtrip(tree)
    // Top-level structure preserved
    expect(result).toHaveLength(2)
    expect(result[0]!.block.id).toBe('intro')
    expect(result[1]!.block.id).toBe('section')
    // Section children both survive, no merging
    expect(result[1]!.children).toHaveLength(2)
    expect(result[1]!.children![0]!.block.id).toBe('julio1')
    expect(result[1]!.children![1]!.block.id).toBe('eric1')
    // No HTML-comment markers leaking into any block's text
    const collect = (ns: HMBlockNode[]): string[] =>
      ns.flatMap((n) => [n.block.text || '', ...collect(n.children || [])])
    const allText = collect(result)
    for (const t of allText) {
      expect(t).not.toMatch(/<!--\s*id:/)
    }
    // Intro block still has 2 Embed annotations, not Links
    const introAnns = (result[0]!.block as {annotations: Array<{type: string}>}).annotations
    expect(introAnns.filter((a) => a.type === 'Embed')).toHaveLength(2)
    expect(introAnns.filter((a) => a.type === 'Link')).toHaveLength(0)
  })
})

describe('textAlignment attribute', () => {
  it('survives markdown export and import on paragraphs and headings', () => {
    const content: HMBlockNode[] = [
      {
        block: {id: 'h1', type: 'Heading', text: 'Title', annotations: [], attributes: {textAlignment: 'center'}},
        children: [
          {block: {id: 'p1', type: 'Paragraph', text: 'Right', annotations: [], attributes: {textAlignment: 'right'}}},
          {block: {id: 'p2', type: 'Paragraph', text: 'Plain', annotations: [], attributes: {}}},
        ],
      } as HMBlockNode,
    ]
    const md = blocksToMarkdown(doc(content))
    expect(md).toContain('"textAlignment":"center"')
    const [heading] = roundtrip(content)
    expect(heading!.block.attributes).toMatchObject({textAlignment: 'center'})
    expect(heading!.children?.[0]?.block.attributes).toMatchObject({textAlignment: 'right'})
    expect(heading!.children?.[1]?.block.attributes?.textAlignment).toBeUndefined()
  })
})

describe('list nesting under text blocks', () => {
  it('nests a bullet list under the preceding paragraph instead of an empty container', () => {
    const {tree} = parseMarkdown('Here are the items:\n\n- one\n- two')
    expect(tree).toHaveLength(1)
    const para = tree[0]!
    expect(para.block.type).toBe('Paragraph')
    expect(para.block.text).toBe('Here are the items:')
    expect(para.block.childrenType).toBe('Unordered')
    expect(para.children.map((c) => c.block.text)).toEqual(['one', 'two'])
  })

  it('nests an ordered list under the preceding paragraph', () => {
    const {tree} = parseMarkdown('Steps:\n1. first\n2. second')
    expect(tree).toHaveLength(1)
    expect(tree[0]!.block.childrenType).toBe('Ordered')
    expect(tree[0]!.children.map((c) => c.block.text)).toEqual(['first', 'second'])
  })

  it('nests a list directly under a heading when it is the only content', () => {
    const {tree} = parseMarkdown('## Tasks\n\n- alpha\n- beta')
    expect(tree).toHaveLength(1)
    const heading = tree[0]!
    expect(heading.block.type).toBe('Heading')
    expect(heading.block.childrenType).toBe('Unordered')
    expect(heading.children.map((c) => c.block.text)).toEqual(['alpha', 'beta'])
  })

  it('keeps heading, bullets and trailing content without an empty paragraph block', () => {
    const {tree} = parseMarkdown('# H\n\n- a\n- b\n\nAfter para.\n')
    expect(tree).toHaveLength(1)
    const heading = tree[0]!
    expect(heading.block.type).toBe('Heading')
    expect(heading.block.text).toBe('H')
    expect(heading.block.childrenType).toBe('Group')
    expect(heading.children).toHaveLength(2)
    const list = heading.children[0]!
    expect(list.block.type).not.toBe('Paragraph')
    expect(list.block.childrenType).toBe('Unordered')
    expect(list.children.map((item) => item.block.text)).toEqual(['a', 'b'])
    expect(heading.children[1]!.block.text).toBe('After para.')
  })

  it('re-wraps a heading-merged list when more content follows under the heading', () => {
    const {tree} = parseMarkdown('## Tasks\n\n- alpha\n- beta\n\nA closing note.')
    expect(tree).toHaveLength(1)
    const heading = tree[0]!
    expect(heading.block.childrenType).toBe('Group')
    expect(heading.children).toHaveLength(2)
    const container = heading.children[0]!
    expect(container.block.type).toBe('Slot')
    expect(container.block.text).toBe('')
    expect(container.block.childrenType).toBe('Unordered')
    expect(container.children.map((c) => c.block.text)).toEqual(['alpha', 'beta'])
    expect(heading.children[1]!.block.text).toBe('A closing note.')
  })

  it('exports and reimports heading + list + tail without adding a paragraph', () => {
    const tree = parseMarkdown('# H\n\n- a\n- b\n\nAfter para.\n').tree
    const md = blocksToMarkdown(doc(markdownBlockNodesToHMBlockNodes(tree)))
    expect(md).toContain('type:Slot')
    const again = parseMarkdown(md).tree
    expect(again[0]!.block.childrenType).toBe('Group')
    expect(again[0]!.children[0]!.block.type).toBe('Slot')
    expect(again[0]!.children[0]!.children.map((item) => item.block.text)).toEqual(['a', 'b'])
    expect(again[0]!.children[1]!.block.text).toBe('After para.')
    expect(blocksToMarkdown(doc(markdownBlockNodesToHMBlockNodes(again)))).toBe(md)
  })

  it('holds a list at the start of the document in a Slot', () => {
    const {tree} = parseMarkdown('- one\n- two')
    expect(tree).toHaveLength(1)
    expect(tree[0]!.block.type).toBe('Slot')
    expect(tree[0]!.block.text).toBe('')
    expect(tree[0]!.block.childrenType).toBe('Unordered')
    expect(tree[0]!.children).toHaveLength(2)
  })

  it('holds a list after a non-text block in a Slot', () => {
    const {tree} = parseMarkdown('```js\ncode\n```\n\n- one')
    expect(tree).toHaveLength(2)
    expect(tree[0]!.block.type).toBe('Code')
    expect(tree[1]!.block.type).toBe('Slot')
    expect(tree[1]!.block.text).toBe('')
    expect(tree[1]!.block.childrenType).toBe('Unordered')
  })

  it('does not merge a second list into an already-nested paragraph', () => {
    const {tree} = parseMarkdown('Intro:\n\n- one\n\n1. first')
    expect(tree).toHaveLength(2)
    expect(tree[0]!.block.childrenType).toBe('Unordered')
    expect(tree[1]!.block.type).toBe('Slot')
    expect(tree[1]!.block.text).toBe('')
    expect(tree[1]!.block.childrenType).toBe('Ordered')
  })

  it('never writes an empty paragraph to carry a list among plain siblings', () => {
    const cases = [
      '- one\n- two',
      '# H\n\n- a\n\nTail.',
      '# H\n\n```js\nx\n```\n\n1. a\n2. b\n\nTail.',
      '# A\n\n## B\n\n- a\n\nTail B.\n\n> quote\n\nMore.',
      'Intro:\n\n- one\n\n1. first\n\n> quoted',
    ]
    const emptyListParagraphs = (nodes: ReturnType<typeof parseMarkdown>['tree'], inList: boolean): number =>
      nodes.reduce((n, node) => {
        const type = node.block.childrenType
        const isList = type === 'Unordered' || type === 'Ordered' || type === 'Blockquote'
        const bad = !inList && node.block.type === 'Paragraph' && !node.block.text && isList && node.children.length > 0
        return n + (bad ? 1 : 0) + emptyListParagraphs(node.children, isList)
      }, 0)
    for (const markdown of cases) expect(emptyListParagraphs(parseMarkdown(markdown).tree, false)).toBe(0)
  })

  it('round-trips every Slot shape through export and reimport without change', () => {
    for (const markdown of [
      '- one\n- two\n\nAfter.',
      '# H\n\n- a\n- b\n\nTail.',
      '# A\n\n- a\n\nTail A.\n\n## B\n\n1. b\n\nTail B.',
      '# H\n\n```js\nx\n```\n\n> quoted\n\nTail.',
    ]) {
      const first = markdownBlockNodesToHMBlockNodes(parseMarkdown(markdown).tree)
      const md = blocksToMarkdown(doc(first))
      const second = markdownBlockNodesToHMBlockNodes(parseMarkdown(md).tree)
      expect(second).toEqual(first)
      expect(blocksToMarkdown(doc(second))).toBe(md)
    }
  })

  it('preserves an explicit container id from round-tripped markdown', () => {
    const {tree} = parseMarkdown('Intro: <!-- id:p1 -->\n\n<!-- id:list1 -->\n- one <!-- id:i1 -->')
    expect(tree).toHaveLength(2)
    expect(tree[0]!.block.id).toBe('p1')
    expect(tree[0]!.children).toHaveLength(0)
    const container = tree[1]!
    expect(container.block.id).toBe('list1')
    expect(container.block.text).toBe('')
    expect(container.block.childrenType).toBe('Unordered')
    expect(container.children[0]!.block.id).toBe('i1')
  })

  it('round-trips a paragraph with nested list items, preserving ids', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Paragraph',
          id: 'P1',
          text: 'Groceries:',
          annotations: [],
          attributes: {childrenType: 'Unordered'},
          link: '',
          revision: '',
        },
        children: [
          {
            block: {
              type: 'Paragraph',
              id: 'i1',
              text: 'apples',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
          {
            block: {
              type: 'Paragraph',
              id: 'i2',
              text: 'pears',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
        ],
      },
    ]
    const result = roundtrip(tree)
    expect(result).toHaveLength(1)
    expect(result[0]!.block.id).toBe('P1')
    expect((result[0]!.block.attributes as {childrenType?: string}).childrenType).toBe('Unordered')
    expect(result[0]!.children!.map((c) => c.block.id)).toEqual(['i1', 'i2'])
  })

  it('round-trips a heading whose only content is a list, preserving ids', () => {
    const tree: HMBlockNode[] = [
      {
        block: {
          type: 'Heading',
          id: 'H1',
          text: 'Tasks',
          annotations: [],
          attributes: {childrenType: 'Ordered'},
          link: '',
          revision: '',
        },
        children: [
          {
            block: {
              type: 'Paragraph',
              id: 'i1',
              text: 'first',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
          {
            block: {
              type: 'Paragraph',
              id: 'i2',
              text: 'second',
              annotations: [],
              attributes: {},
              link: '',
              revision: '',
            },
            children: [],
          },
        ],
      },
    ]
    const result = roundtrip(tree)
    expect(result).toHaveLength(1)
    expect(result[0]!.block.id).toBe('H1')
    expect((result[0]!.block.attributes as {childrenType?: string}).childrenType).toBe('Ordered')
    expect(result[0]!.children!.map((c) => c.block.id)).toEqual(['i1', 'i2'])
  })

  it('round-trips an invisible container document unchanged', () => {
    const tree: HMBlockNode[] = [
      {
        block: {type: 'Paragraph', id: 'P1', text: 'Intro', annotations: [], attributes: {}, link: '', revision: ''},
        children: [],
      },
      {
        block: {
          type: 'Paragraph',
          id: 'C1',
          text: '',
          annotations: [],
          attributes: {childrenType: 'Unordered'},
          link: '',
          revision: '',
        },
        children: [
          {
            block: {type: 'Paragraph', id: 'i1', text: 'one', annotations: [], attributes: {}, link: '', revision: ''},
            children: [],
          },
        ],
      },
    ]
    const result = roundtrip(tree)
    expect(result).toHaveLength(2)
    expect(result[0]!.block.id).toBe('P1')
    expect(result[0]!.children ?? []).toHaveLength(0)
    expect(result[1]!.block.id).toBe('C1')
    expect(result[1]!.block.text).toBe('')
    expect(result[1]!.children!.map((c) => c.block.id)).toEqual(['i1'])
  })
})

describe('parseMarkdown termination', () => {
  it('parses indented headings as headings instead of looping forever', () => {
    const {tree} = parseMarkdown('  ### Indented Heading <!-- id:AbCd1234 -->\n\n  body text')
    const nodes = markdownBlockNodesToHMBlockNodes(tree)
    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.block.type).toBe('Heading')
    expect(nodes[0]!.block.text).toBe('Indented Heading')
    expect(nodes[0]!.block.id).toBe('AbCd1234')
    expect(nodes[0]!.children![0]!.block.text).toBe('body text')
  })

  it.each([
    ['1-space indented heading', ' # Hello'],
    ['tab indented heading', '\t## Hello'],
    ['hash without space', '#nospace'],
    ['seven hashes', '####### too deep'],
    ['indented hash without space', '  #nospace'],
  ])('terminates on %s', (_label, md) => {
    const {tree} = parseMarkdown(md)
    const nodes = markdownBlockNodesToHMBlockNodes(tree)
    expect(nodes.length).toBeGreaterThan(0)
  })
})
