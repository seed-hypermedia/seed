// pkg:read — Search and go (Seed Browser direction, step 5). One field for addresses, search and questions.
// Addresses open through the existing exact-address path (open-site.ts) and never reach search. Typed words ask the
// Seed server's Search API; bookmarks and Ask are matched in the view, which already holds them.
import {api} from './client'

/** One Seed network result: where it opens and how its row reads. */
export type SearchHit = {kind: 'Doc' | 'Person' | 'Comment'; url: string; title: string; detail: string}

/** The answer for one (server, query): the Seed network results for typed words. */
export type SearchGo = {server: string; query: string; hits: SearchHit[]; error: string}

/** The fewest characters of typed text that start a network search. */
export const MIN_QUERY = 2
const MAX_HITS = 8

const hasScheme = (value: string) => /^[a-z][a-z\d+.-]*:/i.test(value)

/** The text a search runs for: typed words, not a link with a scheme (hm:, https: …). */
export function searchText(input: string): string {
  const value = input.trim()
  return value.length < MIN_QUERY || hasScheme(value) ? '' : value
}

function hmUrl(id: any): string {
  return typeof id?.id === 'string' && id.id.startsWith('hm://') ? id.id : ''
}

/** Map the Search API's entities to rows. A comment opens the document it is on. */
export function searchHits(entities: any[]): SearchHit[] {
  const hits: SearchHit[] = []
  const seen = new Set<string>()
  for (const e of entities ?? []) {
    const url = hmUrl(e?.id)
    const snippet = typeof e?.title === 'string' ? e.title.trim() : ''
    const names: string[] = (Array.isArray(e?.parentNames) ? e.parentNames : [])
      .filter((n: unknown): n is string => typeof n === 'string')
      .map((n: string) => n.trim())
      .filter((n: string) => n !== '')
    // A title match comes back cut short; the last parent name is then the whole title.
    const last = names[names.length - 1] ?? ''
    const whole = snippet !== '' && last !== snippet && last.startsWith(snippet)
    const title = whole ? last : snippet
    if (!url || !title) continue
    const kind = e.type === 'profile' || e.type === 'contact' ? 'Person' : e.type === 'comment' ? 'Comment' : 'Doc'
    const key = `${kind}|${url}|${e.commentId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    // Where it lives: the site, then the nearest parent, never the result's own title.
    const parents = names.filter((n) => n !== title)
    const place = parents.length > 1 ? `${parents[0]} › ${parents[parents.length - 1]}` : parents[0] ?? ''
    const label = kind === 'Doc' ? 'Document' : kind === 'Person' ? 'Profile' : 'Comment'
    hits.push({kind, url, title, detail: place ? `${label} · ${place}` : label})
    if (hits.length === MAX_HITS) break
  }
  return hits
}

/** Answer the Search and go field for one server and text. Only typed words reach the network. */
export async function loadSearchGo(server: string, query: string): Promise<SearchGo> {
  const base = {server, query, hits: [] as SearchHit[], error: ''}
  const text = searchText(query)
  if (!text || server === '') return base
  try {
    const payload = await api(server, 'Search', {query: text})
    return {...base, hits: searchHits(payload?.entities)}
  } catch (e: any) {
    return {...base, error: e?.message || 'Search failed.'}
  }
}
