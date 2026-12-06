import {expect, spyOn, test} from 'bun:test'
import type {Args, Storage, Store} from '../../../app.contract.d.ts'
import {bookmarkSources} from '../bookmark-reader'
import {loadDoc} from '../load'

const server = 'https://bookmark-fixture.test'
const uid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const home = `hm://${uid}`
const url = `${home}/page`

function fixture() {
  let file: Uint8Array | undefined
  let failNextWrite = false
  const storage = {
    fs: {
      async readFile() {
        if (!file) throw Object.assign(new Error(), {code: 'ENOENT'})
        return file
      },
      async atomicWriteFile(_path: string, bytes: Uint8Array) {
        if (failNextWrite) {
          failNextWrite = false
          throw new Error('Device write failed')
        }
        file = bytes
      },
    },
  } as unknown as Storage
  const store = {} as Store
  return {
    write: (...args: Args<'readBookmarkWrite'>) => bookmarkSources.readBookmarkWrite!(args, store, storage),
    shelf: (owner: string) => bookmarkSources.readBookmarkShelf!([owner], store, storage),
    counts: (...args: Args<'readBookmarkCounts'>) => bookmarkSources.readBookmarkCounts!(args, store, storage),
    failNextWrite: () => {
      failNextWrite = true
    },
    dump: () => JSON.parse(new TextDecoder().decode(file)),
  }
}

test('same URL is independent for two identities and No identity; examples are not saved records', async () => {
  const f = fixture()
  for (const owner of ['', 'alice', 'bob'])
    await f.write(server, owner, 'toggle', url, owner || 'anonymous', 'v1', 1, 100, '', '', '')
  await f.write(server, 'alice', 'remove', home, '', '', 0, 0, '', '', '')
  expect((await f.shelf('alice')).items.map((b) => b.url)).not.toContain(home)
  expect((await f.shelf('bob')).items.find((b) => b.url === home)?.example).toBe(true)
  expect(f.dump()[0].items).toEqual([{url, title: 'anonymous'}])
  await f.write(server, 'alice', 'forget-owner', '', '', '', 0, 0, '', '', '')
  expect((await f.shelf('alice')).saved).toEqual([])
  expect((await f.shelf('bob')).saved).toEqual([url])
  expect((await f.shelf('')).seen).toHaveLength(1)
})

test('file retains selectors and all comment fields, checks only doc refs, and uses existing exact native detail routes', async () => {
  const author = 'zDnaeoRRKjNBZyRhCA7K4k9f3PLNHgDH1yRtLJuW1LHeXWeMZ'
  const f = fixture(),
    exact = `${url}?v=fixed#block[1:4]`,
    id = `${author}/z6ABmJwg73c4Ty`
  for (const address of [exact, `${home}/:profile`, `${home}/:sessions`, 'https://example.org/a?q=1#b']) {
    await f.write(server, '', 'toggle', address, address, 'v1', 3, 100, '', '', '')
  }
  await f.write(server, '', 'toggle', `hm://${id}`, 'Comment', '', 0, 0, id, url, author)
  expect(f.dump()[0].items[0]).toEqual({
    url: `hm://${id}`,
    title: 'Comment',
    commentId: id,
    targetUrl: url,
    authorAccountId: author,
  })
  const shelf = await f.shelf('')
  expect(shelf.eligible.map((b) => b.url)).toEqual([exact])
  expect(shelf.details.map((b) => b.href.split('?')[0])).toEqual([`/c/${id}`, `/a/${uid}`])
  expect(shelf.saved).toContain(exact)
})

// Discussion and directory bookmarks open native screens that never acknowledge a count, so a count would never clear.
test('bookmarks that open a native discussion or directory screen are not checked for changes', async () => {
  const f = fixture()
  for (const address of [`${url}/:comments`, `${home}/:directory`, url]) {
    await f.write(server, '', 'toggle', address, address, 'v1', 0, 100, '', '', '')
  }
  const shelf = await f.shelf('')
  expect(shelf.details.map((b) => b.url).sort()).toEqual([`${home}/:directory`, `${url}/:comments`])
  expect(shelf.eligible.map((b) => b.url)).toEqual([url])
})

