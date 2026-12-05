import {expect, test} from 'bun:test'
import {createTrailSource} from '../trail-source'
import {TRAIL_FILE, type TrailFiles, type TrailSnapshot} from '../trails'

const seed = ['seed', 'hm://z6MkExample/path?v=abc&view=:comments#part', 'https://service.example:8443'] as const
const web = ['web', 'https://example.org/a%2Fb?x=1#top', ''] as const
const landed = 'https://example.net/redirect?keep=%2F#target'

// Every source invocation has distinct storage, fs and store objects, all for the same app file.
function fixture() {
  let source = createTrailSource()
  let bytes: Uint8Array | undefined
  const writes: TrailSnapshot[] = []
  let reads = 0
  let failWrites = false
  let callId = 0
  const cmd = (op: string, token = '', kind = '', url = '', server = '', title = '', tabId = 0, y = -1) => {
    const id = ++callId
    let active = true
    const fs: TrailFiles = {
      async readFile(path) {
        expect(active).toBe(true)
        expect(path).toBe(TRAIL_FILE)
        reads++
        if (!bytes) throw Object.assign(new Error('missing'), {code: 'ENOENT'})
        return bytes.slice().buffer
      },
      async atomicWriteFile(path, data) {
        expect(active).toBe(true)
        expect(path).toBe(TRAIL_FILE)
        await Promise.resolve()
        if (failWrites) throw new Error('disk full')
        bytes = data.slice()
        writes.push(JSON.parse(new TextDecoder().decode(bytes)))
      },
    }
    return source([op, token, kind, url, server, title, tabId, y], {id}, {fs}).finally(() => { active = false })
  }
  return {cmd, writes, reads: () => reads, reopen: () => {source = createTrailSource()}, fail: (value: boolean) => {failWrites = value}}
}

test('flat view restores exact committed context, independent cursors and outgoing Seed offset', async () => {
  const f = fixture()
  const first = await f.cmd('resume')
  expect(first).toEqual({frameId: '', frameSrc: '', liveBack: '', liveForward: '', token: '', kind: '', url: '', server: '', lookup: '', title: '', y: -1, tabs: [{id: 1, label: 'New tab'}], selected: 1,
    canBack: false, canForward: false, canUndo: false, error: ''})
  expect(f.writes).toHaveLength(0)
  const a = await f.cmd('navigate', '', ...seed)
  const seedCommit = `${seed[2]}/hm/${seed[1].slice(5)}`
  expect((await f.cmd('commit', a.token, 'seed', seedCommit, seed[2], 'Pinned')).error).toBe('')
  const b = await f.cmd('navigate', a.token, ...web, '', first.selected, 432)
  expect(b).toMatchObject({kind: 'web', url: web[1], server: '', canBack: true, y: -1, error: ''})
  const snapshot = f.writes.at(-1)!
  expect(snapshot.tabs[0].entries[0]).toMatchObject({requested: {kind: 'seed', url: seed[1], server: seed[2]}, committed: {kind: 'seed', url: seedCommit, server: seed[2]}, position: {y: 432}})
  const w = await f.cmd('commit', b.token, 'web', landed, '', 'Destination')
  expect(w.tabs).toEqual([{id: first.selected, label: 'Destination'}])
  const empty = await f.cmd('new-tab', w.token)
  const pick = await f.cmd('select', '', '', '', '', '', first.selected)
  const back = await f.cmd('back', pick.token)
  expect(back).toMatchObject({url: seedCommit, server: seed[2], title: 'Pinned', y: 432, canForward: true})
  await f.cmd('commit', back.token, 'seed', seedCommit, seed[2], 'Pinned')
  const closed = await f.cmd('close', back.token, '', '', '', '', first.selected, 0)
  expect(closed).toMatchObject({token: '', selected: empty.selected, canUndo: true})
  const undo = await f.cmd('undo-close')
  expect(undo).toMatchObject({url: seedCommit, selected: first.selected, y: 0, canUndo: false, canForward: true})
  f.reopen()
  const count = f.writes.length
  const resumed = await f.cmd('resume')
  expect(f.reads()).toBe(2)
  expect(resumed.token).not.toBe(undo.token)
  expect((await f.cmd('resume')).token).toBe(resumed.token)
  expect(f.writes.length).toBe(count)
  expect((await f.cmd('commit', undo.token, ...seed)).error).toContain('Stale')
  const forward = await f.cmd('forward', resumed.token)
  expect(forward).toMatchObject({url: landed, title: 'Destination', y: -1, canBack: true, canForward: false})
  const reload = await f.cmd('reload', forward.token)
  expect(reload.token).not.toBe(forward.token)
  expect(reload.url).toBe(landed)
})

