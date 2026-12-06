// Device-local browsing state, not the Exact route stack or WebKit's back/forward list.
// No renderer, network request, credential or guest bridge is owned by this module.

/** Hard bounds apply both to new commands and untrusted snapshots. */
export const TRAIL_LIMITS = {tabs: 8, entries: 32, url: 4096, title: 256, position: 256, bytes: 4 * 1024 * 1024}
/** Atomic file used by the eventual root consumer; never synced to an account. */
export const TRAIL_FILE = 'app:/data/read-trails.json'

/** Exact spelling is retained. A Seed lookup service is independent of the default service. */
export type TrailTarget = {kind: 'seed' | 'web'; url: string; server: string; lookup?: 'bookmark' | 'scoped' | 'site'}
/** Null position means unknown, not the top of the page. No form contents belong here. */
export type TrailPosition = {x: number; y: number; anchor: string; focus: string}
/** A redirect commits on the requested entry rather than creating a phantom entry. */
export type TrailEntry = {
  id: number
  requested: TrailTarget
  committed: TrailTarget | null
  title: string
  position: TrailPosition | null
}
/** Empty New tab has cursor -1. Each nonempty tab owns its cursor and entries. */
export type TrailTab = {id: number; cursor: number; entries: TrailEntry[]}
/** Only this bounded, versioned payload is persisted; in-flight callbacks are not. */
export type TrailSnapshot = {
  version: 1
  nextId: number
  selectedTabId: number
  tabs: TrailTab[]
  closedTab: TrailTab | null
}
/** Captured by native/root work at dispatch, never supplied by web page messages. */
export type TrailIntent = {sessionId: number; tabId: number; entryId: number; intentId: number; target: TrailTarget}
/** Commands are native/root intents. Web commits may not promote themselves to Seed. */
export type TrailCommand =
  | {type: 'resume' | 'new-tab'}
  | {type: 'select' | 'close'; tabId: number}
  | {type: 'undo-close'}
  | {type: 'navigate'; tabId: number; target: TrailTarget}
  | {type: 'traverse'; tabId: number; delta: -1 | 1}
  | {type: 'reload' | 'stop'; tabId: number}
  | {type: 'web-traverse'; intent: TrailIntent; delta: -1 | 1; url: string}
  | {type: 'web-link'; intent: TrailIntent; target: TrailTarget; title: string}
  | {type: 'commit'; intent: TrailIntent; target: TrailTarget; title: string}
  | {type: 'fail'; intent: TrailIntent}
  | {type: 'position'; intent: TrailIntent; position: TrailPosition}
  | {type: 'save'}
