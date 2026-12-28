import {app, BrowserWindow, contentTracing, powerMonitor, screen, webContents} from 'electron'
import {createReadStream, createWriteStream} from 'node:fs'
import {access, readdir, rename, rm, statfs, writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {monitorEventLoopDelay} from 'node:perf_hooks'
import {pipeline} from 'node:stream/promises'
import {constants, createGzip} from 'node:zlib'
import {perfDebugHooks} from '../perf-debug-hooks'
import {count, describeQueryKey, ranked} from './describe'
import type {ProbeStep} from './window-probe'

/**
 * Records what the app does while the daemon captures a slowdown, see backend/daemon/perf_debug.go. It writes into a
 * directory the daemon made, and the daemon adds the finished files to its zip.
 *
 * The machine is already slow when this runs. So each step has a time limit, one limit ends them all, nothing waits
 * for a window that does not answer, and everything switched on is switched off again whatever happens. It only
 * reads, and the app does not notice if it fails: `manifest.json` says which steps worked.
 */

/** Cheap enough to trust for how much each kind of work takes: no call stacks and no JavaScript profiler. */
const LIGHT_TRACE = [
  'toplevel',
  'devtools.timeline',
  'devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.frame',
  'blink.animations',
]

/** Slower, and says which function did the work and what started it. */
const HEAVY_TRACE = [
  'toplevel',
  'mojom',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-v8.cpu_profiler',
]

const SECOND = 1000
const MINUTE = 60 * SECOND

const DEFAULT_TIMING = {
  traceMs: 5 * SECOND,
  watchMs: 3 * SECOND,
  allocationsMs: 3 * SECOND,
  /** How long a window has to answer a question. */
  answerMs: 3 * SECOND,
  /** How long starting or stopping a trace may take. */
  traceSwitchMs: 20 * SECOND,
  /** When the recording ends, whatever is left to do. */
  totalMs: 60 * SECOND,
  /** The shortest time between two recordings with traces. */
  traceAgainMs: 60 * MINUTE,
  lineEveryMs: MINUTE,
  lines: 60,
  /** After which line the light trace runs once more. */
  laterTraceLine: 5,
}

const TRACE_BUFFER_KB = 32 * 1024
/** A trace is written in full before it is compressed. */
const MIN_FREE_DISK = 2 * 1024 ** 3

export type RecordedWindow = {id: string; window: BrowserWindow; route: unknown}

export type RecordOptions = {
  dir: string
  version: Record<string, unknown>
  /** The windows of the app and what they show. */
  windows: () => RecordedWindow[]
  /** Numbers the app already keeps about itself. */
  appState: () => unknown
  /** The file of a script that a window loaded, or null. */
  scriptFile: (url: string) => string | null
  timing?: Partial<typeof DEFAULT_TIMING>
}

type Step = {
  name: string
  status: 'done' | 'cut short' | 'failed' | 'skipped'
  reason?: string
  startedAfterMs: number
  ms: number
}

/** A step ends with this when there was a reason not to do it. */
class Skip extends Error {}
/** A step ends with this when it took too long. */
class TimeLimit extends Error {}

let recording = false
let lastTracedAt = -Infinity
let stopFollowing: (() => void) | null = null

/** Records the app into `options.dir`. Only one recording runs at a time; it resolves when the first part is done. */
export async function recordApp(options: RecordOptions): Promise<void> {
  const timing = {...DEFAULT_TIMING, ...options.timing}
  // No directory means that the daemon is not taking a capture.
  if (recording || !(await exists(options.dir))) return
  recording = true
  stopFollowing?.()
  try {
    await record(options, timing)
    stopFollowing = follow(options, timing)
  } finally {
    recording = false
  }
}

async function record(options: RecordOptions, timing: typeof DEFAULT_TIMING) {
  const {dir} = options
  const startedAt = performance.now()
  const elapsed = () => Math.round(performance.now() - startedAt)
  const steps: Step[] = []
  const readings: Reading[] = []
  const read = (label: string) => readings.push(readProcesses(label))

  const saveManifest = (complete: boolean) =>
    save(dir, 'manifest.json', {
      complete,
      startedAt: new Date(Date.now() - elapsed()).toISOString(),
      ...options.version,
      electron: process.versions.electron,
      platform: `${process.platform} ${process.arch} ${os.release()}`,
      packaged: app.isPackaged,
      mainProcess: process.pid,
      steps,
    })

  /** Runs one step, for as long as it and the whole recording may take, and writes down how it went. */
  const step = async (name: string, limitMs: number, run: () => Promise<unknown>) => {
    const from = elapsed()
    const entry: Step = {name, status: 'done', startedAfterMs: from, ms: 0}
    try {
      const left = timing.totalMs - from
      if (left <= 0) throw new Skip('no time left')
      await withLimit(run(), Math.min(limitMs, left))
    } catch (error) {
      entry.status = error instanceof Skip ? 'skipped' : error instanceof TimeLimit ? 'cut short' : 'failed'
      entry.reason = error instanceof Error ? error.message : String(error)
    }
    entry.ms = elapsed() - from
    steps.push(entry)
    await saveManifest(false).catch(() => {})
  }

  const messages = countMessages()
  const loopDelay = monitorEventLoopDelay({resolution: 20})
  loopDelay.enable()
  const scripts = new Set<string>()

  try {
    read('start')
    await step('state at the start', 10 * SECOND, async () => save(dir, 'state-start.json', readState(options)))
    await step('windows at the start', timing.answerMs + SECOND, async () => {
      const answers = await askWindows(options, 'start', timing.answerMs)
      for (const {answer} of answers) for (const url of answer?.scripts ?? []) scripts.add(url)
      await save(dir, 'windows-start.json', answers)
    })

    const traceLimit = timing.traceMs + 2 * timing.traceSwitchMs
    const traceAgain = performance.now() - lastTracedAt >= timing.traceAgainMs
    const trace = (name: string, categories: string[]) =>
      step(name, traceLimit, async () => {
        if (!traceAgain) throw new Skip('the app was traced less than an hour ago')
        read(`${name}, before`)
        await recordTrace(options, name, categories, timing, () => read(`${name}, after`))
      })
    await trace('trace-light', LIGHT_TRACE)
    const busiest = busiestWindows(options, readings)
    await trace('trace-heavy', HEAVY_TRACE)
    if (traceAgain) lastTracedAt = performance.now()

    await step('changes', timing.watchMs + timing.answerMs + SECOND, async () => {
      const answers = await askWindows(options, 'watch', timing.watchMs + timing.answerMs, timing.watchMs)
      await save(dir, 'changes.json', answers)
    })
    await step('allocations', timing.allocationsMs + timing.answerMs, async () => {
      if (!traceAgain) throw new Skip('the app was traced less than an hour ago')
      const results = await Promise.allSettled(busiest.map((window) => sampleAllocations(dir, window, timing)))
      const failed = results.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    })
    await step('windows at the end', timing.answerMs + SECOND, async () =>
      save(dir, 'windows-end.json', await askWindows(options, 'end', timing.answerMs)),
    )
  } finally {
    loopDelay.disable()
    const counted = messages.stop()
    read('end')
    await step('state at the end', 10 * SECOND, async () => {
      await save(dir, 'state-end.json', readState(options))
      await save(dir, 'messages.json', {
        ...counted,
        windows: options.windows().length,
        mainProcessDelayMs: {
          mean: round(loopDelay.mean / 1e6),
          p99: round(loopDelay.percentile(99) / 1e6),
          max: round(loopDelay.max / 1e6),
        },
      })
      await save(dir, 'cpu.json', {
        note: 'cpuSeconds is counted since the process started. Two readings give what it used in between.',
        readings,
      })
    })
  }
  // Last, because the rest explains the slowdown without them.
  await step('scripts', 20 * SECOND, () => copyScripts(options, scripts))
  await saveManifest(true)
}

// ============ Steps ============

type Reading = {
  label: string
  at: string
  atMs: number
  processes: {
    pid: number
    type: string
    name?: string
    startedAt: string
    cpuSeconds: number
    wakeups: number
    memoryMB: number
  }[]
}

function readProcesses(label: string): Reading {
  return {
    label,
    at: new Date().toISOString(),
    atMs: Math.round(performance.now()),
    processes: app.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name ?? metric.serviceName,
      startedAt: new Date(metric.creationTime).toISOString(),
      cpuSeconds: round(metric.cpu.cumulativeCPUUsage ?? 0),
      wakeups: metric.cpu.idleWakeupsPerSecond,
      memoryMB: Math.round(metric.memory.workingSetSize / 1024),
    })),
  }
}

