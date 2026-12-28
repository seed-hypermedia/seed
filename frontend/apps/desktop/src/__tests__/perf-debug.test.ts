import {QueryClient, QueryObserver} from '@tanstack/react-query'
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const contentTracing = {
  startRecording: vi.fn(async (_config: any) => {}),
  stopRecording: vi.fn(async (file: string) => writeFileSync(file, '{"traceEvents":[]}')),
  getTraceBufferUsage: vi.fn(async () => ({percentage: 0.1, value: 1})),
}
const metric = (pid: number, type: string) => ({
  pid,
  type,
  creationTime: 0,
  cpu: {cumulativeCPUUsage: pid, percentCPUUsage: 0, idleWakeupsPerSecond: 0},
  memory: {workingSetSize: 1024},
})
const PRIVATE_PAGE = {
  id: 99,
  getOSProcessId: () => 99,
  getType: () => 'webview',
  getURL: () => 'https://private.example',
}

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppMetrics: () => [
      metric(1, 'Browser'),
      metric(2, 'GPU'),
      metric(11, 'Tab'),
      metric(12, 'Tab'),
      metric(99, 'Tab'),
    ],
    getGPUFeatureStatus: () => ({rasterization: 'enabled'}),
  },
  contentTracing,
  powerMonitor: {getCurrentThermalState: () => 'nominal', isOnBatteryPower: () => false},
  screen: {getDisplayMatching: () => ({id: 1}), getAllDisplays: () => []},
  webContents: {getAllWebContents: () => [PRIVATE_PAGE]},
}))

function fakeWindow(pid: number, answer: () => Promise<unknown> = async () => ({scripts: []})) {
  const session = {
    attached: false,
    isAttached: () => session.attached,
    attach: vi.fn(() => void (session.attached = true)),
    detach: vi.fn(() => void (session.attached = false)),
    sendCommand: vi.fn(async (_method: string) => ({profile: {head: {}}})),
  }
  const window = {
    destroyed: false,
    isDestroyed: () => window.destroyed,
    isFocused: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({x: 0, y: 0, width: 1, height: 1}),
    webContents: {
      id: pid,
      isDestroyed: () => window.destroyed,
      getOSProcessId: () => pid,
      getBackgroundThrottling: () => true,
      isDevToolsOpened: () => false,
      mainFrame: {framesInSubtree: [{}, {osProcessId: 50, origin: 'https://embed.example'}]},
      executeJavaScript: vi.fn(answer),
      debugger: session,
    },
  }
  return window
}

const timing = {
  traceMs: 5,
  watchMs: 5,
  allocationsMs: 5,
  answerMs: 50,
  traceSwitchMs: 50,
  totalMs: 5000,
  lineEveryMs: 10,
  lines: 2,
  laterTraceLine: 1,
}

let dir: string

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'perf-debug-'))
})
afterEach(() => rmSync(dir, {recursive: true, force: true}))

const json = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const stepOf = (name: string) => json('manifest.json').steps.find((step: {name: string}) => step.name === name)

async function record(windows: ReturnType<typeof fakeWindow>[], override: object = {}) {
  const {recordApp} = await import('../perf-debug/recorder')
  await recordApp({
    dir,
    version: {version: 'test'},
    windows: () => windows.map((window, index) => ({id: `w${index}`, window: window as any, route: {key: 'document'}})),
    appState: () => ({subscriptions: 3}),
    scriptFile: () => null,
    timing: {...timing, ...override},
  })
}