/** Structural subset of Exact Storage.fs; no Node, browser storage or secrets dependency. */
export type TrailFiles = {
  readFile(path: string): Promise<ArrayBuffer | Uint8Array>
  atomicWriteFile(path: string, bytes: Uint8Array): Promise<unknown>
}
/** Durable means atomic-write success, not power-loss safety. Accepted may still be memory-only. */
export type TrailResult = {
  accepted: boolean
  durable: boolean
  error: string
  notice: string
  snapshot: TrailSnapshot
  intent: TrailIntent | null
  phase: 'idle' | 'loading' | 'ready' | 'failed' | 'stopped'
}
// Distinguishes reopened sessions in this runtime, even after a failed durable write.
// Intents are never persisted or accepted across a process restart.
let nextSessionId = 1
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is number =>
  Number.isSafeInteger(v) && (v as number) > 0 && (v as number) < Number.MAX_SAFE_INTEGER - 1024
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
function webURL(value: string): boolean {
  try {
    const u = new URL(value)
    return (
      /^https?:\/\//.test(value) &&
      !!u.hostname &&
      !u.username &&
      !u.password &&
      !/[\s\\\u0000-\u001f\u007f]/.test(value)
    )
  } catch {
    return false
  }
}
function target(value: unknown): TrailTarget | null {
  if (!record(value) || !text(value.url, TRAIL_LIMITS.url) || !text(value.server, TRAIL_LIMITS.url)) return null
  const {kind, url, server, lookup} = value
  if (kind === 'web') return lookup === undefined && webURL(url) && server === '' ? {kind, url, server} : null
  if (kind !== 'seed' || !webURL(server)) return null
  const service = new URL(server)
  if (service.origin !== server) return null // Explicit origin, not a path or credential container.
  // Address resolution/read coverage belongs to READ-14. Never reinterpret an unknown view here.
  if (!webURL(url) && !/^hm:\/\/[^/?#\s\\@]+(?:[/?#][^\s\\\u0000-\u001f\u007f]*)?$/.test(url)) return null
  if (lookup !== undefined && lookup !== 'bookmark' && lookup !== 'scoped' && lookup !== 'site') return null
  return lookup ? {kind, url, server, lookup} : {kind, url, server}
}
function position(value: unknown): TrailPosition | null {
  if (!record(value) || !text(value.anchor, TRAIL_LIMITS.position) || !text(value.focus, TRAIL_LIMITS.position))
    return null
  if (![value.x, value.y].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e9)) return null
  return {x: value.x, y: value.y, anchor: value.anchor, focus: value.focus}
}
const sameTarget = (a: TrailTarget, b: TrailTarget) => a.kind === b.kind && a.url === b.url && a.server === b.server && a.lookup === b.lookup
function empty(): TrailSnapshot {
  return {version: 1, nextId: 2, selectedTabId: 1, tabs: [{id: 1, cursor: -1, entries: []}], closedTab: null}
}

/** Recover valid tabs/entries; never write during a read or downgrade an unknown version. */
export function decodeTrails(bytes: ArrayBuffer | Uint8Array): {
  snapshot: TrailSnapshot
  notice: string
  blocked: boolean
} {
  const bad = (notice: string, blocked = false) => ({snapshot: empty(), notice, blocked})
  if (bytes.byteLength > TRAIL_LIMITS.bytes) return bad('Saved trails exceed the size limit.', true)
  let raw: any
  try {
    raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes))
  } catch {
    return bad('Saved trails could not be read. A new tab is available; the file has not been changed.')
  }
  if (!record(raw) || !Number.isInteger(raw.version))
    return bad('Saved trails are damaged. The file has not been changed.')
  if (raw.version !== 1) return bad('This trails version is unsupported. Saving is disabled to preserve it.', true)
  const used = new Set<number>()
  let recovered = false
  const tab = (value: unknown): TrailTab | null => {
    if (!record(value) || !id(value.id) || used.has(value.id) || !Array.isArray(value.entries)) return null
    used.add(value.id)
    const entries: TrailEntry[] = []
    let cursor = -1
    // Scan a bounded prefix only; oversized input is never allowed to grow the model.
    for (const [i, item] of value.entries.slice(0, TRAIL_LIMITS.entries).entries()) {
      if (!record(item) || !id(item.id) || used.has(item.id)) {
        recovered = true
        continue
      }
      const requested = target(item.requested)
      const committed = item.committed === null ? null : target(item.committed)
      if (
        !requested ||
        (item.committed !== null && !committed) ||
        (committed && (committed.kind !== requested.kind || committed.server !== requested.server))
      ) {
        recovered = true
        continue
      }
      used.add(item.id)
      const pos = item.position === null ? null : position(item.position)
      if (item.position !== null && !pos) recovered = true
      const title = text(item.title, TRAIL_LIMITS.title) ? item.title : ''
      if (title !== item.title) recovered = true
      entries.push({id: item.id, requested, committed, title, position: pos})
      if (i <= value.cursor) cursor = entries.length - 1
    }
    if (
      value.entries.length > TRAIL_LIMITS.entries ||
      !Number.isInteger(value.cursor) ||
      value.cursor < -1 ||
      value.cursor >= value.entries.length
    )
      recovered = true
    if (entries.length && cursor < 0 && value.cursor !== -1) {
      cursor = 0
      recovered = true
    }
    return {id: value.id, entries, cursor}
  }
  const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : []
  const candidates = rawTabs.slice(0, TRAIL_LIMITS.tabs)
  // Preserve the selected tab even when recovering an oversized snapshot.
  const selected = rawTabs.find((t: any) => record(t) && t.id === raw.selectedTabId)
  if (selected && !candidates.includes(selected)) candidates[candidates.length - 1] = selected
  const tabs = candidates.map(tab).filter((t): t is TrailTab => t !== null)
  if (tabs.length !== rawTabs.length) recovered = true
  const closedTab = raw.closedTab === null ? null : tab(raw.closedTab)
  if (raw.closedTab !== null && !closedTab) recovered = true
  const maximumId = Math.max(0, ...used)
  let nextId = id(raw.nextId) && raw.nextId > maximumId ? raw.nextId : maximumId + 1
  if (nextId !== raw.nextId) recovered = true
  if (!id(nextId)) return bad('Saved trails have exhausted their identity range.', true)
  if (!tabs.length) {
    tabs.push({id: nextId++, cursor: -1, entries: []})
    recovered = true
  }
  const selectedTabId = tabs.some((t) => t.id === raw.selectedTabId) ? raw.selectedTabId : tabs[0]!.id
  if (selectedTabId !== raw.selectedTabId) recovered = true
  return {
    snapshot: {version: 1, nextId, selectedTabId, tabs, closedTab},
    notice: recovered ? 'Some saved trails were damaged or exceeded limits. Valid entries were recovered.' : '',
    blocked: false,
  }
}

