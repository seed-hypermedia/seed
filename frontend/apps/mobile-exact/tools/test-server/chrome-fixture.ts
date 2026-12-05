import {base58btc} from 'multiformats/bases/base58'
import {cidFromBytes, verifyBlob} from '../../src/crypto/blob'
import {decode} from '../../src/crypto/cbor'
import {commentRecordIdFromBlob} from '../../src/crypto/comment'
import type {RawComment} from '../../src/discuss/logic'

const account = 'z6MkhMSRCyK9KkAzTmzTKSfuNMaEuYZUJacWmbqiHYkCQgSW'
const site = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const root = `hm://${site}`
const version = 'bafyreigdr56o6vhyt6wveb4bdnadzbfcs7hjymr4gsgbk6dpodkn7xk5ku'
const api = (data: unknown) => Response.json({json: data})
const content = (text: string) => [{block: {id: 'p', type: 'Paragraph', text}}]
const recent = Date.parse('2025-02-26T08:35:37.400Z')
const fixtureRoot = `${site}/fixture-thread`
const fixtureComment = (id: string, text: string, time: number, threadRoot?: string): RawComment => ({
  id,
  version,
  author: site,
  targetAccount: site,
  targetPath: '',
  content: content(text),
  createTime: time,
  ...(threadRoot ? {threadRoot, replyParent: threadRoot} : {}),
})
let mode = ''
let comments: RawComment[] = []
let profile: {name: string; summary: string} | null = null
let genesis = ''
let head = ''
let changes: {id: string; deps: string[]}[] = []

/** Opt-in synthetic backing store for Contract tests. No network forwarding. */
export async function chromeFixture(req: Request): Promise<Response | null> {
  const url = new URL(req.url)
  if (req.method === 'POST' && url.pathname === '/chrome/reset') {
    const data = (await req.json()) as {mode?: string}
    if (!['read', 'discuss', 'profile'].includes(data.mode ?? '')) return new Response(null, {status: 400})
    mode = data.mode === 'read' ? '' : data.mode!
    comments =
      mode === 'discuss'
        ? [
            fixtureComment(fixtureRoot, 'Fixture discussion root', recent),
            fixtureComment(`${site}/fixture-reply-1`, 'Fixture reply one', recent + 1, fixtureRoot),
            fixtureComment(`${site}/fixture-reply-2`, 'Fixture reply two', recent + 2, fixtureRoot),
            ...[1, 2, 3].map((i) =>
              fixtureComment(`${site}/fixture-thread-${i}`, `Other thread ${i}`, recent - i * 1000),
            ),
          ]
        : []
    profile = null
    genesis = head = ''
    changes = []
    return Response.json({ok: true})
  }
  if (!mode) return null
  const id = url.searchParams.get('id')
  if (req.method === 'GET') {
    if (mode === 'profile' && url.pathname === '/api/Account' && id === account)
      return api(profile ? {type: 'account', metadata: profile, id: {version: head}} : {type: 'account-not-found'})
    if (mode === 'profile' && url.pathname === '/api/Resource' && id === `hm://${account}`)
      return api(
        profile
          ? {type: 'document', document: {account, path: '', genesis, version: head, generationInfo: {generation: 1}}}
          : {type: 'not-found'},
      )
    if (
      mode === 'profile' &&
      url.pathname === '/api/ListChanges' &&
      url.searchParams.get('targetId') === `hm://${account}`
    )
      return api({latestVersion: head, changes})
    if (mode === 'discuss' && url.pathname === '/api/Resource') {
      const comment = comments.find((c) => `hm://${c.id}` === id)
      if (comment) return api({type: 'comment', comment})
      if (id === root)
        return api({
          type: 'document',
          document: {metadata: {name: 'Hypermedia'}, version, content: content('Fixture home'), authors: [site]},
        })
    }
    if (mode === 'discuss' && url.pathname === '/api/ResourceMetadata' && id === root)
      return api({metadata: {name: 'Hypermedia'}})
    if (mode === 'discuss' && url.pathname === '/api/ListComments') {
      const target = JSON.parse(url.searchParams.get('targetId') ?? '{}')
      if (target.uid === site && !target.path?.length) return api({comments, authors: {}})
    }
    return null
  }
  if (url.pathname !== '/api/PublishBlobs' || req.method !== 'POST') return null
  const bad = () => Response.json({error: 'Not a signed fixture write'}, {status: 400})
  const {blobs} = decode<{blobs: {data: Uint8Array; cid?: string}[]}>(new Uint8Array(await req.arrayBuffer()))
  if (
    !blobs?.length ||
    !blobs.every((b) => verifyBlob(b.data) && (!b.cid || b.cid === cidFromBytes(b.data).toString()))
  )
    return bad()
  const values = blobs.map((b) => decode<Record<string, any>>(b.data))
  if (!values.every((b) => base58btc.encode(b.signer) === account)) return bad()
  if (mode === 'discuss') {
    const b = values[0]!
    if (
      values.length !== 1 ||
      b.type !== 'Comment' ||
      base58btc.encode(b.space) !== site ||
      b.path !== '' ||
      b.version?.map(String).join('.') !== version
    )
      return bad()
    const id = await commentRecordIdFromBlob(blobs[0]!.data)
    const parent = comments.find((c) => c.version === b.replyParent?.toString())
    const rootComment = comments.find((c) => c.version === b.threadRoot?.toString())
    if (
      (b.replyParent || b.threadRoot) &&
      (!parent || !rootComment || (parent.threadRoot || parent.id) !== rootComment.id)
    )
      return bad()
    comments.push({
      id,
      version: cidFromBytes(blobs[0]!.data).toString(),
      author: account,
      targetAccount: site,
      targetPath: '',
      content: b.body.map(({children: _, ...block}: Record<string, any>) => ({block})),
      createTime: Number(b.ts),
      ...(parent && rootComment
        ? {replyParent: parent.id, threadRoot: rootComment.id, threadRootVersion: rootComment.version}
        : {}),
    })
  } else {
    const index = values.findIndex((b) => b.type === 'Change' && b.body?.ops)
    if (index < 0) return bad()
    const change = values[index]!
    const attrs = change.body.ops.flatMap((op: Record<string, any>) => (op.type === 'SetAttributes' ? op.attrs : []))
    const name = attrs.find((attr: Record<string, any>) => attr.key?.[0] === 'name')?.value
    const summary = attrs.find((attr: Record<string, any>) => attr.key?.[0] === 'summary')?.value
    const nextGenesis = String(change.genesis)
    const deps = change.deps?.map(String)
    if (
      typeof name !== 'string' ||
      typeof summary !== 'string' ||
      deps?.length !== 1 ||
      deps[0] !== (head || nextGenesis) ||
      (genesis && genesis !== nextGenesis)
    )
      return bad()
    if (!genesis) {
      if (!values.some((b, i) => b.type === 'Change' && !b.body && blobs[i]!.cid === nextGenesis)) return bad()
      genesis = nextGenesis
      changes.push({id: genesis, deps: []})
    }
    head = cidFromBytes(blobs[index]!.data).toString()
    changes.push({id: head, deps})
    profile = {name, summary}
  }
  return api({})
}
