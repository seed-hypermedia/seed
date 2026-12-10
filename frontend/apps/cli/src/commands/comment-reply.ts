import type {HMComment} from '@seed-hypermedia/client/hm-types'

/**
 * Returns the version CIDs a new reply to `parent` must reference.
 *
 * `threadRoot` on a comment is the root's record ID (`<uid>/<tsid>`), not a CID, so a reply to a
 * reply takes the root's version from `threadRootVersion`. A reply to a top-level comment uses the
 * parent's own version as the thread root.
 */
export function replyVersions(parent: Pick<HMComment, 'version' | 'threadRootVersion'>): {
  replyCommentVersion: string
  rootReplyCommentVersion: string
} {
  return {
    replyCommentVersion: parent.version,
    rootReplyCommentVersion: parent.threadRootVersion || parent.version,
  }
}
