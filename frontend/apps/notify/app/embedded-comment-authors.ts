import {extractCommentIdFromUrl} from '@seed-hypermedia/client'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'

/**
 * The comment ids (`<author uid>/<tsid>`) that the Embed blocks of a comment may point at.
 *
 * A comment is embedded either by its own id (`hm://<uid>/<tsid>`) or by a document URL that
 * opens it (`…?panel=comments/<uid>/<tsid>` or `…/:comments/<uid>/<tsid>`). The first form has
 * the same shape as a top-level document, so every id returned here is a candidate that the
 * caller confirms by loading the comment.
 */
export function getEmbeddedCommentCandidateIds(content: HMBlockNode[] | null | undefined): string[] {
  const ids = new Set<string>()
  function walk(blockNode: HMBlockNode) {
    const {block} = blockNode
    if (block?.type === 'Embed' && block.link) {
      const candidate = getCommentCandidateId(block.link)
      if (candidate) ids.add(candidate)
    }
    for (const child of blockNode.children || []) walk(child)
  }
  for (const blockNode of content || []) walk(blockNode)
  return Array.from(ids)
}

function getCommentCandidateId(link: string): string | null {
  const addressed = extractCommentIdFromUrl(link)
  if (addressed) return addressed
  const id = unpackHmId(link)
  const segment = id?.path?.length === 1 ? id.path[0] : null
  // A `:`-prefixed segment is a view of the account (`:profile`, `:directory`), never a comment.
  if (!id?.uid || !segment || segment.startsWith(':')) return null
  return `${id.uid}/${segment}`
}

/**
 * Resolves the accounts whose comments a comment embeds, so they can be notified like the people it
 * mentions. A candidate that is not a comment (a top-level document with the same URL shape), or a
 * comment that cannot be loaded, contributes nobody.
 */
export async function resolveEmbeddedCommentAuthorUids(
  content: HMBlockNode[] | null | undefined,
  loadCommentAuthorUid: (commentId: string) => Promise<string | null>,
): Promise<Set<string>> {
  const authorUids = new Set<string>()
  for (const commentId of getEmbeddedCommentCandidateIds(content)) {
    try {
      const authorUid = await loadCommentAuthorUid(commentId)
      if (authorUid) authorUids.add(authorUid)
    } catch {
      // Not a comment, or not available on this node: nobody to notify for this embed.
    }
  }
  return authorUids
}
