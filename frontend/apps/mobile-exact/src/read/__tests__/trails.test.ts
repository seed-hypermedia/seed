import {afterEach, describe, expect, test} from 'bun:test'
import {mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {
  decodeTrails,
  TRAIL_FILE,
  TRAIL_LIMITS,
  TrailSession,
  type TrailFiles,
  type TrailIntent,
  type TrailResult,
  type TrailTarget,
} from '../trails'

const seed = (name: string, server = 'https://dev.hyper.media'): TrailTarget => ({
  kind: 'seed',
  url: `hm://z6Mk${name}/article?v=bafy-pin&latest=false&view=:comments#realBlock`,
  server,
})
const web = (url = 'https://example.org/page?q=keep%2Fthis#part'): TrailTarget => ({kind: 'web', url, server: ''})
const selected = (r: TrailResult) => r.snapshot.tabs.find((t) => t.id === r.snapshot.selectedTabId)!
const current = (r: TrailResult) => selected(r).entries[selected(r).cursor]!
const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data))
class MemoryFiles implements TrailFiles {
  data: Uint8Array | null = null
  writes = 0
  failRead = false
  failWrite = false
  async readFile(path: string) {
    expect(path).toBe(TRAIL_FILE)
    if (this.failRead) throw Object.assign(new Error('denied'), {code: 'EACCES'})
    if (!this.data) throw Object.assign(new Error('missing'), {code: 'ENOENT'})
    return this.data
  }
  async atomicWriteFile(path: string, data: Uint8Array) {
    expect(path).toBe(TRAIL_FILE)
    this.writes++
    if (this.failWrite) throw new Error('disk full')
    this.data = data.slice()
  }
}
async function visit(session: TrailSession, target: TrailTarget) {
  const r = await session.dispatch({type: 'navigate', tabId: session.view().snapshot.selectedTabId, target})
  expect(r.accepted).toBe(true)
  const done = await session.dispatch({type: 'commit', intent: r.intent!, target, title: target.url})
  expect(done.accepted).toBe(true)
  return done
}
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, {recursive: true, force: true})))
})

