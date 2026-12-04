// Fixed API responses for the four home-navigation cases in read.test.contract.
// routes.ts reserves localhost for this site; it never proxies to a live server.
const site = 'read-fixture'
const root = `hm://${site}`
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
    case '/api/Resource': {
      const name = id === root ? 'Hypermedia' : rows.find((r) => `${root}/${r.id.path[0]}` === id)?.metadata.name
      if (!name) return api({type: 'not-found'})
      return api({
        type: 'document',
        document: {
          metadata: {name}, authors: [site],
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
