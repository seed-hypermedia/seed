import {describe, expect, it} from 'vitest'
import {blocksToMarkdown} from '../src/blocks-to-markdown'
import type {HMBlockNode, HMDocument} from '../src/hm-types'
import {markdownBlockNodesToHMBlockNodes, parseInlineFormatting, parseMarkdown} from '../src/markdown-to-blocks'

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

function paragraph(text: string, annotations: unknown[] = []): HMBlockNode {
  return {block: {type: 'Paragraph', id: 'P1', text, annotations, attributes: {}}, children: []} as HMBlockNode
}

function link(start: number, end: number, url: string) {
  return {type: 'Link', starts: [start], ends: [end], link: url}
}

const COMMENT_URL =
  'https://seedteamtalks.hyper.media/i/find-and-join-space?panel=comments/z6MkqTsc8G4hsqpDsjBHCKSyTXe64VdLPFTmhSdN5iLBvePN/z6Ksm9FDJ4yB57'

describe('bare URLs in markdown text', () => {
  it('links a URL written straight into a sentence', () => {
    const raw = `Posted at ${COMMENT_URL} for review`
    const {text, annotations} = parseInlineFormatting(raw)
    expect(text).toBe(raw)
    expect(annotations).toEqual([link(10, 10 + COMMENT_URL.length, COMMENT_URL)])
  })

  it('links a URL that is the whole text, and http as well as https', () => {
    expect(parseInlineFormatting('http://example.com/a').annotations).toEqual([link(0, 20, 'http://example.com/a')])
  })

  it('leaves sentence punctuation and unopened brackets out of the link', () => {
    const cases: [string, string][] = [
      ['See https://example.com/a.', 'https://example.com/a'],
      ['See https://example.com/a, then b', 'https://example.com/a'],
      ['Is it https://example.com/a?', 'https://example.com/a'],
      ['(see https://example.com/a)', 'https://example.com/a'],
      ['(see https://example.com/a).', 'https://example.com/a'],
      ['[see https://example.com/a]', 'https://example.com/a'],
      ['https://en.wikipedia.org/wiki/Seed_(disambiguation)', 'https://en.wikipedia.org/wiki/Seed_(disambiguation)'],
      ['https://example.com/a?b=1&c=2#frag', 'https://example.com/a?b=1&c=2#frag'],
      ['https://example.com/snake_case_path/x', 'https://example.com/snake_case_path/x'],
    ]
    for (const [raw, url] of cases) {
      const {text, annotations} = parseInlineFormatting(raw)
      expect(text, raw).toBe(raw)
      const start = raw.indexOf(url)
      expect(annotations, raw).toEqual([link(start, start + url.length, url)])
    }
  })

  it('links a URL inside emphasis without swallowing the closing marker', () => {
    const {text, annotations} = parseInlineFormatting('**https://example.com/a** and _https://example.com/b_')
    expect(text).toBe('https://example.com/a and https://example.com/b')
    expect(annotations).toEqual(
      expect.arrayContaining([
        {type: 'Bold', starts: [0], ends: [21]},
        link(0, 21, 'https://example.com/a'),
        {type: 'Italic', starts: [26], ends: [47]},
        link(26, 47, 'https://example.com/b'),
      ]),
    )
    expect(annotations).toHaveLength(4)
  })

  it('leaves a URL alone in a code span, a code block, and with its colon escaped', () => {
    expect(parseInlineFormatting('run `curl https://example.com/a` now')).toEqual({
      text: 'run curl https://example.com/a now',
      annotations: [{type: 'Code', starts: [4], ends: [30]}],
    })
    expect(parseInlineFormatting('literal https\\://example.com/a')).toEqual({
      text: 'literal https://example.com/a',
      annotations: [],
    })
    const {tree} = parseMarkdown('```\ncurl https://example.com/a\n```\n')
    const [code] = markdownBlockNodesToHMBlockNodes(tree)
    expect(code!.block.type).toBe('Code')
    expect((code!.block as {annotations?: unknown[]}).annotations ?? []).toEqual([])
  })

  it('does not link inside the label or target of an explicit link', () => {
    expect(parseInlineFormatting('[https://a.example/x](https://b.example/y)')).toEqual({
      text: 'https://a.example/x',
      annotations: [link(0, 19, 'https://b.example/y')],
    })
    expect(parseInlineFormatting('<https://example.com/a>').annotations).toEqual([link(0, 21, 'https://example.com/a')])
  })

  it('does not link a scheme with no host, or one glued to a word', () => {
    expect(parseInlineFormatting('the https:// prefix').annotations).toEqual([])
    expect(parseInlineFormatting('xhttps://example.com').annotations).toEqual([])
  })

  it('links bare URLs in list items, headings and table cells', () => {
    const {tree} = parseMarkdown(
      '# At https://example.com/h\n\n- item https://example.com/l\n\n| a |\n| --- |\n| https://example.com/t |\n',
    )
    const links: string[] = []
    const walk = (nodes: HMBlockNode[]) => {
      for (const n of nodes) {
        for (const a of (n.block as {annotations?: {type: string; link?: string}[]}).annotations ?? []) {
          if (a.type === 'Link') links.push(a.link!)
        }
        walk(n.children ?? [])
      }
    }
    walk(markdownBlockNodesToHMBlockNodes(tree))
    expect(links.sort()).toEqual(['https://example.com/h', 'https://example.com/l', 'https://example.com/t'])
  })

  it('round-trips a URL that is deliberately not a link, and one that is', () => {
    const text = 'plain https://example.com/a and linked https://example.com/b.'
    const annotations = [link(39, 60, 'https://example.com/b')]
    const md = blocksToMarkdown(doc([paragraph(text, annotations)]))
    expect(md).toContain('plain https\\://example.com/a and linked [https://example.com/b](https://example.com/b).')
    const [back] = markdownBlockNodesToHMBlockNodes(parseMarkdown(md).tree)
    expect(back!.block.text).toBe(text)
    expect((back!.block as {annotations?: unknown[]}).annotations).toEqual(annotations)
  })
})