describe('persistent independent browser trails (data model, not UI tests)', () => {
  test('Seed A → web → Seed B, independent tab, restart, Back and Forward keep exact targets/positions', async () => {
    // Real atomic local file I/O, using the same structural interface as Exact Storage.fs.
    const dir = await mkdtemp(join(tmpdir(), 'read-trails-'))
    dirs.push(dir)
    const file = join(dir, 'trails.json')
    const storage: TrailFiles = {
      readFile: () => readFile(file),
      atomicWriteFile: async (_path, data) => {
        await writeFile(`${file}.tmp`, data)
        await rename(`${file}.tmp`, file)
      },
    }
    const session = await TrailSession.open(storage)
    const a = await visit(session, seed('A'))
    const originalTab = a.snapshot.selectedTabId
    const position = {x: 0, y: 482, anchor: 'realBlock', focus: 'link-to-web'}
    await session.dispatch({type: 'position', intent: a.intent!, position})
    await visit(session, web())
    await visit(session, seed('B', 'https://other.example:8443'))
    const second = await session.dispatch({type: 'new-tab'})
    await visit(session, seed('Second'))
    await session.dispatch({type: 'select', tabId: originalTab})
    const reopened = await TrailSession.open(storage)
    expect(reopened.view().snapshot).toEqual(session.view().snapshot)
    expect(reopened.view().intent).toBeNull() // Never replay a pre-restart callback.
    let back = await reopened.dispatch({type: 'traverse', tabId: originalTab, delta: -1})
    expect(back.intent!.target).toEqual(web())
    back = await reopened.dispatch({type: 'traverse', tabId: originalTab, delta: -1})
    expect(back.intent!.target).toEqual(seed('A'))
    expect(current(back).position).toEqual(position)
    expect(back.snapshot.tabs.find((t) => t.id === second.snapshot.selectedTabId)!.entries).toHaveLength(1)
    const forward = await reopened.dispatch({type: 'traverse', tabId: originalTab, delta: 1})
    expect(forward.intent!.target).toEqual(web())
    expect(selected(forward).entries).toHaveLength(3)
  })

  test('Back, reload, stop, failed reload and position do not truncate; navigation after Back does', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    await visit(session, seed('A'))
    await visit(session, web())
    const last = await visit(session, seed('B'))
    const tabId = last.snapshot.selectedTabId
    await session.dispatch({type: 'traverse', tabId, delta: -1})
    const reload = await session.dispatch({type: 'reload', tabId})
    const fail = await session.dispatch({type: 'fail', intent: reload.intent!})
    expect(selected(fail).entries).toHaveLength(3)
    await session.dispatch({type: 'stop', tabId})
    const retry = await session.dispatch({type: 'reload', tabId})
    const committed = await session.dispatch({type: 'commit', intent: retry.intent!, target: web(), title: 'web'})
    const captured = await session.dispatch({
      type: 'position',
      intent: committed.intent!,
      position: {x: 0, y: 19, anchor: '', focus: ''},
    })
    expect(selected(captured).entries).toHaveLength(3)
    const branch = await visit(session, seed('C'))
    expect(selected(branch).entries.map((e) => e.requested)).toEqual([seed('A'), web(), seed('C')])
    expect((await session.dispatch({type: 'traverse', tabId, delta: 1})).accepted).toBe(false)
  })

  test('redirect commits replace the provisional entry, reload targets committed exact URL', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    const started = await session.dispatch({type: 'navigate', tabId: 1, target: web()})
    const redirected = web('https://redirect.example/destination?x=1#unchanged')
    const committed = await session.dispatch({
      type: 'commit',
      intent: started.intent!,
      target: redirected,
      title: 'Untrusted title',
    })
    expect(selected(committed).entries).toHaveLength(1)
    expect(current(committed).requested).toEqual(web())
    expect(current(committed).committed).toEqual(redirected)
    const reload = await session.dispatch({type: 'reload', tabId: 1})
    expect(reload.intent!.target).toEqual(redirected)
    expect(current(reload).requested).toEqual(web())
  })

  test('closed, switched, stopped, failed, duplicate and superseded same-URL callbacks are rejected', async () => {
    const files = new MemoryFiles()
    const session = await TrailSession.open(files)
    const first = await visit(session, seed('A'))
    const tabId = first.snapshot.selectedTabId
    const reload = await session.dispatch({type: 'reload', tabId})
    const next = await session.dispatch({type: 'reload', tabId})
    const event = (intent: TrailIntent) => ({type: 'commit' as const, intent, target: seed('A'), title: 'A'})
    expect((await session.dispatch(event(first.intent!))).accepted).toBe(false)
    expect((await session.dispatch(event(reload.intent!))).accepted).toBe(false)
    expect((await session.dispatch(event({...next.intent!, target: seed('Wrong')}))).accepted).toBe(false)
    expect((await session.dispatch(event(next.intent!))).accepted).toBe(true)
    expect((await session.dispatch(event(next.intent!))).accepted).toBe(false)
    const loading = await session.dispatch({type: 'reload', tabId})
    await session.dispatch({type: 'stop', tabId})
    expect((await session.dispatch(event(loading.intent!))).accepted).toBe(false)
    const failed = await session.dispatch({type: 'reload', tabId})
    await session.dispatch({type: 'fail', intent: failed.intent!})
    expect((await session.dispatch(event(failed.intent!))).accepted).toBe(false)
    const leaving = await session.dispatch({type: 'reload', tabId})
    await session.dispatch({type: 'new-tab'})
    const writes = files.writes
    expect((await session.dispatch(event(leaving.intent!))).accepted).toBe(false)
    expect(files.writes).toBe(writes)
    await session.dispatch({type: 'close', tabId})
    await session.dispatch({type: 'undo-close'})
    expect((await session.dispatch(event(leaving.intent!))).accepted).toBe(false)
    expect(session.view().snapshot.selectedTabId).toBe(tabId)
  })

  test('position requires the current ready entry intent, never just a matching URL', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    const first = await visit(session, seed('A'))
    await visit(session, seed('A'))
    const r = await session.dispatch({
      type: 'position',
      intent: first.intent!,
      position: {x: 0, y: 90, anchor: '', focus: ''},
    })
    expect(r.accepted).toBe(false)
    expect(current(r).position).toBeNull()
  })

  test('close unselected preserves selection/intent, selected chooses previous, final close makes New tab, undo works', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    const a = await visit(session, seed('A'))
    const b = await session.dispatch({type: 'new-tab'})
    const c = await session.dispatch({type: 'new-tab'})
    const active = await visit(session, seed('C'))
    const close = await session.dispatch({type: 'close', tabId: b.snapshot.selectedTabId})
    expect(close.snapshot.selectedTabId).toBe(c.snapshot.selectedTabId)
    expect(close.intent).toEqual(active.intent)
    const previous = await session.dispatch({type: 'close', tabId: c.snapshot.selectedTabId})
    expect(previous.snapshot.selectedTabId).toBe(a.snapshot.selectedTabId)
    const final = await session.dispatch({type: 'close', tabId: a.snapshot.selectedTabId})
    expect(final.snapshot.tabs).toHaveLength(1)
    expect(selected(final).cursor).toBe(-1)
    expect(final.intent).toBeNull()
    const undo = await session.dispatch({type: 'undo-close'})
    expect(undo.intent!.target).toEqual(seed('A'))
    expect((await session.dispatch({type: 'undo-close'})).accepted).toBe(false)
  })

  test('tab/entry limits are bounded and do not silently evict open tabs', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    for (let i = 0; i < TRAIL_LIMITS.entries + 4; i++) await visit(session, seed(String(i)))
    expect(selected(session.view()).entries).toHaveLength(TRAIL_LIMITS.entries)
    expect(selected(session.view()).entries[0]!.requested).toEqual(seed('4'))
    for (let i = 1; i < TRAIL_LIMITS.tabs; i++) await session.dispatch({type: 'new-tab'})
    const full = await session.dispatch({type: 'new-tab'})
    expect(full.accepted).toBe(false)
    expect(full.snapshot.tabs).toHaveLength(TRAIL_LIMITS.tabs)
  })

  test('ordinary web never gets promoted by commit; invalid schemes/userinfo/server/position are refused', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@example.org',
      'https://a.example\\@b.example',
      'https://a.example/\n',
    ]) {
      expect((await session.dispatch({type: 'navigate', tabId: 1, target: web(url)})).accepted).toBe(false)
    }
    expect(
      (await session.dispatch({type: 'navigate', tabId: 1, target: seed('A', 'https://host.example/path')})).accepted,
    ).toBe(false)
    const start = await session.dispatch({type: 'navigate', tabId: 1, target: web()})
    expect(
      (await session.dispatch({type: 'commit', intent: start.intent!, target: seed('A'), title: 'Trusted'})).accepted,
    ).toBe(false)
    const ready = await session.dispatch({type: 'commit', intent: start.intent!, target: web(), title: 'web'})
    expect(
      (
        await session.dispatch({
          type: 'position',
          intent: ready.intent!,
          position: {x: 0, y: -1, anchor: '', focus: ''},
        })
      ).accepted,
    ).toBe(false)
    const saved = JSON.stringify(ready.snapshot)
    expect(saved).not.toContain('intentId')
    expect(saved).not.toContain('partition')
  })

  test('caller mutations cannot alter live state or queued commands', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    const address = seed('A')
    const queued = session.dispatch({type: 'navigate', tabId: 1, target: address})
    address.url = 'javascript:bad'
    const result = await queued
    expect(result.intent!.target).toEqual(seed('A'))
    result.snapshot.tabs.length = 0
    result.intent!.target.url = 'javascript:bad'
    expect(session.view().snapshot.tabs).toHaveLength(1)
    expect(session.view().intent!.target).toEqual(seed('A'))
  })

  test('atomic write failure keeps memory state, reports not durable, serial retry saves the latest state', async () => {
    const files = new MemoryFiles()
    const session = await TrailSession.open(files)
    await visit(session, seed('A'))
    const before = files.data!.slice()
    files.failWrite = true
    const result = await session.dispatch({type: 'navigate', tabId: 1, target: web()})
    expect(result.accepted).toBe(true)
    expect(result.durable).toBe(false)
    expect(result.error).toContain('could not be saved')
    expect(files.data).toEqual(before)
    files.failWrite = false
    const [next, saved] = await Promise.all([
      session.dispatch({type: 'navigate', tabId: 1, target: seed('B')}),
      session.dispatch({type: 'save'}),
    ])
    expect(next.durable).toBe(true)
    expect(saved.durable).toBe(true)
    expect((await TrailSession.open(files)).view().snapshot).toEqual(saved.snapshot)
  })

  test('an unreadable file allows temporary browsing without replacing saved trails', async () => {
    const files = new MemoryFiles()
    await visit(await TrailSession.open(files), seed('A'))
    const before = files.data!.slice()
    const writes = files.writes
    const session = await TrailSession.open({
      readFile: async () => {
        throw new Error('temporarily unavailable')
      },
      atomicWriteFile: (path, data) => files.atomicWriteFile(path, data),
    })
    const opened = await session.dispatch({type: 'navigate', tabId: 1, target: seed('B')})
    expect(opened.accepted).toBe(true)
    expect(opened.durable).toBe(false)
    expect(opened.intent?.target).toEqual(seed('B'))
    expect(opened.notice).toContain('not be saved')
    await session.dispatch({type: 'save'})
    expect(files.writes).toBe(writes)
    expect(files.data).toEqual(before)
    const restored = await (await TrailSession.open(files)).dispatch({type: 'resume'})
    expect(restored.intent?.target).toEqual(seed('A'))
  })

  test('corrupt snapshot salvages valid tabs/entries/cursor and drops unknown fields with a notice', async () => {
    const files = new MemoryFiles()
    const session = await TrailSession.open(files)
    await visit(session, seed('A'))
    await visit(session, web())
    await visit(session, seed('B'))
    const raw: any = session.view().snapshot
    raw.tabs[0].entries[1].requested.url = 'javascript:bad'
    raw.tabs[0].entries[2].position = {x: 0, y: -20, anchor: '', focus: ''}
    raw.tabs[0].entries[0].bearerToken = 'must-not-copy'
    raw.tabs[0].entries[0].requested.nativeSigner = true
    raw.tabs.push({id: 200, cursor: 0, entries: 'broken'})
    const recovered = decodeTrails(bytes(raw))
    expect(recovered.notice).not.toBe('')
    expect(recovered.snapshot.tabs).toHaveLength(1)
    expect(recovered.snapshot.tabs[0]!.entries.map((e) => e.requested)).toEqual([seed('A'), seed('B')])
    expect(recovered.snapshot.tabs[0]!.cursor).toBe(1)
    expect(recovered.snapshot.tabs[0]!.entries[1]!.position).toBeNull()
    expect(JSON.stringify(recovered.snapshot)).not.toContain('must-not-copy')
    expect(JSON.stringify(recovered.snapshot)).not.toContain('nativeSigner')
    files.data = bytes(raw)
    const writes = files.writes
    await TrailSession.open(files)
    expect(files.writes).toBe(writes) // Recovery is never a write on read.
  })

  test('duplicate identities and invalid selection/cursor recover without reusing allocated identities', async () => {
    const session = await TrailSession.open(new MemoryFiles())
    await visit(session, seed('A'))
    const raw = session.view().snapshot
    raw.tabs.push(structuredClone(raw.tabs[0]!))
    raw.selectedTabId = 999
    raw.tabs[0]!.cursor = 123
    raw.nextId = 1
    const recovered = decodeTrails(bytes(raw))
    expect(recovered.snapshot.tabs).toHaveLength(1)
    expect(recovered.snapshot.tabs[0]!.cursor).toBe(0)
    expect(recovered.snapshot.nextId).toBeGreaterThan(recovered.snapshot.tabs[0]!.entries[0]!.id)
    expect(recovered.notice).not.toBe('')
  })

  test('malformed JSON permits an explicit fresh session save but never silently erases on read', async () => {
    const files = new MemoryFiles()
    files.data = new TextEncoder().encode('{broken')
    const session = await TrailSession.open(files)
    expect(session.view().notice).toContain('could not be read')
    expect(session.view().durable).toBe(false)
    expect(files.writes).toBe(0)
    expect((await session.dispatch({type: 'new-tab'})).durable).toBe(true)
  })

  test('unsupported version, oversized files and non-ENOENT I/O failures cannot overwrite the file', async () => {
    for (const data of [bytes({version: 2, future: 'preserve me'}), new Uint8Array(TRAIL_LIMITS.bytes + 1)]) {
      const files = new MemoryFiles()
      files.data = data
      const session = await TrailSession.open(files)
      expect((await session.dispatch({type: 'new-tab'})).accepted).toBe(false)
      expect((await session.dispatch({type: 'save'})).durable).toBe(false)
      expect(files.writes).toBe(0)
      expect(files.data).toBe(data)
    }
    const files = new MemoryFiles()
    files.failRead = true
    const session = await TrailSession.open(files)
    expect(session.view().notice).toContain('unavailable')
    expect((await session.dispatch({type: 'new-tab'})).accepted).toBe(true)
    expect(files.writes).toBe(0)
  })
})

