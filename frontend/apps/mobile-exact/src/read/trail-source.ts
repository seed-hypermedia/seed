import {TRAIL_LIMITS, TrailSession, type TrailCommand, type TrailFiles, type TrailIntent, type TrailResult} from './trails'

// Source arguments are positional in Contract but arrive at the data module as a tuple.
export type TrailArgs = [op: string, token: string, kind: string, url: string, server: string, title: string, tabId: number, offsetOrFlight: number]
const tokenOf = (intent: TrailIntent | null) => intent ? `${intent.sessionId}:${intent.intentId}` : ''

function project(r: TrailResult) {
  const tab = r.snapshot.tabs.find(t => t.id === r.snapshot.selectedTabId)!
  const entry = tab.entries[tab.cursor]
  const target = entry?.committed ?? entry?.requested
  return {
    token: tokenOf(r.intent),
    kind: target?.kind ?? '', url: target?.url ?? '', server: target?.server ?? '', lookup: target?.lookup ?? '', title: entry?.title ?? '',
    y: entry?.position?.y ?? -1,
    tabs: r.snapshot.tabs.map(t => {
      const e = t.entries[t.cursor]
      return {id: t.id, label: e?.title || e?.committed?.url || e?.requested.url || 'New tab'}
    }),
    selected: tab.id, canBack: tab.cursor >= 0, canForward: tab.cursor + 1 < tab.entries.length,
    canUndo: !!r.snapshot.closedTab && r.snapshot.tabs.length < TRAIL_LIMITS.tabs,
    error: r.error || r.notice || (r.durable ? '' : 'Trails could not be saved on this device.'),
  }
}

const reject = (r: TrailResult, error: string): TrailResult => ({...r, accepted: false, error})

// A lease belongs to one physical frame. Entry IDs are evidence of visits *in this frame*,
// not restorable WebKit history IDs. Neither the lease nor its flight watermark is saved.
class LiveFrame {
  id = ''
  src = ''
  flight = 0
  entries = new Set<number>()

  mount(r: TrailResult) {
    this.id = r.intent?.target.kind === 'web' ? `frame:${tokenOf(r.intent)}` : ''
    this.src = this.id ? r.intent!.target.url : ''
    this.flight = 0
    this.entries.clear()
  }

  neighbor(r: TrailResult, delta: number) {
    const tab = r.snapshot.tabs.find(t => t.id === r.snapshot.selectedTabId)!
    const e = tab.entries[tab.cursor + delta]
    return e && this.entries.has(e.id) ? e.committed?.url ?? '' : ''
  }

  async settle(session: TrailSession, [op, owner, kind, url, , , tab, flight]: TrailArgs) {
    const r = session.view(), intent = r.intent
    if (!intent || kind !== 'web' || !this.id || owner !== this.id || tab !== intent.tabId ||
        !Number.isSafeInteger(flight) || flight <= this.flight) return reject(r, 'Stale frame event.')
    this.flight = flight
    let next: TrailResult
    if (op === 'frame-back' || op === 'frame-forward') {
      const delta = op === 'frame-back' ? -1 : 1
      if (!url || this.neighbor(r, delta) !== url) return reject(r, 'Unmatched live history entry.')
      next = await session.dispatch({type: 'web-traverse', intent, delta, url})
    } else if (op === 'frame-commit' || op === 'frame-link') {
      next = await session.dispatch({type: op === 'frame-commit' ? 'commit' : 'web-link', intent, target: {kind, url, server: ''}, title: ''})
    } else return reject(r, 'Unknown frame event.')
    if (next.accepted && next.intent) {
      const tab = next.snapshot.tabs.find(t => t.id === next.snapshot.selectedTabId)!
      this.entries.add(next.intent.entryId)
      this.entries = new Set(tab.entries.filter(e => this.entries.has(e.id)).map(e => e.id))
    }
    return next
  }
}

async function apply(session: TrailSession, [op, token, kind, url, server, title, tabId, y]: TrailArgs) {
  if (op === 'resume') return session.dispatch({type: 'resume'})
  const r = session.view()
  const selected = r.snapshot.selectedTabId
  const intent = r.intent
  // Never substitute the current intent for a callback from an older frame or reader.
  if (token !== tokenOf(intent)) return reject(r, 'Stale trail command.')
  if (!Number.isFinite(y) || (y !== -1 && (y < 0 || y > 1e9))) return reject(r, 'Invalid trail offset.')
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
      if (!intent || r.phase !== 'ready' || entry?.committed?.kind !== 'seed') return reject(r, 'No ready reader position.')
      // An explicit checkpoint (e.g. background), not a per-frame scroll observer.
      if (y >= 0 && entry.position?.y === y && !r.durable) return session.dispatch({type: 'save'})
      return checkpoint()
    case 'navigate-bookmark':
    case 'navigate-scoped':
    case 'navigate-site':
    case 'navigate':
    case 'commit':
    case 'web-link': {
      if (kind !== 'seed' && kind !== 'web') return reject(r, 'Unknown trail renderer.')
      const lookup = op === 'navigate-bookmark' ? 'bookmark' : op === 'navigate-scoped' ? 'scoped' :
        op === 'navigate-site' ? 'site' : op === 'commit' ? intent?.target.lookup : undefined
      const target = lookup ? {kind, url, server, lookup} as const : {kind, url, server} as const
      if (op !== 'commit' && op !== 'web-link') {
        if (tabId > 0 && tabId !== selected) return reject(r, 'The originating tab is no longer selected.')
        command = {type: 'navigate', tabId: selected, target}
        break
      }
      if (!intent) return reject(r, 'Missing trail intent.')
      return session.dispatch({type: op, intent, target, title})
    }
    case 'new-tab': case 'undo-close': command = {type: op}; break
    case 'select': case 'close': command = {type: op, tabId}; break
    case 'reload': command = {type: 'reload', tabId: selected}; break
    case 'back': case 'forward': command = {type: 'traverse', tabId: selected, delta: op === 'back' ? -1 : 1}; break
    default: return reject(r, 'Unknown trail command.')
  }
  // The source queue makes the token check, outgoing checkpoint and transition indivisible to other calls.
  const outgoing = await checkpoint()
  if (!outgoing.accepted) return outgoing
  return session.dispatch(command)
}

/** One per app data module/file, not per (possibly fresh) Exact storage wrapper or signer. */
export function createTrailSource() {
  const frame = new LiveFrame()
  let currentToken = ''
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
        if (captured[0] !== 'resume') {
          const restored = await session.dispatch({type: 'resume'})
          frame.mount(restored)
          currentToken = tokenOf(restored.intent)
        }
      }
      const event = captured[0].startsWith('frame-')
      const r = event ? await frame.settle(session, captured) : await apply(session, captured)
      // Only this frame's own accepted commits/links/traversals may carry a lease across intents.
      const token = tokenOf(r.intent)
      if (!event && currentToken !== token) frame.mount(r)
      currentToken = token
      return {...project(r), frameId: frame.id, frameSrc: frame.src,
        liveBack: frame.neighbor(r, -1), liveForward: frame.neighbor(r, 1)}
    })
    tail = run.then(() => {}, () => {})
    return run
  }
}

export const readTrailCommand = createTrailSource()
