import {
  deleteComment as createDeleteCommentBlob,
  updateComment as createUpdateCommentBlob,
} from '@seed-hypermedia/client'
import {useMutation} from '@tanstack/react-query'
import {createContext, PropsWithChildren, ReactNode, useContext, useMemo, useCallback, useState} from 'react'
import {
  HMBlockNode,
  HMComment,
  HMListCommentsByReferenceInput,
  HMListCommentsInput,
  HMListDiscussionsInput,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {
  useBlockDiscussions,
  useCommentReplyCount as useModelCommentReplyCount,
  useCommentVersions as useModelCommentVersions,
  useDocumentComments,
  useDocumentDiscussions,
} from './models/comments'
import {invalidateQueries} from './models/query-client'
import {queryKeys} from './models/query-keys'
import {useUniversalClient} from './routing'
import {hmId} from './utils/entity-id-url'
import {entityQueryPathToHmIdPath} from './utils/path-api'

/** A document reference waiting to be inserted in a specific comment draft. */
export type CommentDraftReference = {
  documentId: string
  commentId?: string
  link: string
}

const CommentDraftReferencesContext = createContext<{
  references: CommentDraftReference[]
  appendReference: (reference: CommentDraftReference) => void
  consumeReference: (reference: CommentDraftReference) => void
} | null>(null)

/** Keeps reference requests available until the matching comment editor is ready. */
export function CommentDraftReferenceProvider({children, documentId}: PropsWithChildren<{documentId?: string}>) {
  // A route change must clear draft references without keying the provider: a keyed provider
  // remounts the entire ResourcePage subtree, including the space sidebar and its scroll viewport.
  const [pending, setPending] = useState<{documentId?: string; references: CommentDraftReference[]}>(() => ({
    documentId,
    references: [],
  }))
  const references = pending.documentId === documentId ? pending.references : []
  const appendReference = useCallback(
    (reference: CommentDraftReference) => {
      setPending((previous) => ({
        documentId,
        references: [...(previous.documentId === documentId ? previous.references : []), reference],
      }))
    },
    [documentId],
  )
  const consumeReference = useCallback(
    (reference: CommentDraftReference) => {
      setPending((previous) => ({
        documentId,
        references: (previous.documentId === documentId ? previous.references : []).filter(
          (item) => item !== reference,
        ),
      }))
    },
    [documentId],
  )
  const value = useMemo(
    () => ({references, appendReference, consumeReference}),
    [references, appendReference, consumeReference],
  )
  return <CommentDraftReferencesContext.Provider value={value}>{children}</CommentDraftReferencesContext.Provider>
}

/** Returns the current page's pending comment references, if the page provides them. */
export function useCommentDraftReferences() {
  return useContext(CommentDraftReferencesContext)
}

/** Props passed to the inline comment editor renderer. */
export type InlineEditCommentProps = {
  comment: HMComment
  onSave: (content: HMBlockNode[]) => void
  onCancel: () => void
  isSaving: boolean
}

type CommentsProviderValue = {
  onReplyClick?: (comment: HMComment) => void
  onReplyCountClick?: (comment: HMComment) => void
  /** Render an inline editor for editing an existing comment. */
  renderInlineEditor?: (props: InlineEditCommentProps) => ReactNode
  /**
   * Desktop-only hook to subscribe to author resources for syncing.
   * No-op on web. This is a temporary workaround while syncing is improved.
   */
  useHackyAuthorsSubscriptions?: (authorIds: string[]) => void
  /**
   * When true, deleted comment content is shown with a "deleted" banner
   * using the version history (pre-deletion versions).
   * Enabled on desktop where the local node retains all blobs.
   * Disabled on web to respect the author's intent to delete.
   */
  showDeletedContent?: boolean
  /**
   * Optional. Called after a comment edit or delete is published locally,
   * with the target document id. Lets the desktop app push the resulting
   * change to destination servers (gated by the user's pushOnPublish setting).
   * No-op on web.
   */
  pushAfterCommentPublish?: (targetDocId: UnpackedHypermediaId) => void
}

const defaultCommentsContext: CommentsProviderValue = {
  onReplyClick: (comment: HMComment) => {
    console.log('onReplyClick not implemented', comment)
  },
  onReplyCountClick: (comment: HMComment) => {
    console.log('onReplyCountClick not implemented', comment)
  },
  renderInlineEditor: undefined,
  useHackyAuthorsSubscriptions: undefined,
  showDeletedContent: false,
}

const CommentsContext = createContext<CommentsProviderValue>(defaultCommentsContext)

export function CommentsProvider({
  children,
  onReplyClick = defaultCommentsContext.onReplyClick,
  onReplyCountClick = defaultCommentsContext.onReplyCountClick,
  renderInlineEditor,
  useHackyAuthorsSubscriptions,
  showDeletedContent = false,
  pushAfterCommentPublish,
}: PropsWithChildren<CommentsProviderValue>) {
  return (
    <CommentsContext.Provider
      value={useMemo(
        () => ({
          onReplyClick,
          onReplyCountClick,
          renderInlineEditor,
          useHackyAuthorsSubscriptions,
          showDeletedContent,
          pushAfterCommentPublish,
        }),
        [
          onReplyClick,
          onReplyCountClick,
          renderInlineEditor,
          useHackyAuthorsSubscriptions,
          showDeletedContent,
          pushAfterCommentPublish,
        ],
      )}
    >
      {children}
    </CommentsContext.Provider>
  )
}

export function useCommentsServiceContext() {
  const context = useContext(CommentsContext)
  if (!context) {
    throw new Error('CommentsContext not found')
  }
  return context
}

export function useCommentsService(params: HMListCommentsInput) {
  return useDocumentComments(params.targetId)
}

export function useDiscussionsService(params: HMListDiscussionsInput) {
  return useDocumentDiscussions(params.targetId, params.commentId)
}

export function useBlockDiscussionsService(params: HMListCommentsByReferenceInput) {
  return useBlockDiscussions(params.targetId)
}

export function useHackyAuthorsSubscriptions(authorIds: string[]) {
  const context = useCommentsServiceContext()
  context.useHackyAuthorsSubscriptions?.(authorIds)
}

export function isRouteEqualToCommentTarget({
  id,
  comment,
}: {
  id: UnpackedHypermediaId
  comment: HMComment
}): UnpackedHypermediaId | null {
  if (!id) return null

  const targetRoute = hmId(`${comment.targetAccount}${comment.targetPath}`, {
    version: comment.targetVersion,
  })

  if (targetRoute.uid == id.uid && targetRoute.path?.join('/') == id.path?.join('/')) {
    return null
  }

  return targetRoute
}

export function useDeleteComment() {
  const client = useUniversalClient()
  const {pushAfterCommentPublish} = useCommentsServiceContext()

  return useMutation({
    mutationFn: async (params: {comment: HMComment; signingAccountId: string}) => {
      if (!client.getSigner) {
        throw new Error('Signing not available on this platform')
      }
      const signer = client.getSigner(params.signingAccountId)
      const publishInput = await createDeleteCommentBlob(
        {
          commentId: params.comment.id,
          targetAccount: params.comment.targetAccount,
          targetPath: params.comment.targetPath || '',
          targetVersion: params.comment.targetVersion,
          visibility: params.comment.visibility === 'PRIVATE' ? 'Private' : '',
        },
        signer,
      )
      await client.publish(publishInput)
    },
    onSuccess: (_result, params) => {
      // Invalidate all comment-related queries to refresh the UI.
      // refetchType 'all' also refreshes comment views that are unmounted right
      // now — web disables refetchOnMount, so they'd otherwise show stale data
      // when remounted (#812).
      invalidateQueries([queryKeys.QUERY_BLOCK], {refetchType: 'all'})
      invalidateQueries([queryKeys.DOCUMENT_DISCUSSION], {refetchType: 'all'})
      invalidateQueries([queryKeys.DOCUMENT_COMMENTS], {refetchType: 'all'})
      if (params.comment.replyParent) invalidateQueries([queryKeys.COMMENT_REPLY_COUNT], {refetchType: 'all'})
      invalidateQueries([queryKeys.BLOCK_DISCUSSIONS], {refetchType: 'all'})
      invalidateQueries([queryKeys.ACTIVITY_FEED], {refetchType: 'all'})
      invalidateQueries([queryKeys.SEARCH], {refetchType: 'all'})
      pushAfterCommentPublish?.(
        hmId(params.comment.targetAccount, {path: entityQueryPathToHmIdPath(params.comment.targetPath || '')}),
      )
    },
  })
}

/** Mutation hook to edit an existing comment. */
export function useUpdateComment() {
  const client = useUniversalClient()
  const {pushAfterCommentPublish} = useCommentsServiceContext()

  return useMutation({
    mutationFn: async (params: {comment: HMComment; newContent: HMBlockNode[]; signingAccountId: string}) => {
      if (!client.getSigner) {
        throw new Error('Signing not available on this platform')
      }
      const signer = client.getSigner(params.signingAccountId)
      const publishInput = await createUpdateCommentBlob(
        {
          commentId: params.comment.id,
          targetAccount: params.comment.targetAccount,
          targetPath: params.comment.targetPath || '',
          targetVersion: params.comment.targetVersion,
          content: params.newContent,
          replyParentVersion: params.comment.replyParentVersion || null,
          rootReplyCommentVersion: params.comment.threadRootVersion || null,
          visibility: params.comment.visibility === 'PRIVATE' ? 'Private' : '',
        },
        signer,
      )
      await client.publish(publishInput)
    },
    onSuccess: (_result, params) => {
      // refetchType 'all': see useDeleteComment above (#812).
      invalidateQueries([queryKeys.QUERY_BLOCK], {refetchType: 'all'})
      invalidateQueries([queryKeys.DOCUMENT_DISCUSSION], {refetchType: 'all'})
      invalidateQueries([queryKeys.DOCUMENT_COMMENTS], {refetchType: 'all'})
      invalidateQueries([queryKeys.BLOCK_DISCUSSIONS], {refetchType: 'all'})
      invalidateQueries([queryKeys.ACTIVITY_FEED], {refetchType: 'all'})
      invalidateQueries([queryKeys.COMMENT_VERSIONS], {refetchType: 'all'})
      invalidateQueries([queryKeys.SEARCH], {refetchType: 'all'})
      pushAfterCommentPublish?.(
        hmId(params.comment.targetAccount, {path: entityQueryPathToHmIdPath(params.comment.targetPath || '')}),
      )
    },
  })
}

/** Query hook to fetch all versions (edit history) of a comment. */
export function useCommentVersions(commentId: string | null | undefined) {
  return useModelCommentVersions(commentId)
}

export function useCommentReplyCount({id}: {id: string}) {
  return useModelCommentReplyCount({id})
}