/** One owner per file/root. Serializes commands and atomic writes, including failure/retry. */
export class TrailSession {
  private readonly sessionId = nextSessionId++
  private snapshot: TrailSnapshot
  private intent: TrailIntent | null = null
  private phase: TrailResult['phase'] = 'idle'
  private durable = true
  private tail: Promise<unknown> = Promise.resolve()
  private constructor(
    private files: TrailFiles,
    snapshot: TrailSnapshot,
    private notice: string,
    private blocked: boolean,
    private temporary = false,
  ) {
    this.snapshot = snapshot
  }
  /** Missing file is first launch. Other I/O failures disable saving rather than erase history. */
  static async open(files: TrailFiles): Promise<TrailSession> {
    try {
      const decoded = decodeTrails(await files.readFile(TRAIL_FILE))
      const session = new TrailSession(files, decoded.snapshot, decoded.notice, decoded.blocked)
      session.durable = !decoded.notice
      return session
    } catch (error) {
      const missing = record(error) && error.code === 'ENOENT'
      return new TrailSession(
        files,
        empty(),
        missing ? '' : 'Saved trails are unavailable. New visits will not be saved; reopen the app to retry.',
        false,
        !missing,
      )
    }
  }
  /** Detached read prevents callers from mutating live state or forging a different pending target. */
  view(): TrailResult {
    return this.result(true, '')
  }
  private result(accepted: boolean, error: string): TrailResult {
    return copy({
      accepted,
      durable: this.durable && !this.blocked && !this.temporary,
      error,
      notice: this.notice,
      snapshot: this.snapshot,
      intent: this.intent,
      phase: this.phase,
    })
  }
  /** Queue through one session, not multiple independent read/modify/write sources. */
  dispatch(command: TrailCommand): Promise<TrailResult> {
    const captured = copy(command)
    const next = this.tail.then(() => this.apply(captured))
    this.tail = next.catch(() => undefined)
    return next
  }
  private current(): TrailTab {
    return this.snapshot.tabs.find((t) => t.id === this.snapshot.selectedTabId)!
  }
  private begin(tab: TrailTab): void {
    const entry = tab.entries[tab.cursor]
    this.intent = entry
      ? {
          sessionId: this.sessionId,
          tabId: tab.id,
          entryId: entry.id,
          intentId: this.snapshot.nextId++,
          target: copy(entry.committed ?? entry.requested),
        }
      : null
    this.phase = entry ? 'loading' : 'idle'
  }
  private matches(value: TrailIntent): boolean {
    const live = this.intent
    return (
      !!live &&
      !!value &&
      live.sessionId === value.sessionId &&
      live.tabId === this.snapshot.selectedTabId &&
      live.tabId === value.tabId &&
      live.entryId === value.entryId &&
      live.intentId === value.intentId &&
      !!value.target &&
      sameTarget(live.target, value.target)
    )
  }
  private async apply(command: TrailCommand): Promise<TrailResult> {
    if (this.blocked) return this.result(false, this.notice)
    if (!id(this.snapshot.nextId)) return this.result(false, 'Trail identity range exhausted.')
    const tab = this.current()
    if (command.type === 'resume') {
      // Reading at startup must not rewrite a recovered file or renew an in-flight intent.
      if (!this.intent && tab.cursor >= 0) this.begin(tab)
      return this.result(true, '')
    }
    const before = copy(this.snapshot)
    const priorIntent = this.intent
    const priorPhase = this.phase
    if ('tabId' in command && command.type !== 'close' && command.type !== 'select' && command.tabId !== tab.id)
      return this.result(false, 'The originating tab is no longer selected.')
    switch (command.type) {
      case 'new-tab': {
        if (this.snapshot.tabs.length >= TRAIL_LIMITS.tabs)
          return this.result(false, 'Close a tab before opening another.')
        const fresh = {id: this.snapshot.nextId++, cursor: -1, entries: []}
        this.snapshot.tabs.push(fresh)
        this.snapshot.selectedTabId = fresh.id
        this.begin(fresh)
        break
      }
      case 'select': {
        const selected = this.snapshot.tabs.find((t) => t.id === command.tabId)
        if (!selected) return this.result(false, 'This tab is closed.')
        this.snapshot.selectedTabId = selected.id
        this.begin(selected)
        break
      }
      case 'close': {
        const index = this.snapshot.tabs.findIndex((t) => t.id === command.tabId)
        if (index < 0) return this.result(false, 'This tab is closed.')
        this.snapshot.closedTab = this.snapshot.tabs.splice(index, 1)[0]!
        if (!this.snapshot.tabs.length) this.snapshot.tabs.push({id: this.snapshot.nextId++, cursor: -1, entries: []})
        if (command.tabId === tab.id) {
          this.snapshot.selectedTabId = this.snapshot.tabs[Math.max(0, index - 1)]!.id
          this.begin(this.current())
        }
        break
      }
      case 'undo-close': {
        if (!this.snapshot.closedTab) return this.result(false, 'No closed tab to restore.')
        if (this.snapshot.tabs.length >= TRAIL_LIMITS.tabs)
          return this.result(false, 'Close a tab before restoring another.')
        const restored = this.snapshot.closedTab
        this.snapshot.closedTab = null
        this.snapshot.tabs.push(restored)
        this.snapshot.selectedTabId = restored.id
        this.begin(restored)
        break
      }
      case 'navigate':
      case 'web-link': {
        const requested = target(command.target)
        if (!requested) return this.result(false, 'Unsupported or unsafe address.')
        const settled = command.type === 'web-link'
        if (settled) {
          const prior = tab.entries[tab.cursor]?.committed
          if (!this.matches(command.intent) || this.phase !== 'ready' || prior?.kind !== 'web')
            return this.result(false, 'Stale web navigation.')
          if (requested.kind !== 'web' || typeof command.title !== 'string')
            return this.result(false, 'Invalid web link.')
          if (prior.url === requested.url) return this.result(true, '') // repeated settled-frame notification
        }
        // Only explicit navigation truncates forward history. Failure/reload/traversal do not.
        const entry: TrailEntry = {
          id: this.snapshot.nextId++, requested,
          committed: settled ? copy(requested) : null,
          title: settled ? command.title.slice(0, TRAIL_LIMITS.title) : '', position: null,
        }
        tab.entries = [...tab.entries.slice(0, tab.cursor + 1), entry].slice(-TRAIL_LIMITS.entries)
        tab.cursor = tab.entries.length - 1
        this.begin(tab)
        if (settled) this.phase = 'ready' // push + commit in one bounded snapshot and atomic write
        break
      }
      case 'web-traverse':
      case 'traverse': {
        if (command.delta !== -1 && command.delta !== 1) return this.result(false, 'Invalid history direction.')
        const index = tab.cursor + command.delta
        if (index < -1 || index >= tab.entries.length) return this.result(false, 'No history in that direction.')
        if (command.type === 'web-traverse') {
          const neighbor = tab.entries[index]?.committed
          if (!this.matches(command.intent) || this.phase !== 'ready' || neighbor?.kind !== 'web' || neighbor.url !== command.url)
            return this.result(false, 'Unmatched web traversal.')
        }
        tab.cursor = index
        this.begin(tab)
        if (command.type === 'web-traverse') this.phase = 'ready'
        break
      }
      case 'reload':
        if (tab.cursor < 0) return this.result(false, 'New tab has no address to reload.')
        this.begin(tab)
        break
      case 'stop':
        this.intent = null
        this.phase = 'stopped'
        break
      case 'commit': {
        const committed = target(command.target)
        if (!this.matches(command.intent) || this.phase !== 'loading')
          return this.result(false, 'Stale navigation result.')
        if (
          !committed ||
          committed.kind !== this.intent!.target.kind ||
          committed.server !== this.intent!.target.server ||
          committed.lookup !== this.intent!.target.lookup ||
          typeof command.title !== 'string'
        )
          return this.result(false, 'Invalid commit or renderer change.')
        const entry = tab.entries[tab.cursor]!
        if (!sameTarget(entry.committed ?? entry.requested, committed)) entry.position = null
        entry.committed = committed
        entry.title = command.title.slice(0, TRAIL_LIMITS.title)
        this.phase = 'ready'
        break
      }
      case 'fail':
        if (!this.matches(command.intent) || this.phase !== 'loading')
          return this.result(false, 'Stale navigation result.')
        this.intent = null
        this.phase = 'failed'
        break
      case 'position': {
        const captured = position(command.position)
        if (!this.matches(command.intent) || this.phase !== 'ready') return this.result(false, 'Stale position event.')
        if (!captured) return this.result(false, 'Invalid position.')
        tab.entries[tab.cursor]!.position = captured
        break
      }
      case 'save':
        break // Explicit retry/background checkpoint; never creates another entry.
      default:
        return this.result(false, 'Unknown trail command.')
    }
    const bytes = new TextEncoder().encode(JSON.stringify(this.snapshot))
    if (bytes.byteLength > TRAIL_LIMITS.bytes) {
      this.snapshot = before
      this.intent = priorIntent
      this.phase = priorPhase
      return this.result(false, 'Trails reached the storage limit. Close a tab before adding more history.')
    }
    if (this.temporary) return this.result(true, '')
    this.durable = false
    try {
      await this.files.atomicWriteFile(TRAIL_FILE, bytes)
      this.durable = true
      return this.result(true, '')
    } catch {
      // Keep browsing in memory. A failed write must not report persisted success or roll back newer intent.
      return this.result(true, 'Trails changed on this device but could not be saved. Retry saving before closing.')
    }
  }
}
