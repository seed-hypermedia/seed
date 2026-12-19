#!/usr/bin/env node
/**
 * Cold-start benchmark for a packaged Seed desktop build.
 *
 *   node scripts/measure-startup.mjs [--executable <path>] [--runs 5] [--warmup 1] [--budget-ms 1000]
 *     [--metric first-window-shown] [--timeout-ms 120000] [--data-dir <dir>] [--json <file>] [-- <app args>]
 *
 * Each run launches the app as a user's open command would, with SEED_STARTUP_TRACE pointing at a
 * file where the main process appends its startup marks (src/startup-trace.ts). Times are measured
 * from just before the spawn to each mark. A run ends once both the metric and `startup-complete` are reached; the app
 * and its daemon are then stopped before the next run.
 *
 * Warmup runs initialize the profile (a first install creates the daemon database) and are
 * reported but not counted. The budget applies to the median of `--metric` over the counted runs;
 * the process exits with code 1 when the median exceeds it or any run fails to reach the metric.
 */
import {spawn, spawnSync} from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MARKS = [
  'main-module-start',
  'main-modules-loaded',
  'app-ready',
  'local-server-ready',
  'daemon-spawned',
  'drafts-loaded',
  'windows-restored',
  'first-window-shown',
  'loading-window-shown',
  'first-app-window-created',
  'first-app-window-shown',
  'first-app-window-ready',
  'daemon-active',
  'startup-complete',
]

function parseArgs(argv) {
  const separator = argv.indexOf('--')
  const own = separator === -1 ? argv : argv.slice(0, separator)
  const options = {
    executable: undefined,
    runs: 5,
    warmup: 1,
    budgetMs: 1000,
    metric: 'first-window-shown',
    timeoutMs: 120_000,
    dataDir: undefined,
    json: undefined,
    appArgs: separator === -1 ? [] : argv.slice(separator + 1),
  }
  for (let i = 0; i < own.length; i++) {
    const [flag, inline] = own[i].split('=', 2)
    const value = () => inline ?? own[++i]
    if (flag === '--executable') options.executable = value()
    else if (flag === '--runs') options.runs = Number(value())
    else if (flag === '--warmup') options.warmup = Number(value())
    else if (flag === '--budget-ms') options.budgetMs = Number(value())
    else if (flag === '--metric') options.metric = value()
    else if (flag === '--timeout-ms') options.timeoutMs = Number(value())
    else if (flag === '--data-dir') options.dataDir = value()
    else if (flag === '--json') options.json = value()
    else throw new Error(`Unknown option ${own[i]}`)
  }
  return options
}

/** Finds the packaged executable electron-forge `package` wrote under out/. */
function findExecutable() {
  const outDir = path.join(DESKTOP_DIR, 'out')
  const suffix = `-${process.platform}-${process.arch}`
  const dir = existsSync(outDir) && readdirSync(outDir).find((name) => name.endsWith(suffix))
  if (!dir) throw new Error(`No packaged app in ${outDir} for ${process.platform}-${process.arch}; pass --executable`)
  const appDir = path.join(outDir, dir)
  if (process.platform === 'darwin') {
    const bundle = readdirSync(appDir).find((name) => name.endsWith('.app'))
    if (!bundle) throw new Error(`No .app bundle in ${appDir}`)
    return resolveExecutable(path.join(appDir, bundle))
  }
  const name = process.platform === 'win32' ? /^Seed(Dev)?\.exe$/ : /^Seed(Dev)?$/
  const executable = readdirSync(appDir).find((file) => name.test(file))
  if (!executable) throw new Error(`No Seed executable in ${appDir}`)
  return path.join(appDir, executable)
}

function resolveExecutable(target) {
  if (process.platform === 'darwin' && target.endsWith('.app') && statSync(target).isDirectory()) {
    const macosDir = path.join(target, 'Contents', 'MacOS')
    return path.join(macosDir, readdirSync(macosDir)[0])
  }
  return target
}