test('check is scoped; one new comment clears after successful acknowledgement without rewriting the record', async () => {
  const f = fixture()
  await f.write(server, 'a', 'toggle', url, 'First title', 'v1', 0, 1000, '', '', '')
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      json: {
        type: 'document',
        id: {uid, path: ['page']},
        version: 'v1',
        activitySummary: {commentCount: 1, latestChangeTime: {seconds: '1'}},
      },
    }),
  )
  try {
    const count = async (epoch: number) => {
      const shelf = await f.shelf('a')
      return f.counts(server, 'a', shelf.eligible, shelf.seen, epoch, shelf.items)
    }
    const fresh = await count(2)
    expect(fresh).toMatchObject({owner: 'a', server, epoch: 2})
    expect(fresh.items[0]).toMatchObject({count: 1, countLabel: '1 new comment'})
    await f.write(server, 'a', 'ack', url, 'Changed title', 'v1', 1, 1000, '', '', '')
    expect((await count(3)).items[0]).toMatchObject({count: 0, title: 'First title'})
    fetch.mockRejectedValue(new Error('offline'))
    expect((await count(4)).items[0]?.count).toBe(0)
  } finally {
    fetch.mockRestore()
  }
})

test('unsupported exact targets fail locally; a moved supported doc is not followed, even on retry', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({json: {type: 'redirect', redirectTarget: home}}),
  )
  try {
    for (const address of [`${url}/:activity`, `${url}/a%2Fb`]) {
      const result = await loadDoc(server, `bookmark:${address}`)
      expect(result).toMatchObject({ref: `bookmark:${address}`, uid: '', blocks: [], bookmarkUrl: ''})
      expect(result.error).not.toBe('')
      expect(result.shareUrl === address || result.shareUrl === '').toBe(true)
    }
    expect(fetch).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++) expect((await loadDoc(server, `bookmark:${url}`)).error).toContain('redirects')
    expect(fetch.mock.calls.map(([r]) => new URL(String(r)).searchParams.get('id'))).toEqual([url, url])
  } finally {
    fetch.mockRestore()
  }
})

test('a saved fixed block reads the exact revision and returns only the requested block', async () => {
  const version = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
  const input = `${url}?v=${version}#wanted`
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      json: {
        type: 'document',
        document: {
          account: uid,
          path: '/page',
          version,
          content: [
            {block: {type: 'Paragraph', id: 'other', text: 'Not the bookmark'}},
            {block: {type: 'Paragraph', id: 'wanted', text: 'The saved block'}},
          ],
        },
      },
    }),
  )
  try {
    const page = await loadDoc(server, `bookmark:${input}`)
    expect(page).toMatchObject({error: '', version, bookmarkUrl: input, shareUrl: input})
    expect(page.blocks.map((b) => b.id)).toEqual(['wanted'])
    expect(fetch.mock.calls.map(([r]) => new URL(String(r)).searchParams.get('id'))).toEqual([`${url}?v=${version}`])
  } finally {
    fetch.mockRestore()
  }
})