function readState(options: RecordOptions) {
  const windows = liveWindows(options)
  const own = new Set(windows.map(({window}) => window.webContents.id))
  return {
    at: new Date().toISOString(),
    windows: windows.map(({id, window, route}) => ({
      id,
      pid: window.webContents.getOSProcessId(),
      route,
      focused: window.isFocused(),
      visible: window.isVisible(),
      minimized: window.isMinimized(),
      fullScreen: window.isFullScreen(),
      bounds: window.getBounds(),
      display: screen.getDisplayMatching(window.getBounds()).id,
      throttledInBackground: window.webContents.getBackgroundThrottling(),
      frames: readFrames(window),
    })),
    // Web pages the person has open. Where they are is not our business, only that they use the CPU.
    others: webContents
      .getAllWebContents()
      .filter((contents) => !own.has(contents.id))
      .map((contents) => ({pid: contents.getOSProcessId(), type: contents.getType()})),
    gpu: app.getGPUFeatureStatus(),
    displays: screen.getAllDisplays().map((display) => ({
      id: display.id,
      size: display.size,
      scale: display.scaleFactor,
      refreshRate: display.displayFrequency,
      internal: display.internal,
    })),
    heat: process.platform === 'darwin' ? powerMonitor.getCurrentThermalState() : 'unknown',
    onBattery: powerMonitor.isOnBatteryPower(),
    load: os.loadavg(),
    cpus: os.cpus().length,
    mainProcess: {upForSeconds: Math.round(process.uptime()), memory: process.memoryUsage()},
    app: options.appState(),
  }
}

