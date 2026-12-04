// pkg:read — the sources app.contract's read resources ask. `epoch` is bumped by pull to refresh: a new epoch drops
// the module caches for that server, so the next answer is fresh (the old one stays on screen while it loads).
import type {SecretStore} from '../identity'
import {checkPin} from './pin'
import {openSite} from './open-site'
import type {Sources} from '../../app.contract.d.ts'
import {forgetAll, loadAuthors, loadDirectory, loadDocs} from './load'

const epochs = new Map<string, number>()
function epochSeen(server: string, epoch: number) {
  if (epoch !== (epochs.get(server) ?? 0)) {
    forgetAll(server)
  }
  epochs.set(server, epoch)
}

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

const readSources: Partial<Sources> = {
  readRecentVisits: (_args, store) => recentVisits(store),
  readSaveRecent: ([kind, url, server, title], store) => saveRecent(store, kind, url, server, title),
  readOpenSite: async ([input, asWeb]) => openSite(input, asWeb),
  // WORKAROUND (Exact): the web build's server render (host/web-js/build.mjs `main-server.js`)
  // installs no reserved `exactTime` answer, so once the app has any TS source the prerender asks the data module
  // for it and the build fails. Browser and native hosts answer `exactTime` themselves before the data module is
  // asked, so this is reached only by that prerender. The lead may move this into app.ts.
  readDocs: async ([server, refs, epoch]) => {
    epochSeen(server, epoch)
    return loadDocs(server, refs)
  },
  readCheckPin: async ([server, url]) => checkPin(server, url),
  readDirectory: async ([server, uid, epoch]) => {
    epochSeen(server, epoch)
    return loadDirectory(server, uid)
  },
  readAuthors: async ([server, uids, epoch]) => {
    epochSeen(server, epoch)
    return loadAuthors(server, uids)
  },
}

// The reserved-source workaround (comment above): typed outside `Sources`, which has no `exactTime` key.
export const sources = {...readSources, exactTime: async () => ({epochAtZero: 0, utcOffset: 0})} as Partial<Sources>