describe('before a slowdown', () => {
  it('finds the directory only in the line that announces one', async () => {
    const {perfDebugDirFromLogLine} = await import('../perf-debug-hooks')
    const line = (appDir: string) => JSON.stringify({lvl: 'warn', msg: 'PerfDebugStarted', caller: 'x', appDir})
    expect(perfDebugDirFromLogLine(line('/data/perf_debug-1.app'))).toBe('/data/perf_debug-1.app')
    expect(perfDebugDirFromLogLine(line('C:\\Users\\a "b"\\x.app'))).toBe('C:\\Users\\a "b"\\x.app')
    expect(perfDebugDirFromLogLine(line(''))).toBeNull()
    expect(perfDebugDirFromLogLine('{"msg":"DaemonStarted","appDir":"/x"}')).toBeNull()
    expect(perfDebugDirFromLogLine('PerfDebugStarted without fields')).toBeNull()
  })

  it('loads the recorder only for that line, and starts no timer and sets no hook', async () => {
    const loaded = vi.fn()
    vi.doMock('../perf-debug', () => {
      loaded()
      return {recordAppForPerfDebug: vi.fn()}
    })
    const timers = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'setInterval')]
    const {perfDebugHooks, startPerfDebugFromLogLine} = await import('../perf-debug-hooks')
    const before = timers.map((timer) => timer.mock.calls.length)
    for (let i = 0; i < 100; i++) startPerfDebugFromLogLine('{"lvl":"info","msg":"SomethingElse"}')
    expect(timers.map((timer) => timer.mock.calls.length)).toEqual(before)
    expect(perfDebugHooks).toEqual({})
    expect(loaded).not.toHaveBeenCalled()
    startPerfDebugFromLogLine('{"msg":"PerfDebugStarted","appDir":"/x"}')
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1))
    vi.doUnmock('../perf-debug')
  })
})

describe('recording', () => {
  it('writes every file, says so, and switches everything off again', async () => {
    const windows = [fakeWindow(11), fakeWindow(12)]
    await record(windows)
    const {perfDebugHooks} = await import('../perf-debug-hooks')
    const manifest = json('manifest.json')
    expect(manifest.complete).toBe(true)
    expect(manifest.steps.filter((step: {status: string}) => step.status !== 'done')).toEqual([
      expect.objectContaining({name: 'scripts', status: 'skipped'}),
    ])
    expect(readdirSync(dir).sort()).toEqual([
      'allocations-11.heapprofile',
      'allocations-12.heapprofile',
      'changes.json',
      'cpu.json',
      'manifest.json',
      'messages.json',
      'state-end.json',
      'state-start.json',
      'trace-heavy.about.json',
      'trace-heavy.json.gz',
      'trace-light.about.json',
      'trace-light.json.gz',
      'windows-end.json',
      'windows-start.json',
    ])
    expect(perfDebugHooks).toEqual({})
    expect(contentTracing.stopRecording).toHaveBeenCalledTimes(2)
    for (const window of windows) expect(window.webContents.debugger.attached).toBe(false)
  })

  it('leaves the web pages a person has open out of the traces and keeps their address out of the files', async () => {
    await record([fakeWindow(11)])
    expect(contentTracing.startRecording.mock.calls[0]![0].included_process_ids).toEqual([1, 2, 11])
    expect(json('state-start.json').others).toEqual([{pid: 99, type: 'webview'}])
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), 'utf8')).not.toContain('private.example')
  })

  it('counts messages only while it records', async () => {
    const {perfDebugHooks} = await import('../perf-debug-hooks')
    const window = fakeWindow(11, async () => {
      perfDebugHooks.onInvalidate?.(['SEARCH', 'what I typed'])
      perfDebugHooks.onDiscoveryWrite?.('hm://a')
      return {scripts: []}
    })
    await record([window])
    const messages = json('messages.json')
    expect(messages.invalidations).toEqual([{name: 'SEARCH text(12)', count: 3}])
    expect(messages.discoveryWrites).toEqual([{name: 'hm://a', count: 3}])
    expect(perfDebugHooks).toEqual({})
  })

  it('goes on when a window does not answer', async () => {
    await record([fakeWindow(11, () => new Promise(() => {})), fakeWindow(12)])
    const [stuck, fine] = json('windows-start.json')
    expect(stuck.error).toContain('longer than 50 ms')
    expect(fine.answer).toBeDefined()
    expect(json('manifest.json').complete).toBe(true)
  })

  it('goes on when a window is closed halfway', async () => {
    const closing = fakeWindow(11)
    contentTracing.startRecording.mockImplementationOnce(async () => void (closing.destroyed = true))
    await record([closing, fakeWindow(12)])
    expect(json('manifest.json').complete).toBe(true)
    expect(json('windows-end.json')).toHaveLength(1)
    expect(closing.webContents.debugger.attach).not.toHaveBeenCalled()
  })

  it('writes down a trace that fails and does not stop one it did not start', async () => {
    contentTracing.startRecording.mockRejectedValueOnce(new Error('already tracing'))
    await record([fakeWindow(11)])
    expect(stepOf('trace-light')).toMatchObject({status: 'failed', reason: 'already tracing'})
    expect(stepOf('trace-heavy').status).toBe('done')
    expect(contentTracing.stopRecording).toHaveBeenCalledTimes(1)
  })

  it('stops a trace whose start never finishes', async () => {
    contentTracing.startRecording.mockImplementationOnce(() => new Promise(() => {}))
    await record([fakeWindow(11)])
    expect(contentTracing.stopRecording).toHaveBeenCalledTimes(2)
    expect(json('trace-light.about.json').someProcessWasLate).toBe(true)
  })

  it('ends on time and says what it had no time for', async () => {
    await record([fakeWindow(11)], {traceMs: 400, totalMs: 300})
    expect(stepOf('trace-light').status).toBe('cut short')
    expect(stepOf('trace-heavy')).toMatchObject({status: 'skipped', reason: 'no time left'})
    expect(json('manifest.json').complete).toBe(true)
    await vi.waitFor(() => expect(contentTracing.stopRecording).toHaveBeenCalledTimes(1))
  })

  it('does not attach to a window whose developer tools are open', async () => {
    const window = fakeWindow(11)
    window.webContents.isDevToolsOpened = () => true
    await record([window])
    expect(window.webContents.debugger.attach).not.toHaveBeenCalled()
    expect(stepOf('allocations').status).toBe('skipped')
  })

  it('traces at most once an hour and still writes the cheap part', async () => {
    const window = fakeWindow(11)
    await record([window])
    contentTracing.startRecording.mockClear()
    await record([window])
    expect(contentTracing.startRecording).not.toHaveBeenCalled()
    expect(stepOf('trace-light')).toMatchObject({status: 'skipped', reason: expect.stringContaining('an hour ago')})
    expect(stepOf('windows at the end').status).toBe('done')
  })

  it('does nothing when the daemon made no directory', async () => {
    rmSync(dir, {recursive: true})
    await record([fakeWindow(11)])
    expect(contentTracing.startRecording).not.toHaveBeenCalled()
  })

  it('writes a line at an interval, traces once more, and stops when the daemon removes the directory', async () => {
    await record([fakeWindow(11)])
    await vi.waitFor(() => expect(readdirSync(dir)).toContain('trace-later.json.gz'))
    await vi.waitFor(() => expect(readFileSync(join(dir, 'timeline.txt'), 'utf8').split('\n')).toHaveLength(5))
    expect(readFileSync(join(dir, 'timeline.txt'), 'utf8')).toContain('app 0 %, 1 windows')

    await record([fakeWindow(11)], {lines: 1000})
    rmSync(dir, {recursive: true})
    await new Promise((resolve) => setTimeout(resolve, 50))
    const timers = vi.spyOn(globalThis, 'setTimeout').mockClear()
    await new Promise((resolve) => setImmediate(resolve))
    expect(timers).not.toHaveBeenCalled()
  })
})

