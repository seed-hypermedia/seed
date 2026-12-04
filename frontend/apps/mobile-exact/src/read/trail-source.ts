import {TRAIL_LIMITS, TrailSession, type TrailCommand, type TrailFiles, type TrailIntent, type TrailResult} from './trails'

// Source arguments are positional in Contract but arrive at the data module as a tuple.
export type TrailArgs = [op: string, token: string, kind: string, url: string, server: string, title: string, tabId: number, y: number]
const tokenOf = (intent: TrailIntent | null) => intent ? `${intent.sessionId}:${intent.intentId}` : ''

function project(r: TrailResult, error = r.error) {
  const tab = r.snapshot.tabs.find(t => t.id === r.snapshot.selectedTabId)!
  const entry = tab.entries[tab.cursor]
  const target = entry?.committed ?? entry?.requested
  return {
    token: tokenOf(r.intent),
    kind: target?.kind ?? '', url: target?.url ?? '', server: target?.server ?? '', title: entry?.title ?? '',
    y: entry?.position?.y ?? -1,
    tabs: r.snapshot.tabs.map(t => {
      const e = t.entries[t.cursor]
      return {id: t.id, label: e?.title || e?.committed?.url || e?.requested.url || 'New tab'}
    }),
    selected: tab.id, canBack: tab.cursor > 0, canForward: tab.cursor + 1 < tab.entries.length,
    canUndo: !!r.snapshot.closedTab && r.snapshot.tabs.length < TRAIL_LIMITS.tabs,
    error: error || r.notice || (r.durable ? '' : 'Trails could not be saved on this device.'),
  }
}

async function apply(session: TrailSession, [op, token, kind, url, server, title, tabId, y]: TrailArgs) {
  if (op === 'resume') return project(await session.dispatch({type: 'resume'}))
  const r = session.view()
  const selected = r.snapshot.selectedTabId
  const intent = r.intent
  // Never substitute the current intent for a callback from an older frame or reader.
  if (token !== tokenOf(intent)) return project(r, 'Stale trail command.')
  if (!Number.isFinite(y) || (y !== -1 && (y < 0 || y > 1e9))) return project(r, 'Invalid trail offset.')
  const tab = r.snapshot.tabs.find(t => t.id === selected)!
  const entry = tab.entries[tab.cursor]
  const checkpoint = async () => {
    // Only ready Seed content can report a native reader offset. Preserve richer position fields if present.
    if (y < 0 || !intent || r.phase !== 'ready' || entry?.committed?.kind !== 'seed' || entry.position?.y === y) return r
    return session.dispatch({type: 'position', intent, position: {...(entry.position ?? {x: 0, anchor: '', focus: ''}), y}})
  }
  let command: TrailCommand
  switch (op) {
    case 'position':
      if (!intent || r.phase !== 'ready' || entry?.committed?.kind !== 'seed') return project(r, 'No ready reader position.')
      // An explicit checkpoint (e.g. background), not a per-frame scroll observer.
      return project(await checkpoint())
    case 'navigate':
    case 'commit':
    case 'web-link': {
      if (kind !== 'seed' && kind !== 'web') return project(r, 'Unknown trail renderer.')
      const target = {kind, url, server} as const
      if (op === 'navigate') {
        if (tabId > 0 && tabId !== selected) return project(r, 'The originating tab is no longer selected.')
        command = {type: 'navigate', tabId: selected, target}
        break
      }
      if (!intent) return project(r, 'Missing trail intent.')
      return project(await session.dispatch({type: op, intent, target, title}))
    }
    case 'new-tab': case 'undo-close': command = {type: op}; break
    case 'select': case 'close': command = {type: op, tabId}; break
    case 'reload': command = {type: 'reload', tabId: selected}; break
    case 'back': case 'forward': command = {type: 'traverse', tabId: selected, delta: op === 'back' ? -1 : 1}; break
    default: return project(r, 'Unknown trail command.')
  }
  // The source queue makes the token check, outgoing checkpoint and transition indivisible to other calls.
  const outgoing = await checkpoint()
  if (!outgoing.accepted) return project(outgoing)
  return project(await session.dispatch(command))
}

/** One per app data module/file, not per (possibly fresh) Exact storage wrapper or signer. */
export function createTrailSource() {
  let session: TrailSession | undefined
  let tail: Promise<void> = Promise.resolve()
  let active: TrailFiles
  const files: TrailFiles = {
    readFile: path => active.readFile(path),
    atomicWriteFile: (path, bytes) => active.atomicWriteFile(path, bytes),
  }
  return (args: TrailArgs, _store: unknown, storage: {fs: TrailFiles}) => {
    const captured: TrailArgs = [...args]
    const run = tail.then(async () => {
      active = storage.fs // use this invocation's wrapper; never reopen the session based on object identity
      if (!session) {
        session = await TrailSession.open(files)
        // Even if a mutation races the root's initial resume, a saved current entry is not an empty tab.
        if (captured[0] !== 'resume') await session.dispatch({type: 'resume'})
      }
      return apply(session, captured)
    })
    tail = run.then(() => {}, () => {})
    return run
  }
}

export const readTrailCommand = createTrailSource()
