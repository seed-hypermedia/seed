import {describe, expect, test} from 'bun:test'
import {decode} from '../../crypto/cbor'
import {createComment, keyPairFromMnemonic, signerFromKeyPair} from '../../crypto/index'
import {
  commentMarkdown,
  paragraphContent,
  quotedBlock,
  replyVersions,
  summarize,
  targetIdJson,
  threadHref,
  threadRows,
  type RawComment,
} from '../logic'
import home from './hypermedia-home-comments.json'

const SERVER = 'https://hyper.media'
const HOME = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'

function c(id: string, t: number, text: string, parent = '', root = ''): RawComment {
  return {
    id: `zAuthor/${id}`,
    version: `v-${id}`,
    author: 'zAuthor',
    targetAccount: HOME,
    targetPath: '',
    replyParent: parent ? `zAuthor/${parent}` : '',
    replyParentVersion: parent ? `v-${parent}` : '',
    threadRoot: root ? `zAuthor/${root}` : '',
    threadRootVersion: root ? `v-${root}` : '',
    content: [{block: {id: 'b', type: 'Paragraph', text}, children: []}],
    createTime: new Date(t).toISOString(),
    visibility: 'PUBLIC',
  }
}

describe('summary', () => {
  test('the live hyper.media home: count, threads, reply counts', () => {
    const d = summarize(HOME, HOME, home.comments as any, home.authors as any, SERVER)
    expect(d.count).toBe(home.comments.length)
    expect(d.threads.length).toBe(home.comments.filter((x: any) => !x.threadRoot).length)
    const keys = d.threads.find((t) => t.id.endsWith('z6ABmJwg73c4Ty'))!
    expect(keys.replies).toBe(2)
    expect(keys.md).toBe('are keys extractable? can I link my desktop and mobile browser keys?')
    expect(keys.href).toBe('/c/zDnaeoRRKjNBZyRhCA7K4k9f3PLNHgDH1yRtLJuW1LHeXWeMZ/z6ABmJwg73c4Ty')
    expect(d.uid).toBe(HOME)
    expect(d.path).toBe('')
  })

  test('threads order by latest activity, private comments drop', () => {
    const p = {...c('p', 9000, 'secret'), visibility: 'PRIVATE'}
    const d = summarize(
      'k',
      `${HOME}/a/b`,
      [c('old', 1000, 'old'), c('new', 5000, 'new'), c('r', 8000, 'late reply', 'old', 'old'), p],
      {},
      SERVER,
    )
    expect(d.threads.map((t) => t.md)).toEqual(['old', 'new'])
    expect(d.count).toBe(3)
    expect(d.path).toBe('a/b')
  })
})

describe('thread', () => {
  test('replies nest under the comment they answer, oldest first', () => {
    const all = [
      c('root', 1, 'root'),
      c('a', 2, 'a', 'root', 'root'),
      c('b', 3, 'b', 'root', 'root'),
      c('a1', 4, 'a1', 'a', 'root'),
      c('other', 5, 'other thread'),
    ]
    const rows = threadRows('zAuthor/root', all, {zAuthor: {metadata: {name: 'Ana'}}}, SERVER)
    expect(rows.map((r) => [r.md, r.depth, r.parentName])).toEqual([
      ['root', 0, ''],
      ['a', 1, ''],
      ['a1', 2, 'Ana'],
      ['b', 1, ''],
    ])
    expect(rows[0]!.replies).toBe(3)
    expect(rows[0]!.name).toBe('Ana')
  })

  test('a reply targets the tapped comment, the root stays the thread root (RN bug fix)', () => {
    expect(replyVersions(c('a1', 4, 'a1', 'a', 'root'))).toEqual({
      replyCommentVersion: 'v-a1',
      rootReplyCommentVersion: 'v-root',
    })
    expect(replyVersions(c('root', 1, 'root'))).toEqual({
      replyCommentVersion: 'v-root',
      rootReplyCommentVersion: 'v-root',
    })
  })

  test('a reply to a reply signs replyParent = that reply, threadRoot = the root', async () => {
    const kp = keyPairFromMnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow')
    const docVersion = 'bafyreigdr56o6vhyt6wveb4bdnadzbfcs7hjymr4gsgbk6dpodkn7xk5ku'
    const parentV = 'bafyreifzfjxxmf4t5crvuvkpufpm4argcbv6wmjheun6xqojfukhbrwltq'
    const out = await createComment(
      {
        timestampMs: 1700000000000,
        docId: {uid: HOME, path: []},
        docVersion,
        content: paragraphContent('hi') as any,
        ...replyVersions({...c('x', 1, 'x', 'root', 'root'), version: parentV, threadRootVersion: docVersion}),
      },
      signerFromKeyPair(kp.privateKey),
    )
    const blob = decode(out.blobs[0]!.data) as any
    expect(String(blob.replyParent)).toBe(parentV)
    expect(String(blob.threadRoot)).toBe(docVersion)
    expect(blob.body).toEqual([{id: 'c1', text: 'hi', type: 'Paragraph', children: [], annotations: []}])
  })
})