describe('the probe in a window', () => {
  it('counts the updates of each query since the start, without what was typed', async () => {
    const {probeWindow} = await import('../perf-debug/window-probe')
    document.getAnimations ??= () => []
    const client = new QueryClient()
    client.setQueryData(['SEARCH', 'secret words'], 1)
    const observer = new QueryObserver(client, {queryKey: ['POLL'], queryFn: () => 1, refetchInterval: 1000})
    const unsubscribe = observer.subscribe(() => {})
    const start: any = await probeWindow('start', client)
    expect(JSON.stringify(start)).not.toContain('secret')
    client.setQueryData(['SEARCH', 'secret words'], 2)
    const end: any = await probeWindow('end', client)
    expect(end.queries.rows[0]).toMatchObject({key: 'SEARCH text(12)', updatesSinceStart: 1, updates: 2})
    expect(end.queries.rows.find((row: any) => row.key === 'POLL').refetchEvery).toEqual(['1000 ms'])
    unsubscribe()
    client.clear()
  })

  it('names the elements that change, without their text, and stops watching', async () => {
    const {probeWindow} = await import('../perf-debug/window-probe')
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    document.body.innerHTML = '<ul class="feed"><li data-testid="row">private text</li></ul>'
    const watching = probeWindow('watch', new QueryClient(), 20)
    for (let i = 0; i < 3; i++) document.querySelector('li')!.textContent = `private text ${i}`
    const {changes}: any = await watching
    expect(changes.rows[0]).toEqual({name: 'childList of html > body > ul.feed > li[row]', count: 3})
    expect(JSON.stringify(changes)).not.toContain('private')
    expect(disconnect).toHaveBeenCalled()
  })
})
