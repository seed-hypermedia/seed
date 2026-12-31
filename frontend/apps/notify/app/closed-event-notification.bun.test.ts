import {Timestamp} from '@bufbuild/protobuf'
import type {Event} from '@shm/shared'
import {Comment} from '@shm/shared/client/.generated/documents/v3alpha/comments_pb'
import {Annotation, Block, BlockNode} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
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
  registerInboxAccount,
  setNotificationConfig,
} from './db'
import {getNotificationStateSnapshot} from './notification-state'

// A private space owned by `space`. Alice comments in it and mentions three people:
// Bob, a member with a verified email here; Dave, a member who never registered with this server; and Carol,
// who registered here but is not a member.
const space = 'z6MkSpaceFixture'
const alice = 'z6MkAliceFixture'
const bob = 'z6MkBobFixture'
const carol = 'z6MkCarolFixture'
const dave = 'z6MkDaveFixture'
const members = new Set([space, alice, bob, dave])
const cid = 'bafkreigh2akiscaildcuj3pww4f2ptib34dm5x3dpljubjkbzfgutz5jum'
const id = alice + '/stable-tsid'
const secretText = 'the merger closes on friday'
const secretTitle = 'Acquisition plan'
// A private space on the same server that none of these people belong to.
const otherSpace = 'z6MkotherSpaceOnTheSameServer'
const otherSpaceSecretTitle = 'Layoff list'

const sent = mock(async (..._args: unknown[]) => ({messageId: 'observed'}))
const stamp = () => new Timestamp({seconds: BigInt(Math.floor(Date.now() / 1000))})
const mentionOf = (uid: string, at: number) =>
  new Annotation({type: 'Embed', link: 'hm://' + uid + '/:profile', starts: [at], ends: [at + 1]})

const comment = new Comment({
  id,
  version: cid,
  targetAccount: space,
  targetPath: 'acquisition',
  targetVersion: 'v1',
  author: alice,
  createTime: stamp(),
  updateTime: stamp(),
  content: [
    new BlockNode({
      block: new Block({
        id: 'block-1',
        type: 'Paragraph',
        text: '￼ ￼ ￼ ' + secretText,
        annotations: [mentionOf(bob, 0), mentionOf(carol, 2), mentionOf(dave, 4)],
      }),
    }),
  ],
})

let open = false
const readerChecks: Array<{cid: string; accounts: string[]}> = []

mock.module('./mailer', () => ({sendEmail: sent}))
// Bun keeps a module mock for every test file that runs after this one, so the mock reads closed content only
// while one of these tests runs; for the others it is the service without a token.
let readsClosedContent = false
// How many anonymous scopes are open: daemon reads made meanwhile carry no token.
let anonymousDepth = 0
mock.module('./daemon-auth', () => ({
  daemonAuth: {
    readsClosedContent: () => readsClosedContent,
    headers: () => ({}),
    fetch,
    offerAgain: () => {},
    anonymously: <T>(fn: () => Promise<T>) => {
      anonymousDepth++
      return fn().finally(() => anonymousDepth--)
    },
  },
}))
mock.module('./notify-request', () => ({
  grpcClient: {
    comments: {getComment: async () => comment},
    accessControl: {
      checkBlobReaders: async (input: {cid: string; accounts: string[]}) => {
        readerChecks.push(input)
        return {open, readers: input.accounts.filter((account) => open || members.has(account))}
      },
    },
  },
  requestAPI: async (kind: string, input: any) => {
    if (kind === 'Resource') return {type: 'document', document: {metadata: {name: secretTitle}, authors: [space]}}
    if (kind === 'Comment') return {author: alice}
    if (kind === 'ResourceMetadata') {
      // Like the daemon: a private document of another space answers the site server only.
      if (input?.uid === otherSpace) {
        if (anonymousDepth > 0) throw new Error('permission denied')
        return {metadata: {name: otherSpaceSecretTitle}}
      }
      return {metadata: {name: secretTitle}}
    }
    if (kind === 'Account') {
      const name = input === space ? 'Acme Team' : input === alice ? 'Alice Author' : 'Someone'
      return {type: 'account', id: {uid: input}, metadata: {name, siteUrl: null}}
    }
    throw new Error('unexpected API: ' + kind)
  },
}))
const {processImmediateNotifications} = await import('./email-notifier')

function blob(): Event {
  return {
    account: alice,
    data: {case: 'newBlob', value: {blobType: 'Comment', cid, author: alice, resource: 'hm://' + id}},
    eventTime: stamp(),
    observeTime: stamp(),
  } as Event
}

/** Undoes URL escapes, so a leak hidden inside a link's query string is seen too. */
const decodeEscapes = (text: string) =>
  text.replace(/(%[0-9a-f]{2})+/gi, (escaped) => {
    try {
      return decodeURIComponent(escaped)
    } catch {
      return escaped
    }
  })