function readMarks(traceFile) {
  if (!existsSync(traceFile)) return []
  return readFileSync(traceFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Stops the app and every process it started (the daemon, the local app environment). */
async function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'})
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {}
    const graceful = await Promise.race([exited.then(() => true), sleep(10_000).then(() => false)])
    if (graceful) {
      // The daemon may outlive the app process for a moment while it shuts down.
      await sleep(1_000)
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
  await Promise.race([exited, sleep(5_000)])
  // Let the daemon release its ports before the next launch.
  await sleep(1_000)
}

async function runOnce({executable, appArgs, dataDir, timeoutMs, metric}, index, workDir) {
  const traceFile = path.join(workDir, `run-${index}.jsonl`)
  const logFile = path.join(workDir, `run-${index}.log`)
  writeFileSync(logFile, '')
  const launchedAt = Date.now()
  const child = spawn(executable, appArgs, {
    env: {...process.env, SEED_STARTUP_TRACE: traceFile, SEED_FIXTURE_DATA_DIR: dataDir},
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  const log = (chunk) => appendFileSync(logFile, chunk)
  child.stdout.on('data', log)
  child.stderr.on('data', log)
  let exitInfo = null
  child.once('exit', (code, signal) => (exitInfo = {code, signal}))

  const deadline = launchedAt + timeoutMs
  const awaited = new Set([metric, 'startup-complete'])
  let marks = []
  while (Date.now() < deadline && !exitInfo) {
    marks = readMarks(traceFile)
    if (marks.filter((mark) => awaited.has(mark.name)).length === awaited.size) break
    await sleep(25)
  }
  marks = readMarks(traceFile)
  await stopTree(child)

  const times = Object.fromEntries(marks.map((mark) => [mark.name, mark.epochMs - launchedAt]))
  const firstMark = marks.find((mark) => mark.name === 'main-module-start')
  // Time the OS and Electron spent before the main script ran, as seen from the process itself.
  if (firstMark) times['process-start'] = Math.max(0, firstMark.epochMs - firstMark.uptimeMs - launchedAt)
  const error =
    times[metric] === undefined
      ? exitInfo
        ? `app exited early (${JSON.stringify(exitInfo)})`
        : `timed out waiting for ${metric}`
      : undefined
  return {index, times, error, logFile, traceFile}
}

function percentile(values, p) {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

function formatMs(value) {
  return value === undefined ? '—' : `${Math.round(value)} ms`
}

function summarize(runs, names) {
  return names
    .map((name) => {
      const values = runs.map((run) => run.times[name]).filter((value) => value !== undefined)
      return {
        name,
        count: values.length,
        min: Math.min(...values),
        median: percentile(values, 50),
        max: Math.max(...values),
      }
    })
    .filter((row) => row.count > 0)
    .sort((a, b) => a.median - b.median)
}

function table(rows) {
  const lines = ['| mark | median | min | max | runs |', '| --- | ---: | ---: | ---: | ---: |']
  for (const row of rows) {
    lines.push(`| ${row.name} | ${formatMs(row.median)} | ${formatMs(row.min)} | ${formatMs(row.max)} | ${row.count} |`)
  }
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  options.executable = options.executable ? resolveExecutable(path.resolve(options.executable)) : findExecutable()
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'seed-startup-'))
  const ownDataDir = !options.dataDir
  options.dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(workDir, 'profile')

  console.log(`Executable: ${options.executable}`)
  console.log(`Profile:    ${options.dataDir}`)
  console.log(
    `Runs:       ${options.warmup} warmup + ${options.runs} measured, budget ${options.metric} <= ${options.budgetMs} ms (median)`,
  )

  const warmups = []
  const runs = []
  for (let i = 0; i < options.warmup + options.runs; i++) {
    const warmup = i < options.warmup
    const run = await runOnce(options, i, workDir)
    ;(warmup ? warmups : runs).push(run)
    const status = run.error ? `FAILED: ${run.error} (log ${run.logFile})` : formatMs(run.times[options.metric])
    console.log(
      `${warmup ? 'warmup' : 'run'} ${i}: ${options.metric} ${status}, startup-complete ${formatMs(
        run.times['startup-complete'],
      )}`,
    )
  }

  const names = ['process-start', ...MARKS]
  const rows = summarize(runs, names)
  const median = percentile(
    runs.map((run) => run.times[options.metric]).filter((value) => value !== undefined),
    50,
  )
  const failed = runs.filter((run) => run.error)
  const overBudget = median === undefined || median > options.budgetMs
  const verdict =
    failed.length || overBudget
      ? `FAIL: ${options.metric} median ${formatMs(median)} (budget ${options.budgetMs} ms)${
          failed.length ? `, ${failed.length} failed run(s)` : ''
        }`
      : `PASS: ${options.metric} median ${formatMs(median)} (budget ${options.budgetMs} ms)`

  const report = [
    `### Desktop cold start — ${process.platform}-${process.arch}`,
    '',
    'Milliseconds from launching the executable to each startup mark.',
    '',
    table(rows),
    '',
    warmups.length
      ? `First launch on a new profile (warmup): ${options.metric} ${formatMs(
          warmups[0].times[options.metric],
        )}, startup-complete ${formatMs(warmups[0].times['startup-complete'])}`
      : '',
    '',
    `**${verdict}**`,
  ].join('\n')
  console.log('\n' + report)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n')
  if (options.json) {
    writeFileSync(
      options.json,
      JSON.stringify(
        {platform: process.platform, arch: process.arch, options, warmups, runs, summary: rows, median, verdict},
        null,
        2,
      ),
    )
  }
  if (ownDataDir && !failed.length) rmSync(options.dataDir, {recursive: true, force: true})
  process.exitCode = failed.length || overBudget ? 1 : 0
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