test('queued web links push + commit once, never promote to Seed or accept a switched frame', async () => {
  const f = fixture()
  const [empty, a] = await Promise.all([f.cmd('resume'), f.cmd('navigate', '', ...web)])
  expect(empty.token).toBe('')
  expect(f.reads()).toBe(1)
  expect((await f.cmd('web-link', a.token, 'web', landed)).error).not.toBe('')
  await f.cmd('commit', a.token, ...web, 'First')
  const count = f.writes.length
  expect((await f.cmd('web-link', a.token, ...web)).token).toBe(a.token)
  expect((await f.cmd('web-link', a.token, ...seed)).error).not.toBe('')
  expect((await f.cmd('web-link', a.token, 'web', 'javascript:alert(1)')).error).not.toBe('')
  expect(f.writes.length).toBe(count)
  const [link, staleLink, staleNav] = await Promise.all([
    f.cmd('web-link', a.token, 'web', landed, '', 'Second'), f.cmd('web-link', a.token, ...web), f.cmd('navigate', a.token, ...seed),
  ])
  expect(link).toMatchObject({url: landed, kind: 'web', server: '', title: 'Second', canBack: true, error: ''})
  expect(link.token).not.toBe(a.token)
  expect(staleLink.error).toContain('Stale')
  expect(staleNav.error).toContain('Stale')
  expect(f.writes.length).toBe(count + 1)
  expect(f.writes.at(-1)!.tabs[0].entries[1]).toMatchObject({committed: {url: landed, kind: 'web', server: ''}})
  const [emptyTab, lateFrame] = await Promise.all([f.cmd('new-tab', link.token), f.cmd('web-link', link.token, ...web)])
  expect(lateFrame).toMatchObject({token: '', selected: emptyTab.selected, url: ''})
  expect(lateFrame.error).toContain('Stale')
  expect((await f.cmd('navigate', '', ...web, '', empty.selected)).error).toContain('no longer selected')
})

test('explicit position checkpoints: unknown or unchanged offsets do not write; stale events cannot clobber', async () => {
  const f = fixture()
  const a = await f.cmd('navigate', '', ...seed)
  expect((await f.cmd('position', a.token, '', '', '', '', 0, 19)).error).not.toBe('')
  await f.cmd('commit', a.token, ...seed, 'Page')
  const pos = (token: string, y: number) => f.cmd('position', token, '', '', '', '', 0, y)
  expect((await pos(a.token, 83)).y).toBe(83)
  const count = f.writes.length
  await Promise.all([pos(a.token, -1), pos(a.token, 83)])
  expect((await pos(a.token, Infinity)).error).not.toBe('')
  expect(f.writes.length).toBe(count)
  const [reload, late] = await Promise.all([f.cmd('reload', a.token, '', '', '', '', 0, 98), pos(a.token, 300)])
  expect(reload.y).toBe(98)
  expect(late).toMatchObject({token: reload.token, y: 98})
  expect(late.error).toContain('Stale')
})

test('unsaved state is visible across fresh storage wrappers and later writes persist it', async () => {
  const f = fixture()
  f.fail(true)
  const a = await f.cmd('navigate', '', ...web)
  expect(a.error).toContain('could not be saved')
  expect((await f.cmd('resume')).error).not.toBe('')
  f.fail(false)
  expect((await f.cmd('commit', a.token, ...web)).error).toBe('')
  f.reopen()
  const cold = await f.cmd('navigate', '', ...seed)
  expect(cold.error).toContain('Stale')
  expect(cold.token).not.toBe('')
  expect((await f.cmd('resume')).url).toBe(web[1])
})

// Exercise the same source tuple sent by WebPageScreen. The owner is captured once at mount,
// not rebound to each new cursor. Only settled native flights enter the serialized queue.
function frameEvent(f: ReturnType<typeof fixture>, page: {frameId: string; selected: number}, op: string, flight: number, url: string) {
  return f.cmd(`frame-${op}`, page.frameId, 'web', url, '', '', page.selected, flight)
}

test('redirect and rapid same-frame pushes rotate intents but never replace the mount or its src', async () => {
  const f = fixture(), page = await f.cmd('navigate', '', ...web)
  expect(page.frameId).not.toBe('')
  const stepTwo = 'https://example.net/step-two?state=kept', later = 'https://example.net/later'
  const [redirect, push, link] = await Promise.all([
    frameEvent(f, page, 'commit', 1, landed), frameEvent(f, page, 'link', 2, stepTwo), frameEvent(f, page, 'link', 5, later),
  ])
  for (const r of [redirect, push, link]) expect(r).toMatchObject({frameId: page.frameId, frameSrc: web[1], error: ''})
  expect(new Set([redirect.token, push.token, link.token]).size).toBe(3)
  expect(f.writes.at(-1)!.tabs[0].entries.map(e => e.committed?.url)).toEqual([landed, stepTwo, later])
  const writes = f.writes.length
  for (const flight of [2, 4, 5]) expect((await frameEvent(f, page, 'link', flight, 'https://late.test')).error).toContain('Stale')
  expect((await frameEvent(f, page, 'back', 6, landed)).error).toContain('Unmatched')
  expect(f.writes).toHaveLength(writes)
  for (const [op, flight, url] of [['back', 7, stepTwo], ['back', 8, landed], ['forward', 9, stepTwo]] as const) {
    expect(await frameEvent(f, page, op, flight, url)).toMatchObject({url, frameId: page.frameId, frameSrc: web[1], error: ''})
  }
  const branch = await frameEvent(f, page, 'link', 10, landed)
  expect(branch).toMatchObject({liveBack: stepTwo, liveForward: '', canForward: false})
  expect(f.writes.at(-1)!.tabs[0].entries.map(e => e.committed?.url)).toEqual([landed, stepTwo, landed])
})

