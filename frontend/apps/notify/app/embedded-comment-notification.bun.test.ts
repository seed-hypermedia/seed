import {Timestamp} from '@bufbuild/protobuf'
import type {Event} from '@shm/shared'
import {Comment} from '@shm/shared/client/.generated/documents/v3alpha/comments_pb'
import {Block, BlockNode} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import {afterEach, beforeEach, expect, it, mock} from 'bun:test'
import {mkdtempSync, rmSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {
  cleanup,
  createSubscription,
  getAllNotifications,
  initDatabase,
  markNotificationConfigVerified,
  setNotificationConfig,
} from './db'

const owner = 'z6MkOwnerFixture'
const author = 'z6MkAuthorFixture'
const quoted = 'z6MkQuotedFixture'
const cid = 'bafkreigh2akiscaildcuj3pww4f2ptib34dm5x3dpljubjkbzfgutz5jum'
const id = author + '/stable-tsid'
const quotedCommentId = quoted + '/quoted-tsid'
const quotedEmail = 'quoted@example.test'
const sent = mock(async (..._args: unknown[]) => ({messageId: 'observed'}))
const stamp = () => new Timestamp({seconds: BigInt(Math.floor(Date.now() / 1000))})

function commentEmbedding(link: string, commentAuthor = author) {
  return new Comment({
    id: commentAuthor + '/stable-tsid',
    version: cid,
    targetAccount: owner,
    targetPath: 'post',
    targetVersion: 'v1',
    author: commentAuthor,
    createTime: stamp(),
    updateTime: stamp(),
    content: [
      new BlockNode({block: new Block({id: 'block-embed', type: 'Embed', link})}),
      new BlockNode({block: new Block({id: 'block-text', type: 'Paragraph', text: 'are you sure about this?'})}),
    ],
  })
}

let comment = commentEmbedding('hm://' + quotedCommentId + '?v=bafy2bzaced')
mock.module('./mailer', () => ({sendEmail: sent}))
mock.module('./notify-request', () => ({
  grpcClient: {comments: {getComment: async () => comment}},
  requestAPI: async (kind: string, input: any) => {
    if (kind === 'Resource') return {type: 'document', document: {metadata: {name: 'Post'}, authors: [owner]}}
    if (kind === 'Comment') {
      // Only the quoted comment exists; a document with the same URL shape is not a comment.
      if (input === quotedCommentId) return {author: quoted}
      if (input === id) return {author}
      throw new Error('comment not found: ' + input)
    }
    if (kind === 'ResourceMetadata') return {metadata: {name: 'Post'}}
    if (kind === 'Account') return {type: 'account', id: {uid: input}, metadata: {name: 'Name of ' + input}}
    throw new Error('unexpected API: ' + kind)
  },
}))
const {processImmediateNotifications} = await import('./email-notifier')

function blob(commentAuthor = author): Event {
  return {
    account: commentAuthor,
    data: {
      case: 'newBlob',
      value: {blobType: 'Comment', cid, author: commentAuthor, resource: 'hm://' + commentAuthor + '/stable-tsid'},
    },
    eventTime: stamp(),
    observeTime: stamp(),
  } as Event
}

let dir: string
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'seed-embedded-comment-notification-'))
  process.env.DATA_DIR = dir
  sent.mockClear()
  comment = commentEmbedding('hm://' + quotedCommentId + '?v=bafy2bzaced')
  await initDatabase()
  createSubscription({id: quoted, email: quotedEmail})
  setNotificationConfig(quoted, quotedEmail)
  expect(markNotificationConfigVerified(quoted, quotedEmail)).toBe(true)
})
afterEach(() => {
  cleanup()
  rmSync(dir, {recursive: true, force: true})
})

it('notifies the author of a comment that another comment embeds', async () => {
  await processImmediateNotifications([blob()])
  expect(getAllNotifications(quoted).map((row) => row.reason)).toEqual(['mention'])
  expect(getAllNotifications(quoted)[0]).toMatchObject({commentId: id})
  expect(sent).toHaveBeenCalledTimes(1)
  expect(sent.mock.calls[0]?.[0]).toBe(quotedEmail)
  expect(sent.mock.calls[0]?.[4]).toMatchObject({feedbackId: 'mention'})
})

it('notifies the author when the comment is embedded through its document URL', async () => {
  comment = commentEmbedding('hm://' + owner + '/post?panel=comments/' + quotedCommentId)
  await processImmediateNotifications([blob()])
  expect(getAllNotifications(quoted).map((row) => row.reason)).toEqual(['mention'])
  expect(sent).toHaveBeenCalledTimes(1)
})

it('does not notify the owner of a space whose top-level document is embedded', async () => {
  comment = commentEmbedding('hm://' + quoted + '/some-document')
  await processImmediateNotifications([blob()])
  expect(getAllNotifications(quoted)).toHaveLength(0)
  expect(sent).not.toHaveBeenCalled()
})

it('does not notify people who embed their own comment', async () => {
  comment = commentEmbedding('hm://' + quotedCommentId, quoted)
  await processImmediateNotifications([blob(quoted)])
  expect(getAllNotifications(quoted)).toHaveLength(0)
  expect(sent).not.toHaveBeenCalled()
})