const allRows = (accountId: string) => getAllNotifications(accountId, {includePrivate: true})

let dir: string
beforeEach(async () => {
  readsClosedContent = true
  dir = mkdtempSync(join(tmpdir(), 'seed-closed-event-notification-'))
  process.env.DATA_DIR = dir
  sent.mockClear()
  readerChecks.length = 0
  open = false
  await initDatabase()
  for (const [account, email] of [
    [bob, 'bob@example.test'],
    [carol, 'carol@example.test'],
  ] as const) {
    createSubscription({id: account, email})
    setNotificationConfig(account, email)
    expect(markNotificationConfigVerified(account, email)).toBe(true)
  }
})
afterEach(() => {
  readsClosedContent = false
  cleanup()
  rmSync(dir, {recursive: true, force: true})
})

it('notifies members of a private space and nobody else', async () => {
  await processImmediateNotifications([blob()])

  expect(allRows(bob)).toMatchObject([{reason: 'mention', private: true, commentId: id}])
  expect(allRows(dave)).toMatchObject([{reason: 'mention', private: true}])
  expect(allRows(carol)).toEqual([])

  // One question about the event itself, one about everybody it would notify.
  expect(readerChecks[0]).toEqual({cid, accounts: []})
  expect(new Set(readerChecks[1]?.accounts)).toEqual(new Set([bob, carol, dave, space]))
})

it('emails a member without the author, the document title or the text', async () => {
  await processImmediateNotifications([blob()])

  expect(sent).toHaveBeenCalledTimes(1)
  const [to, subject, body] = sent.mock.calls[0] as [string, string, {text: string; html: string}]
  expect(to).toBe('bob@example.test')
  expect(subject).toBe('You were mentioned in Acme Team')
  for (const leaked of [secretText, secretTitle, 'Alice Author', 'acquisition', 'stable-tsid']) {
    expect(subject).not.toContain(leaked)
    expect(decodeEscapes(body.text)).not.toContain(leaked)
    expect(decodeEscapes(body.html)).not.toContain(leaked)
  }
})

it('returns private rows only to the account key', async () => {
  registerInboxAccount(bob)
  await processImmediateNotifications([blob()])

  expect(getNotificationStateSnapshot(bob, {includePrivate: true}).inbox.notifications).toHaveLength(1)
  // A delegated session key: the web app, which reads no private content.
  expect(getNotificationStateSnapshot(bob, {}).inbox.notifications).toEqual([])
  expect(getNotificationStateSnapshot(bob, {siteUid: space}).inbox.notifications).toEqual([])
  expect(getAllNotifications(bob)).toEqual([])
})

it('keeps an open event as it was: registered accounts only, full email', async () => {
  open = true
  await processImmediateNotifications([blob()])

  expect(allRows(bob)).toHaveLength(1)
  expect(allRows(bob)[0]?.private).toBeUndefined()
  expect(allRows(carol)).toHaveLength(1)
  expect(allRows(dave)).toEqual([])
  expect(readerChecks).toEqual([{cid, accounts: []}])
  expect(sent).toHaveBeenCalledTimes(2)
  expect((sent.mock.calls[0] as [string, string])[1]).toContain(secretTitle)
})

it('does not put the title of a private document into a notification about an open comment that links it', async () => {
  // Anyone can write an open comment that links a private document of another space. Notify reads its daemon
  // as the site server, which may read that document, so the name lookup must not be made that way.
  open = true
  const block = comment.content[0]!.block!
  const link = new Annotation({
    type: 'Embed',
    link: 'hm://' + otherSpace + '/layoffs',
    starts: [6],
    ends: [7],
    attributes: {mentionKind: 'document'} as never,
  })
  block.annotations.push(link)
  try {
    await processImmediateNotifications([blob()])
  } finally {
    block.annotations.pop()
  }

  expect(sent).toHaveBeenCalledTimes(2)
  for (const call of sent.mock.calls as unknown as Array<[string, string, {text: string; html: string}]>) {
    const everything = decodeEscapes(JSON.stringify(call))
    expect(everything).not.toContain(otherSpaceSecretTitle)
  }
  expect(JSON.stringify([allRows(bob), allRows(carol)])).not.toContain(otherSpaceSecretTitle)
})

it('does not name a private document of another space in a closed notification either', async () => {
  const block = comment.content[0]!.block!
  block.annotations.push(
    new Annotation({
      type: 'Embed',
      link: 'hm://' + otherSpace + '/layoffs',
      starts: [6],
      ends: [7],
      attributes: {mentionKind: 'document'} as never,
    }),
  )
  try {
    await processImmediateNotifications([blob()])
  } finally {
    block.annotations.pop()
  }

  expect(allRows(bob)).toHaveLength(1)
  expect(JSON.stringify(allRows(bob))).not.toContain(otherSpaceSecretTitle)
})