test('reload, tab switch and same-URL reentry revoke the lease even for a high late navigationId', async () => {
  const f = fixture(), page = await f.cmd('navigate', '', ...web)
  await frameEvent(f, page, 'commit', 3, web[1])
  const link = await frameEvent(f, page, 'link', 4, landed)
  const [reload, lateDuringReload] = await Promise.all([f.cmd('reload', link.token), frameEvent(f, page, 'link', 100, web[1])])
  expect(reload.frameId).not.toBe(page.frameId)
  expect(reload).toMatchObject({frameSrc: landed, liveBack: '', canBack: true})
  expect(lateDuringReload.error).toContain('Stale')
  await frameEvent(f, reload, 'commit', 1, landed)
  expect((await frameEvent(f, reload, 'back', 2, web[1])).error).toContain('Unmatched') // saved neighbor, not live
  const [other, lateWhileAway] = await Promise.all([f.cmd('new-tab', reload.token), frameEvent(f, reload, 'link', 101, web[1])])
  expect(other.frameId).toBe('')
  expect(lateWhileAway.error).toContain('Stale')
  const reentry = await f.cmd('select', '', '', '', '', '', page.selected)
  expect(reentry).toMatchObject({selected: page.selected, frameSrc: landed, liveBack: '', liveForward: ''})
  expect(reentry.frameId).not.toBe(reload.frameId)
  const writes = f.writes.length
  for (const old of [page, reload]) for (const op of ['commit', 'link', 'back', 'forward']) {
    expect(await frameEvent(f, old, op, 999, web[1])).toMatchObject({error: 'Stale frame event.', token: reentry.token, frameId: reentry.frameId, url: landed})
  }
  expect(f.writes).toHaveLength(writes)
  expect((await frameEvent(f, reentry, 'commit', 1, landed)).error).toBe('')
  f.reopen()
  const coldLate = await frameEvent(f, reentry, 'link', 1000, web[1])
  const cold = await f.cmd('resume')
  expect(coldLate.error).toContain('Stale')
  expect(cold.frameId).not.toBe(reentry.frameId)
  expect(cold.frameSrc).toBe(landed)
  expect((await frameEvent(f, cold, 'commit', 1, landed)).error).toBe('')
})


test('exact URLs, service and lookup modes survive a reload and Back to Start', async () => {
  const f = fixture()
  const a = await f.cmd('navigate-bookmark', '', ...seed)
  expect(a).toMatchObject({url: seed[1], server: seed[2], lookup: 'bookmark', canBack: true})
  expect((await f.cmd('commit', a.token, ...seed)).error).toBe('')
  const b = await f.cmd('navigate-scoped', a.token, ...seed)
  expect(b).toMatchObject({url: seed[1], server: seed[2], lookup: 'scoped'})
  expect((await f.cmd('commit', b.token, ...seed)).error).toBe('')
  f.reopen()
  const restored = await f.cmd('resume')
  expect(restored).toMatchObject({url: seed[1], server: seed[2], lookup: 'scoped'})
  const back = await f.cmd('back', restored.token)
  expect(back).toMatchObject({url: seed[1], server: seed[2], lookup: 'bookmark'})
  const start = await f.cmd('back', back.token)
  expect(start).toMatchObject({url: '', token: '', canBack: false, canForward: true})
  f.reopen()
  expect(await f.cmd('resume')).toMatchObject({url: '', canForward: true})
  expect(await f.cmd('forward')).toMatchObject({url: seed[1], lookup: 'bookmark'})
})

test('background at the same offset retries a failed position write before cold reopen', async () => {
  const f = fixture()
  await f.cmd('new-tab')
  const first = await f.cmd('navigate', '', ...web)
  const page = await f.cmd('navigate', first.token, ...seed)
  await f.cmd('commit', page.token, ...seed, 'Reader')
  const checkpoint = (y: number) => f.cmd('position', page.token, '', '', '', '', page.selected, y)
  await checkpoint(120)
  const count = f.writes.length
  f.fail(true)
  const unsaved = await checkpoint(480)
  expect(unsaved.y).toBe(480)
  expect(unsaved.error).toContain('could not be saved')
  expect(f.writes).toHaveLength(count)
  f.fail(false)
  const background = await checkpoint(480)
  await checkpoint(480) // another clean background must not rewrite
  f.reopen()
  const cold = await f.cmd('resume')
  expect(cold).toMatchObject({selected: page.selected, url: seed[1], y: 480, canBack: true, canForward: false})
  expect(background.error).toBe('')
  expect(f.writes).toHaveLength(count + 1)
  const tab = f.writes.at(-1)!.tabs.find(t => t.id === page.selected)!
  expect(tab.cursor).toBe(1)
  expect(tab.entries).toHaveLength(2)
})
