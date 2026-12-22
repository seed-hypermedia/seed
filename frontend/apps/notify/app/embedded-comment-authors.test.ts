import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it} from 'vitest'
import {getEmbeddedCommentCandidateIds, resolveEmbeddedCommentAuthorUids} from './embedded-comment-authors'

const quoted = 'z6MkQuotedFixture'

function embed(link: string, children: HMBlockNode[] = []): HMBlockNode {
  return {block: {type: 'Embed', id: 'b' + link.length, link, text: '', attributes: {}}, children} as HMBlockNode
}

describe('getEmbeddedCommentCandidateIds', () => {
  it('reads a comment embedded by its own id, with or without a version or block', () => {
    expect(getEmbeddedCommentCandidateIds([embed(`hm://${quoted}/z6KWfBeAjb4YW5?v=bafy2bzaced`)])).toEqual([
      `${quoted}/z6KWfBeAjb4YW5`,
    ])
    expect(getEmbeddedCommentCandidateIds([embed(`hm://${quoted}/z6KWfBeAjb4YW5#blk1`)])).toEqual([
      `${quoted}/z6KWfBeAjb4YW5`,
    ])
  })

  it('reads a comment embedded through the document URL that opens it', () => {
    expect(
      getEmbeddedCommentCandidateIds([embed(`hm://z6MkSpace/tasks/one?panel=comments/${quoted}/z6KWfBeAjb4YW5`)]),
    ).toEqual([`${quoted}/z6KWfBeAjb4YW5`])
  })

  it('finds embeds in nested blocks and lists each comment once', () => {
    const link = `hm://${quoted}/z6KWfBeAjb4YW5`
    expect(getEmbeddedCommentCandidateIds([embed(link, [embed(link), embed(`hm://${quoted}/other`)])])).toEqual([
      `${quoted}/z6KWfBeAjb4YW5`,
      `${quoted}/other`,
    ])
  })

  it('ignores embeds that cannot be a comment, and blocks that are not embeds', () => {
    const paragraph = {
      block: {type: 'Paragraph', id: 'p', text: 'see', link: `hm://${quoted}/z6KWfBeAjb4YW5`, attributes: {}},
      children: [],
    } as unknown as HMBlockNode
    expect(
      getEmbeddedCommentCandidateIds([
        embed(`hm://${quoted}`),
        embed(`hm://${quoted}/:profile`),
        embed(`hm://${quoted}/notes/deep-document`),
        embed('https://example.test/page'),
        paragraph,
      ]),
    ).toEqual([])
  })
})

describe('resolveEmbeddedCommentAuthorUids', () => {
  it('returns the authors of the embedded comments and skips candidates that are not comments', async () => {
    const authors = await resolveEmbeddedCommentAuthorUids(
      [embed(`hm://${quoted}/z6KWfBeAjb4YW5`), embed(`hm://z6MkSpace/top-level-document`)],
      async (commentId) => {
        if (commentId === `${quoted}/z6KWfBeAjb4YW5`) return quoted
        throw new Error('comment not found')
      },
    )
    expect(Array.from(authors)).toEqual([quoted])
  })
})