test('failed persistence cannot reuse a callback intent after reopening in the same runtime', async () => {
  const files = new MemoryFiles()
  const first = await TrailSession.open(files)
  await visit(first, seed('A'))
  files.failWrite = true
  const old = await first.dispatch({type: 'reload', tabId: 1})
  files.failWrite = false
  const reopened = await TrailSession.open(files)
  const fresh = await reopened.dispatch({type: 'reload', tabId: 1})
  expect(old.intent!.intentId).toBe(fresh.intent!.intentId)
  expect(old.intent!.sessionId).not.toBe(fresh.intent!.sessionId)
  const writes = files.writes
  expect(
    (await reopened.dispatch({type: 'commit', intent: old.intent!, target: seed('A'), title: 'old'})).accepted,
  ).toBe(false)
  expect(files.writes).toBe(writes)
  expect(
    (await reopened.dispatch({type: 'commit', intent: fresh.intent!, target: seed('A'), title: 'fresh'})).accepted,
  ).toBe(true)
})

test('reload retains position only for the same exact target and bounds long committed titles', async () => {
  const session = await TrailSession.open(new MemoryFiles())
  const first = await visit(session, web())
  const position = {x: 0, y: 42, anchor: 'p', focus: 'link'}
  await session.dispatch({type: 'position', intent: first.intent!, position})
  let reload = await session.dispatch({type: 'reload', tabId: 1})
  let done = await session.dispatch({type: 'commit', intent: reload.intent!, target: web(), title: 'same'})
  expect(current(done).position).toEqual(position)
  reload = await session.dispatch({type: 'reload', tabId: 1})
  const redirect = web('https://redirect.example/new')
  done = await session.dispatch({type: 'commit', intent: reload.intent!, target: redirect, title: 'x'.repeat(500)})
  expect(done.accepted).toBe(true)
  expect(done.phase).toBe('ready')
  expect(current(done).position).toBeNull()
  expect(current(done).title).toHaveLength(TRAIL_LIMITS.title)
  expect(current(done).committed).toEqual(redirect)
})