/** The pages inside a window, which can run in processes of their own. Which site they are from is enough. */
function readFrames(window: BrowserWindow) {
  try {
    const [, ...frames] = window.webContents.mainFrame.framesInSubtree
    return frames.map((frame) => ({pid: frame.osProcessId, origin: frame.origin}))
  } catch (error) {
    // A frame can go away while it is read.
    return String(error)
  }
}

/** Asks every window the same question. One that does not answer in time is listed as such. */
async function askWindows(
  options: RecordOptions,
  step: ProbeStep,
  limitMs: number,
  watchMs = 0,
): Promise<{id: string; pid: number; answeredAfterMs?: number; answer?: any; error?: string}[]> {
  return Promise.all(
    liveWindows(options).map(async ({id, window}) => {
      const askedAt = performance.now()
      const base = {id, pid: window.webContents.getOSProcessId()}
      try {
        const question = `window.perfDebugProbe?.(${JSON.stringify(step)}, ${Number(watchMs)})`
        const answer = await withLimit<any>(window.webContents.executeJavaScript(question), limitMs)
        if (!answer) return {...base, error: 'this window has no probe'}
        return {...base, answeredAfterMs: Math.round(performance.now() - askedAt), answer}
      } catch (error) {
        return {...base, error: error instanceof Error ? error.message : String(error)}
      }
    }),
  )
}

/** Records one trace of the app's own processes and compresses it. */
async function recordTrace(
  options: RecordOptions,
  name: string,
  categories: string[],
  timing: typeof DEFAULT_TIMING,
  afterwards: () => void,
) {
  const {dir} = options
  const disk = await statfs(dir)
  if (disk.bavail * disk.bsize < MIN_FREE_DISK) throw new Skip('the disk is almost full')
  const raw = path.join(dir, `${name}.json.tmp`)
  // A window that is stuck can keep the start waiting. The other processes record meanwhile.
  const started = contentTracing.startRecording({
    recording_mode: 'record-until-full',
    trace_buffer_size_in_kb: TRACE_BUFFER_KB,
    included_categories: categories,
    included_process_ids: ownProcesses(options),
  })
  let buffer: {percentage: number} | undefined
  // When it could not start there is nothing of ours to stop.
  const late = await withLimit(started, timing.traceSwitchMs).then(
    () => false,
    (error) => {
      if (error instanceof TimeLimit) return true
      throw error
    },
  )
  try {
    await sleep(timing.traceMs)
    afterwards()
    buffer = await withLimit(contentTracing.getTraceBufferUsage(), SECOND).catch(() => undefined)
  } finally {
    // Always, or it would go on recording. If it ends after the limit, its file still has to go.
    const stopped = contentTracing.stopRecording(raw)
    await withLimit(stopped, timing.traceSwitchMs).catch((error) => {
      stopped.then(() => rm(raw, {force: true})).catch(() => {})
      throw error
    })
  }
  try {
    await compress(raw, path.join(dir, `${name}.json.gz`))
  } finally {
    await rm(raw, {force: true})
  }
  await save(dir, `${name}.about.json`, {
    ms: timing.traceMs,
    categories,
    bufferUsed: buffer ? round(buffer.percentage) : 'unknown',
    // Then the trace ends before the recording did.
    bufferFull: buffer ? buffer.percentage >= 0.99 : 'unknown',
    someProcessWasLate: late,
  })
}