test('acknowledging a fixed block checkpoints the latest summary without changing the saved address', async () => {
  const f = fixture()
  const old = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
  const address = `${url}?v=${old}#wanted`
  let head = 'head-1',
    comments = 2,
    seconds = '2'
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      json: {
        type: 'document',
        id: {uid, path: ['page']},
        version: head,
        activitySummary: {commentCount: comments, latestChangeTime: {seconds}},
      },
    }),
  )
  try {
    await f.write(server, 'alice', 'toggle', address, 'Archived', old, 1, 1000, '', '', '')
    expect((await f.shelf('alice')).seen).toEqual([{url: address, version: 'head-1', comments: 2, changeTime: 2000}])
    const count = async (epoch: number) => {
      const shelf = await f.shelf('alice')
      return (await f.counts(server, 'alice', shelf.eligible, shelf.seen, epoch, shelf.items)).items[0]!
    }
    head = 'head-2'
    comments = 4
    seconds = '3'
    expect(await count(1)).toMatchObject({count: 3, countLabel: '2 new comments, new version'})
    await f.write(server, 'alice', 'ack', address, 'New title must not replace this', old, 1, 1000, '', '', '')
    expect(await count(2)).toMatchObject({url: address, title: 'Archived', count: 0})
    fetch.mockRejectedValue(new Error('offline'))
    await f.write(server, 'alice', 'ack', address, 'Archived', old, 1, 1000, '', '', '')
    expect((await f.shelf('alice')).seen).toEqual([{url: address, version: 'head-2', comments: 4, changeTime: 3000}])
    expect((await f.shelf('')).seen).toEqual([])
    for (const [request] of fetch.mock.calls) expect(new URL(String(request)).searchParams.get('id')).toBe(url)
  } finally {
    fetch.mockRestore()
  }
})


test('a saved range shows only the selected code points with clipped marks at its fixed revision', async () => {
  const version = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
  const input = `${url}?v=${version}#wanted%5B1%3A4%5D`
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({json: {type: 'document', document: {account: uid, path: '/page', version, content: [
      {block: {type: 'Paragraph', id: 'other', text: 'Sibling'}, children: [
        {block: {type: 'Paragraph', id: 'wanted', text: 'A😀BéZ', annotations: [
          {type: 'Bold', starts: [0], ends: [3]},
        ]}, children: [{block: {type: 'Paragraph', id: 'child', text: 'Child'}}]},
      ]},
    ]}}}),
  )
  try {
    const page = await loadDoc(server, `bookmark:${input}`)
    expect(page).toMatchObject({error: '', version, bookmarkUrl: input, shareUrl: input, children: []})
    expect(page.blocks.map(({id, md}) => ({id, md}))).toEqual([{id: 'wanted', md: '**😀B**é'}])
    expect(fetch.mock.calls.map(([r]) => new URL(String(r)).searchParams.get('id'))).toEqual([`${url}?v=${version}`])
    for (const fragment of ['wanted[4:6]', 'wanted[2:2]', 'missing[0:1]']) {
      const missing = `${url}?v=${version}#${fragment}`
      const result = await loadDoc(server, `bookmark:${missing}`)
      expect(result).toMatchObject({blocks: [], bookmarkUrl: '', shareUrl: missing})
      expect(result.error).toContain(fragment.startsWith('missing') ? 'requested block' : 'requested text range')
    }
  } finally {
    fetch.mockRestore()
  }
})


test('a committed web address with a gateway-like path stays HTTPS on save, reload and remove', async () => {
  const f = fixture()
  const committed = `https://example.com/hm/${uid}?keep=a%2Fb#saved`
  await f.write(server, '', 'toggle', committed, 'Web', '', 0, 0, '', '', '')
  const shelf = await f.shelf('')
  expect(shelf.saved).toEqual([committed])
  expect(shelf.items[0]).toMatchObject({url: committed, kind: 'Web'})
  expect(shelf.eligible).toEqual([])
  await f.write(server, '', 'remove', committed, '', '', 0, 0, '', '', '')
  expect((await f.shelf('')).saved).toEqual([])
})

test('retry after a failed atomic write saves exactly one bookmark', async () => {
  const f = fixture()
  const save = () => f.write(server, '', 'toggle', url, 'Page', 'v1', 0, 100, '', '', '')
  f.failNextWrite()
  await expect(save()).rejects.toThrow('Device write failed')
  expect((await f.shelf('')).saved).toEqual([])
  await save()
  expect((await f.shelf('')).saved).toEqual([url])
})