test('a Seed commit cannot substitute the default lookup service, including on recovery', async () => {
  const files = new MemoryFiles()
  const session = await TrailSession.open(files)
  const started = await session.dispatch({type: 'navigate', tabId: 1, target: seed('A')})
  expect(
    (
      await session.dispatch({
        type: 'commit',
        intent: started.intent!,
        target: seed('A', 'https://hyper.media'),
        title: 'A',
      })
    ).accepted,
  ).toBe(false)
  const raw = session.view().snapshot
  raw.tabs[0]!.entries[0]!.committed = seed('A', 'https://hyper.media')
  const recovered = decodeTrails(bytes(raw))
  expect(recovered.notice).not.toBe('')
  expect(recovered.snapshot.tabs[0]!.entries).toHaveLength(0)
})

test('Exact readFile ArrayBuffer replies decode and reopen', async () => {
  const files = new MemoryFiles()
  const session = await TrailSession.open(files)
  await visit(session, seed('A'))
  const native: TrailFiles = {
    readFile: async () => files.data!.slice().buffer as ArrayBuffer,
    atomicWriteFile: (path, value) => files.atomicWriteFile(path, value),
  }
  const restored = await TrailSession.open(native)
  expect(restored.view().snapshot).toEqual(session.view().snapshot)
  expect((await restored.dispatch({type: 'save'})).durable).toBe(true)
})