test('ids and markdown', () => {
  expect(threadHref('zA/z6B')).toBe('/c/zA/z6B')
  expect(targetIdJson(HOME, ['a', '']).path).toEqual(['a'])
  expect(targetIdJson(HOME, []).path).toBe(null)
  expect(
    commentMarkdown(
      [
        {block: {id: '1', type: 'Paragraph', text: 'bold\n', annotations: [{type: 'Bold', starts: [0], ends: [4]}]}},
        {block: {id: '2', type: 'Paragraph', text: 'x', link: ''}},
      ] as any,
      SERVER,
    ),
  ).toBe('**bold**\n\nx')
})

describe('quotedBlock (margin notes)', () => {
  const UID = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
  const embed = (link: string, children: any[] = []) => ({block: {type: 'Embed', id: 'e1', link}, children})
  const para = (text: string) => ({block: {type: 'Paragraph', id: 'p1', text}, children: []})

  test('a comment that embeds a block of this document quotes that block, with or without a version or range', () => {
    const doc = ['projects', 'web-navigation-infrastructure']
    expect(
      quotedBlock([embed(`hm://${UID}/projects/web-navigation-infrastructure?v=bafy2&l#Dd4ExCI6`)] as any, UID, doc),
    ).toBe('Dd4ExCI6')
    expect(
      quotedBlock([embed(`hm://${UID}/projects/web-navigation-infrastructure#a_b-9[3:12]`)] as any, UID, doc),
    ).toBe('a_b-9')
    expect(
      quotedBlock([para('hi'), embed(`hm://${UID}/projects/web-navigation-infrastructure#x1+`)] as any, UID, doc),
    ).toBe('x1')
  })

  test('a quote of another document, a parent path or no block at all quotes nothing here', () => {
    const doc = ['projects', 'web-navigation-infrastructure']
    expect(quotedBlock([embed(`hm://${UID}/projects/other#Dd4ExCI6`)] as any, UID, doc)).toBe('')
    expect(quotedBlock([embed(`hm://${UID}/projects#Dd4ExCI6`)] as any, UID, doc)).toBe('')
    expect(quotedBlock([embed(`hm://${UID}/projects/web-navigation-infrastructure`)] as any, UID, doc)).toBe('')
    expect(quotedBlock([para('see #Dd4ExCI6')] as any, UID, doc)).toBe('')
    expect(quotedBlock([] as any, UID, doc)).toBe('')
  })

  test('summarize marks each top-level thread with the block it quotes', () => {
    const ref = `${UID}/notes`
    const c = (id: string, content: any[], extra: object = {}) => ({
      id: `${UID}/${id}`,
      version: 'v',
      author: UID,
      targetAccount: UID,
      targetPath: '/notes',
      content,
      createTime: {seconds: 1, nanos: 0},
      ...extra,
    })
    const d = summarize(
      ref,
      ref,
      [c('a', [embed(`hm://${UID}/notes?v=1#blk1`), para('yes')]), c('b', [para('plain')])] as any,
      {} as any,
      SERVER,
    )
    expect(d.threads.map((t) => [t.id.slice(-1), t.block]).sort()).toEqual([
      ['a', 'blk1'],
      ['b', ''],
    ])
  })
})
