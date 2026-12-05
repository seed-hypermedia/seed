import type {SecretStore} from '../identity'

// Device-local browsing data belongs in the data source, not Contract settings.
// A synchronous read/modify/write plus queued mutation keeps clear/revisits ordered.
export type RecentVisit = {kind: string; url: string; server: string; title: string}
const recentKey = 'seed-read-recents'
const recentTarget = (r: RecentVisit) =>
  r.url.toLowerCase().startsWith('hm://') ? `${r.server}/hm/${r.url.slice(5)}` : r.url
export function recentVisits(store: SecretStore): RecentVisit[] {
  const raw = store.get(recentKey)
  if (!raw) return []
  const rows: unknown = JSON.parse(raw)
  if (!Array.isArray(rows)) throw new Error('Invalid recent visits')
  return rows
    .filter(
      (r): r is RecentVisit =>
        r &&
        ['seed', 'web'].includes(r.kind) &&
        ['url', 'server', 'title'].every((k) => typeof r[k] === 'string') &&
        validRecent(r),
    )
    .slice(0, 32)
}
function validRecent(r: RecentVisit): boolean {
  try {
    const u = new URL(r.url)
    return (
      !u.username &&
      !u.password &&
      (['http:', 'https:'].includes(u.protocol) || (r.kind === 'seed' && u.protocol === 'hm:'))
    )
  } catch {
    return false
  }
}
export function saveRecent(
  store: SecretStore,
  kind: string,
  url: string,
  server: string,
  title: string,
): RecentVisit[] {
  if (kind === 'clear') {
    store.forget(recentKey)
    return []
  }
  const visit = {kind, url, server, title: kind === 'web' || !title ? url : title}
  if (!['seed', 'web'].includes(kind) || !validRecent(visit)) return recentVisits(store)
  const rows = [
    visit,
    ...recentVisits(store).filter(
      (r) => !(r.kind === kind && r.server === server && recentTarget(r) === recentTarget(visit)),
    ),
  ].slice(0, 32)
  store.set(recentKey, JSON.stringify(rows))
  return rows
}