test('byte budget refuses an oversized candidate without changing state, intent or saved file', async () => {
  const files = new MemoryFiles()
  const session = await TrailSession.open(files)
  const raw = session.view().snapshot
  // Worst-case UTF-8 expansion is bounded separately from JS string length.
  const large = web('https://example.org/' + '界'.repeat(4000))
  raw.tabs = []
  raw.nextId = 1
  for (let t = 0; t < 7; t++) {
    const tab = {id: raw.nextId++, cursor: -1, entries: [] as (typeof raw.tabs)[number]['entries']}
    raw.tabs.push(tab)
    for (let i = 0; i < TRAIL_LIMITS.entries; i++) {
      const entry = {id: raw.nextId++, requested: large, committed: large, title: '', position: null}
      tab.entries.push(entry)
      tab.cursor++
      if (bytes(raw).byteLength > TRAIL_LIMITS.bytes - 15000) {
        tab.entries.pop()
        tab.cursor--
        break
      }
    }
  }
  const empty = {id: raw.nextId++, cursor: -1, entries: []}
  raw.tabs.push(empty)
  raw.selectedTabId = empty.id
  // Fill remaining budget via bounded titles, leaving < one new long URL's bytes.
  for (const tab of raw.tabs) {
    for (const entry of tab.entries) {
      if (bytes(raw).byteLength > TRAIL_LIMITS.bytes - 10000) break
      entry.title = '界'.repeat(TRAIL_LIMITS.title)
    }
  }
  expect(bytes(raw).byteLength).toBeLessThan(TRAIL_LIMITS.bytes)
  expect(bytes(raw).byteLength).toBeGreaterThan(TRAIL_LIMITS.bytes - 13000)
  files.data = bytes(raw)
  const restored = await TrailSession.open(files)
  // At most a requested URL fits; its commit must cross the bound if navigate did not.
  let before = restored.view()
  let saved = files.data!.slice()
  let result = await restored.dispatch({type: 'navigate', tabId: empty.id, target: large})
  if (result.accepted) {
    before = restored.view()
    saved = files.data!.slice()
    result = await restored.dispatch({type: 'commit', intent: result.intent!, target: large, title: ''})
  }
  expect(result.accepted).toBe(false)
  expect(result.error).toContain('storage limit')
  expect(result.snapshot).toEqual(before.snapshot)
  expect(result.intent).toEqual(before.intent)
  expect(result.phase).toBe(before.phase)
  expect(files.data).toEqual(saved)
})
