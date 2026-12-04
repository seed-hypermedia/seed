import {expect, test} from 'bun:test'
import {inlineMarkdown} from '../markdown'
import {hmUrl, linkTarget, parseRef, refFromUrl} from '../ids'
import {commentMarkdown} from '../../discuss/logic'

const ctx = {server: 'https://hyper.media'}
const html = (text: string, annotations: any[] = []) => Bun.markdown.html(inlineMarkdown(text, annotations, ctx)).trim()

test('nested marks stay open across inner annotation boundaries', () => {
  expect(
    html('abcd', [
      {type: 'Bold', starts: [0], ends: [4]},
      {type: 'Italic', starts: [1], ends: [3]},
    ]),
  ).toBe('<p><strong>a<em>bc</em>d</strong></p>')
  expect(
    html('one two three', [
      {type: 'Bold', starts: [0], ends: [13]},
      {type: 'Strike', starts: [4], ends: [7]},
    ]),
  ).toBe('<p><strong>one <del>two</del> three</strong></p>')
})

test('an intraword italic annotation is emphasis rather than visible underscores', () => {
  expect(html('abcd', [{type: 'Italic', starts: [1], ends: [3]}])).toBe('<p>a<em>bc</em>d</p>')
})

// Known remaining limitation: Exact/CommonMark delimiters cannot express this
// crossing by simply reopening the inner mark.
test('crossing intraword bold and italic preserve every visible character', () => {
  const md = inlineMarkdown(
    'xabcy',
    [
      {type: 'Bold', starts: [1], ends: [3]},
      {type: 'Italic', starts: [2], ends: [4]},
    ],
    ctx,
  )
  expect(
    Bun.markdown
      .html(md)
      .replace(/<[^>]*>/g, '')
      .trim(),
  ).toBe('xabcy')
})

test('plain block text cannot inject headings, lists, entities or images on later lines', () => {
  expect(html('plain\n# heading\n- item\n![alt](https://example.com) &amp;')).toBe(
    '<p>plain\n# heading\n- item\n![alt](https://example.com) &amp;amp;</p>',
  )
})

test('link destinations encode unbalanced parentheses and backslashes', () => {
  const md = inlineMarkdown('link', [{type: 'Link', starts: [0], ends: [4], link: 'https://example.com/a)b\\c'}], ctx)
  expect(md).toBe('[link](/web/https%3A%2F%2Fexample.com%2Fa%29b%5Cc)')
})

test('document links cannot execute active URL schemes', () => {
  expect(linkTarget('javascript:alert(1)')).toBe('')
  expect(linkTarget('data:text/html,hello')).toBe('')
  expect(linkTarget('mailto:person@example.com')).toBe('mailto:person@example.com')
})

test('a decoded ref preserves literal percent escapes and URL-reserved path characters', () => {
  const ref = refFromUrl('hm://alice/100%2520/a%3Fb%23c')!
  expect(parseRef(ref)).toEqual({uid: 'alice', path: ['100%20', 'a?b#c']})
  expect(hmUrl(ref)).toBe('hm://alice/100%2520/a%3Fb%23c')
})

test('gateway contact pages are not mistaken for document account IDs', () => {
  expect(refFromUrl('https://hyper.media/hm/contact')).toBeNull()
})

test('comment code fences cannot be closed by the literal code body', () => {
  const md = commentMarkdown([{block: {id: 'c', type: 'Code', text: '```\n# literal'}}], ctx.server)
  expect(Bun.markdown.html(md).trim()).toBe('<pre><code>```\n# literal\n</code></pre>')
})

test('crossing intraword italic then bold preserve every visible character', () => {
  const md = inlineMarkdown(
    'xabcy',
    [
      {type: 'Italic', starts: [1], ends: [3]},
      {type: 'Bold', starts: [2], ends: [4]},
    ],
    ctx,
  )
  expect(
    Bun.markdown
      .html(md)
      .replace(/<[^>]*>/g, '')
      .trim(),
  ).toBe('xabcy')
})

test('crossing marks with spaces at the edge keep both emphases', () => {
  const md = inlineMarkdown(
    'one two three',
    [
      {type: 'Bold', starts: [0], ends: [7]},
      {type: 'Italic', starts: [4], ends: [13]},
    ],
    ctx,
  )
  expect(
    Bun.markdown
      .html(md)
      .replace(/<[^>]*>/g, '')
      .trim(),
  ).toBe('one two three')
})
