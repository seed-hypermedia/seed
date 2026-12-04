// Fixed API responses for the four home-navigation cases in read.test.contract.
// routes.ts reserves localhost for this site; it never proxies to a live server.
const site = 'read-fixture'
const root = `hm://${site}`
const bookmarkUid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const bookmarkRef = `hm://${bookmarkUid}/bookmark-fixture`
const oldVersion = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const pages = ['Glossary', ...Array.from({length: 20}, (_, i) => `Page ${i + 1}`)]
const rows = pages.map((name) => ({
  id: {uid: site, path: [name.toLowerCase().replace(' ', '-')]},
  metadata: {name},
  authors: [site],
}))
const api = (json: unknown) => Response.json({json})

export function readFixture(url: URL): Response {
  const id = url.searchParams.get('id')
  switch (url.pathname) {
    case '/hm/api/config':
      return Response.json({registeredAccountUid: site})
    case '/api/Account':
      if (id === site) return api({type: 'account', metadata: {name: 'Hypermedia'}})
      break
    case '/api/DocumentInfo':
      if (id === bookmarkRef)
        return api({
          type: 'document',
          id: {uid: bookmarkUid, path: ['bookmark-fixture']},
          version: 'latest-fixture',
          activitySummary: {commentCount: 1, latestChangeTime: {seconds: '1738368000'}},
        })
      break
    case '/api/Resource': {
      if (id === bookmarkRef || id === `${bookmarkRef}?v=${oldVersion}`) {
        const fixed = id !== bookmarkRef
        return api({
          type: 'document',
          document: {
            account: bookmarkUid,
            path: '/bookmark-fixture',
            version: fixed ? oldVersion : 'latest-fixture',
            updateTime: '2025-01-01T00:00:00Z',
            metadata: {name: fixed ? 'Archived fixture' : 'Latest fixture'},
            authors: [],
            content: [
              {block: {id: 'other', type: 'Paragraph', text: 'Not the saved block.'}},
              {block: {id: 'wanted', type: 'Code', text: fixed ? 'archived block text' : 'latest block text'}},
            ],
          },
        })
      }
      const name = id === root ? 'Hypermedia' : rows.find((r) => `${root}/${r.id.path[0]}` === id)?.metadata.name
      if (!name) return api({type: 'not-found'})
      return api({
        type: 'document',
        document: {
          metadata: {name},
          authors: [site],
          content: [{block: {id: 'intro', type: 'Paragraph', text: `Welcome to ${name}.`}}],
        },
      })
    }
    case '/api/Query': {
      const [include] = JSON.parse(url.searchParams.get('includes') ?? '[]')
      if (include?.space === site && ['Children', 'AllDescendants'].includes(include.mode))
        return api({results: include.path === '' ? rows : []})
      break
    }
    case '/api/ListComments':
      return api({comments: [], authors: {}})
  }
  return new Response('No such read fixture', {status: 404})
}