/**
 * The processes to trace: those of the app itself and of its own windows. The web pages a person has open are left
 * out, because a trace has their addresses.
 */
function ownProcesses(options: RecordOptions): number[] {
  const windows = new Set(liveWindows(options).map(({window}) => window.webContents.getOSProcessId()))
  return app
    .getAppMetrics()
    .filter((metric) => metric.type !== 'Tab' || windows.has(metric.pid))
    .map((metric) => metric.pid)
}

/** The two windows that used the CPU most during the last two readings. */
function busiestWindows(options: RecordOptions, readings: Reading[]): BrowserWindow[] {
  const [before, after] = readings.slice(-2)
  const used = (window: BrowserWindow) => {
    const pid = window.webContents.getOSProcessId()
    const at = (reading?: Reading) => reading?.processes.find((process) => process.pid === pid)?.cpuSeconds ?? 0
    return at(after) - at(before)
  }
  return liveWindows(options)
    .map(({window}) => ({window, used: used(window)}))
    .sort((a, b) => b.used - a.used)
    .slice(0, 2)
    .map(({window}) => window)
}

/** Samples what a window allocates, including what is collected again: that is what keeps the collector busy. */
async function sampleAllocations(dir: string, window: BrowserWindow, timing: typeof DEFAULT_TIMING) {
  if (window.isDestroyed()) throw new Skip('the window was closed')
  const {debugger: session} = window.webContents
  if (session.isAttached() || window.webContents.isDevToolsOpened()) {
    throw new Skip('the developer tools of the window are open')
  }
  const pid = window.webContents.getOSProcessId()
  session.attach()
  try {
    await withLimit(
      session.sendCommand('HeapProfiler.startSampling', {
        samplingInterval: 64 * 1024,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      }),
      timing.answerMs,
    )
    await sleep(timing.allocationsMs)
    const {profile} = await withLimit(session.sendCommand('HeapProfiler.stopSampling'), timing.answerMs)
    await save(dir, `allocations-${pid}.heapprofile`, profile)
  } finally {
    // Ends the sampling too, also when the window did not answer.
    if (!window.isDestroyed() && session.isAttached()) session.detach()
  }
}

/** Counts what the main process sends to the windows until it is stopped. */
function countMessages() {
  const invalidations = new Map<string, number>()
  const discovery = new Map<string, number>()
  const startedAt = performance.now()
  perfDebugHooks.onInvalidate = (queryKey) => count(invalidations, describeQueryKey(queryKey))
  perfDebugHooks.onDiscoveryWrite = (stream) => count(discovery, stream)
  return {
    stop() {
      delete perfDebugHooks.onInvalidate
      delete perfDebugHooks.onDiscoveryWrite
      return {
        ms: Math.round(performance.now() - startedAt),
        invalidations: ranked(invalidations),
        discoveryWrites: ranked(discovery),
      }
    },
  }
}

/** Keeps the scripts the traces point into, and their source maps when the build has them. */
async function copyScripts(options: RecordOptions, urls: Set<string>) {
  if (!app.isPackaged) throw new Skip('not a packaged build, so the traces have readable names')
  const files = Array.from(urls, options.scriptFile).filter((file): file is string => file !== null)
  for (const name of await readdir(__dirname)) {
    if (/^(main|index).*\.js$/.test(name)) files.push(path.join(__dirname, name))
  }
  if (files.length === 0) throw new Skip('no script was found')
  for (const file of files) {
    for (const part of [file, `${file}.map`]) {
      if (await exists(part)) await compress(part, path.join(options.dir, `script-${path.basename(part)}.gz`))
    }
  }
}

// ============ Afterwards ============

/** Writes a line a minute about the app for an hour, and takes the light trace once more. Returns how to stop. */
function follow(options: RecordOptions, timing: typeof DEFAULT_TIMING) {
  let previous = readProcesses('')
  let lines = 'CPU is in percent of one CPU, over the time since the line before.\n\n'
  let written = 0
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  const stop = () => {
    stopped = true
    clearTimeout(timer)
  }
  const next = () => {
    if (!stopped && written < timing.lines) timer = setTimeout(() => void write(), timing.lineEveryMs)
  }
  const write = async () => {
    try {
      // The daemon removes the directory when it is done with the capture.
      if (!(await exists(options.dir))) return stop()
      const now = readProcesses('')
      lines += describeInterval(options, previous, now) + '\n'
      previous = now
      written++
      await save(options.dir, 'timeline.txt', lines)
      if (written === timing.laterTraceLine && !recording && !stopped && (await exists(tracePath(options, 'light')))) {
        await recordTrace(options, 'trace-later', LIGHT_TRACE, timing, () => {})
      }
    } catch (error) {
      lines += `${new Date().toISOString()}  ${error instanceof Error ? error.message : String(error)}\n`
    }
    next()
  }
  next()
  return stop
}

const tracePath = ({dir}: RecordOptions, name: string) => path.join(dir, `trace-${name}.json.gz`)

function describeInterval(options: RecordOptions, before: Reading, after: Reading) {
  const seconds = Math.max((after.atMs - before.atMs) / SECOND, 0.001)
  const used = after.processes.map((process) => {
    const then = before.processes.find(({pid}) => pid === process.pid)?.cpuSeconds ?? 0
    return {...process, percent: Math.round(((process.cpuSeconds - then) / seconds) * 100)}
  })
  const total = used.reduce((sum, {percent}) => sum + percent, 0)
  const windows = new Map(liveWindows(options).map((item) => [item.window.webContents.getOSProcessId(), item]))
  const busiest = used
    .filter(({percent}) => percent > 0)
    .sort((a, b) => b.percent - a.percent)
    .slice(0, 6)
    .map(({pid, type, name, percent, memoryMB}) => {
      const window = windows.get(pid)
      const what = window ? `window ${window.id} ${JSON.stringify(window.route)}` : name ?? type
      return `${percent} % ${what} (pid ${pid}, ${memoryMB} MB)`
    })
  const heat = process.platform === 'darwin' ? `, heat ${powerMonitor.getCurrentThermalState()}` : ''
  return `${after.at}  app ${total} %, ${windows.size} windows, load ${round(
    os.loadavg()[0] ?? 0,
  )}${heat}: ${busiest.join('; ')}`
}

// ============ Helpers ============

function liveWindows(options: RecordOptions) {
  return options.windows().filter(({window}) => !window.isDestroyed() && !window.webContents.isDestroyed())
}

/** Writes a file so that the daemon never picks up half of it. */
async function save(dir: string, name: string, content: unknown) {
  const file = path.join(dir, name)
  await writeFile(`${file}.tmp`, typeof content === 'string' ? content : JSON.stringify(content, null, 1))
  await rename(`${file}.tmp`, file)
}

/** Compresses a file piece by piece, off the main thread. */
async function compress(from: string, to: string) {
  await pipeline(
    createReadStream(from, {highWaterMark: 1024 * 1024}),
    createGzip({level: constants.Z_BEST_SPEED, chunkSize: 256 * 1024}),
    createWriteStream(`${to}.tmp`),
  )
  await rename(`${to}.tmp`, to)
}

function exists(file: string) {
  return access(file).then(
    () => true,
    () => false,
  )
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/** Waits for a promise, but not longer than `ms`. */
async function withLimit<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeLimit(`it took longer than ${Math.round(ms)} ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const round = (value: number) => Math.round(value * 100) / 100
