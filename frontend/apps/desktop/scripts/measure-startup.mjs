#!/usr/bin/env node
/**
 * Cold-start benchmark for a packaged Seed desktop build.
 *
 *   node scripts/measure-startup.mjs [--executable <path>] [--runs 5] [--warmup 1] [--budget-ms 1000]
 *     [--metric first-window-shown] [--timeout-ms 120000] [--data-dir <dir>] [--json <file>]
 *     [--record <file.mp4>] [--ffmpeg <path>] [-- <app args>]
 *
 * Each run launches the app as a user's open command would, with SEED_STARTUP_TRACE pointing at a
 * file where the main process appends its startup marks (src/startup-trace.ts). Times are measured
 * from just before the spawn to each mark. A run ends once both the metric and `startup-complete` are reached; the app
 * and its daemon are then stopped before the next run.
 *
 * Warmup runs initialize the profile (a first install creates the daemon database) and are
 * reported but not counted. The budget applies to the median of `--metric` over the counted runs;
 * the process exits with code 1 when the median exceeds it or any run fails to reach the metric.
 *
 * `--record <file.mp4>` captures the whole screen to a raw mkv during the runs, then renders a
 * final mp4 with a burned-in timer overlay (seconds since each launch, plus the first-window-shown
 * trace mark). The raw mkv is kept next to the mp4. `--ffmpeg <path>` overrides the ffmpeg/ffprobe
 * binary (defaults to `ffmpeg` on PATH).
 */
import {spawn, spawnSync} from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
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
    record: undefined,
    ffmpeg: 'ffmpeg',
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
    else if (flag === '--record') options.record = value()
    else if (flag === '--ffmpeg') options.ffmpeg = value()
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
  const stoppedAt = Date.now()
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
  return {index, launchedAt, stoppedAt, times, error, logFile, traceFile}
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

// ── Recording ──────────────────────────────────────────────────────────────

/** Resolves the ffprobe binary next to a given ffmpeg path, or on PATH. */
function resolveFfprobe(ffmpegPath) {
  const dir = path.dirname(ffmpegPath)
  const candidate = path.join(dir, 'ffprobe')
  if (existsSync(candidate)) return candidate
  return 'ffprobe'
}

/** Returns the screen size for x11grab, defaulting to 1920x1080. */
function x11ScreenSize() {
  try {
    const out = spawnSync('xdpyinfo', ['-display', process.env.DISPLAY], {encoding: 'utf8'})
    const m = out.stdout.match(/dimensions:\s+(\d+)x(\d+)/)
    if (m) return `${m[1]}x${m[2]}`
  } catch {}
  return '1920x1080'
}

/** Finds the AVFoundation screen capture index for macOS. */
function avfoundationScreenIndex(ffmpegPath) {
  const out = spawnSync(ffmpegPath, ['-f', 'avfoundation', '-list_devices', 'true', '-i', ''], {
    encoding: 'utf8',
  })
  // stderr holds the device list; look for "Capture screen 0" or "[AVFoundation input device]"
  const m = out.stderr.match(/Capture screen (\d+)/)
  return m ? m[1] : '0'
}

/** Builds the ffmpeg input args for screen capture on the current platform. */
function captureInputArgs() {
  if (process.platform === 'linux') {
    return ['-f', 'x11grab', '-video_size', x11ScreenSize(), '-i', process.env.DISPLAY || ':0']
  }
  if (process.platform === 'darwin') {
    return ['-f', 'avfoundation', '-capture_cursor', '1', '-i', `${avfoundationScreenIndex(ffmpegBin)}:none`]
  }
  // win32
  return ['-f', 'gdigrab', '-i', 'desktop']
}

/** Returns the monospace font directory and name for the current platform. */
function fontInfo() {
  if (process.platform === 'linux') {
    const candidates = [
      ['/usr/share/fonts/truetype/dejavu', 'DejaVu Sans Mono'],
      ['/usr/share/fonts/truetype/liberation', 'Liberation Mono'],
    ]
    for (const [dir, name] of candidates) if (existsSync(dir)) return {dir, name}
    return {dir: '/usr/share/fonts/truetype/dejavu', name: 'DejaVu Sans Mono'}
  }
  if (process.platform === 'darwin') return {dir: '/System/Library/Fonts', name: 'Menlo'}
  // win32
  return {dir: 'C:\\Windows\\Fonts', name: 'Consolas'}
}

let ffmpegBin = 'ffmpeg'

/** Starts ffmpeg screen capture to a raw mkv; returns the child process. */
function startRecording(rawPath) {
  const input = captureInputArgs()
  const args = [
    '-y',
    '-use_wallclock_as_timestamps',
    '1',
    ...input,
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-copyts',
    rawPath,
  ]
  const child = spawn(ffmpegBin, args, {stdio: ['pipe', 'ignore', 'pipe']})
  child.stderr.on('data', () => {}) // drain to avoid blocking
  return child
}

/** Waits until the raw recording file has output (size > 0) or ~2 s elapse. */
async function waitForRecording(rawPath) {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    try {
      if (statSync(rawPath).size > 0) return true
    } catch {}
    await sleep(100)
  }
  return false
}

/** Stops ffmpeg gracefully by writing 'q' to its stdin, then waits for exit. */
async function stopRecording(ffmpegProc) {
  try {
    ffmpegProc.stdin.write('q')
  } catch {}
  const exited = new Promise((resolve) => ffmpegProc.once('exit', resolve))
  await Promise.race([exited, sleep(5_000)])
  if (ffmpegProc.exitCode === null) ffmpegProc.kill('SIGKILL')
}

/** Probes the raw mkv for the first frame's PTS (epoch seconds). */
function recordingStartPts(rawPath, ffprobeBin) {
  const out = spawnSync(
    ffprobeBin,
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=pts',
      '-of',
      'csv',
      '-read_intervals',
      '%+#1',
      rawPath,
    ],
    {encoding: 'utf8'},
  )
  const m = out.stdout.match(/^[^,]*,(\d+)/m)
  if (!m) throw new Error(`Could not probe first-frame PTS from ${rawPath}\n${out.stdout}\n${out.stderr}`)
  // The raw uses wallclock-as-timestamps; matroska stores PTS in milliseconds.
  return Number(m[1]) / 1_000
}

/** Converts seconds to ASS time format H:MM:SS.cc (centisecond precision). */
function assTime(seconds) {
  const totalCs = Math.max(0, Math.round(seconds * 100))
  const h = Math.floor(totalCs / 360000)
  const m = Math.floor((totalCs % 360000) / 6000)
  const s = Math.floor((totalCs % 6000) / 100)
  const cs = totalCs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

/** Escapes a path for use as a filter option value (escapes \, :, ,, ;). */
function escapeFilterPath(p) {
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/,/g, '\\,').replace(/;/g, '\\;')
}

/** Renders the final mp4 with a burned-in timer overlay using libass subtitles. */
function renderRecording(rawPath, mp4Path, runRecords, recordingStart) {
  const {dir: fontDir, name: fontName} = fontInfo()
  // Build an ASS subtitle file. Each run has a launch offset and a first-window-shown offset
  // (epoch seconds relative to recording start). The timer text shows elapsed seconds since the
  // run's launch while the run is active; "waiting for next launch" between runs.
  // We use libass subtitles (not drawtext) because the static ffmpeg build lacks drawtext.
  // The timer updates every frame (1/30 s) with one dialogue entry per frame for 3-decimal text.
  const fps = 30
  const frameDuration = 1 / fps
  // ASS colours: &HAABBGGRR, alpha 00=opaque FF=transparent. 60% opaque black = alpha 0x66.
  const boxColor = '&H66000000'
  const textColor = '&H00FFFFFF'
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1920',
    'PlayResY: 1080',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Label,${fontName},22,${textColor},${textColor},${boxColor},${boxColor},0,0,0,0,100,100,0,0,3,8,0,7,24,24,20,1`,
    `Style: Timer,${fontName},48,${textColor},${textColor},${boxColor},${boxColor},0,0,0,0,100,100,0,0,3,8,0,7,24,24,56,1`,
    `Style: Mark,${fontName},22,${textColor},${textColor},${boxColor},${boxColor},0,0,0,0,100,100,0,0,3,8,0,7,24,24,120,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  const events = []
  for (let i = 0; i < runRecords.length; i++) {
    const r = runRecords[i]
    const launchOffset = r.launchedAt / 1000 - recordingStart
    const endOffset = r.stoppedAt / 1000 - recordingStart
    const shownOffset = r.firstWindowShownMs != null ? launchOffset + r.firstWindowShownMs / 1000 : null
    const label = `Seed ${process.platform}-${process.arch} · launch ${i + 1}/${runRecords.length} · ${
      r.warmup ? 'new profile' : 'existing profile'
    }`
    // Line 1: run label, shown during the run.
    events.push(`Dialogue: 0,${assTime(launchOffset)},${assTime(endOffset)},Label,,0,0,0,,${label}`)
    // Line 2: big timer, one entry per frame from launch to run end with 3-decimal elapsed text.
    for (let t = launchOffset; t < endOffset; t += frameDuration) {
      const elapsed = t - launchOffset
      const end = Math.min(t + frameDuration, endOffset)
      events.push(`Dialogue: 0,${assTime(t)},${assTime(end)},Timer,,0,0,0,,${elapsed.toFixed(3)} s`)
    }
    // Line 3: first-window-shown mark, from the shown offset to run end.
    if (shownOffset != null) {
      events.push(
        `Dialogue: 0,${assTime(shownOffset)},${assTime(
          endOffset,
        )},Mark,,0,0,0,,first window shown (trace mark): ${Math.round(r.firstWindowShownMs)} ms`,
      )
    }
    // Between this run's end and the next run's launch: "waiting for next launch".
    if (i < runRecords.length - 1) {
      const nextLaunch = runRecords[i + 1].launchedAt / 1000 - recordingStart
      events.push(`Dialogue: 0,${assTime(endOffset)},${assTime(nextLaunch)},Label,,0,0,0,,waiting for next launch`)
    }
  }
  const assPath = mp4Path + '.ass'
  writeFileSync(assPath, header.concat(events).join('\n') + '\n')
  // Filter chain: normalize PTS to start at 0, render subtitles, scale down.
  // Passed inline with -vf: ffmpeg 7.1+ dropped -filter_script. ffmpeg runs in the subtitle's
  // directory so no drive-letter path has to survive filtergraph escaping; on Windows libass finds
  // the font through fontconfig instead of fontsdir.
  const fontsDir = process.platform === 'win32' ? '' : `:fontsdir=${escapeFilterPath(fontDir)}`
  const filterChain = [
    'setpts=PTS-STARTPTS',
    `subtitles=filename=${escapeFilterPath(path.basename(assPath))}${fontsDir}`,
    'scale=w=1280:h=-2',
  ].join(',')
  const args = [
    '-y',
    '-i',
    rawPath,
    '-vf',
    filterChain,
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-crf',
    '23',
    '-movflags',
    '+faststart',
    mp4Path,
  ]
  const out = spawnSync(ffmpegBin, args, {
    cwd: path.dirname(assPath),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (out.status !== 0) {
    throw new Error(`ffmpeg render failed (exit ${out.status})\nstdout: ${out.stdout}\nstderr: ${out.stderr}`)
  }
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const options = parseArgs(process.argv.slice(2))
  options.executable = options.executable ? resolveExecutable(path.resolve(options.executable)) : findExecutable()
  ffmpegBin = options.ffmpeg
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'seed-startup-'))
  const ownDataDir = !options.dataDir
  options.dataDir = options.dataDir ? path.resolve(options.dataDir) : path.join(workDir, 'profile')

  console.log(`Executable: ${options.executable}`)
  console.log(`Profile:    ${options.dataDir}`)
  console.log(
    `Runs:       ${options.warmup} warmup + ${options.runs} measured, budget ${options.metric} <= ${options.budgetMs} ms (median)`,
  )

  // Recording setup
  let ffmpegProc = null
  let rawPath = null
  let recordingStart = null
  const runRecords = [] // {index, warmup, launchedAt, stoppedAt, firstWindowShownMs}
  if (options.record) {
    const mp4Path = path.resolve(options.record)
    rawPath = mp4Path + '.raw.mkv'
    console.log(`Recording:  ${mp4Path} (raw ${rawPath})`)
    ffmpegProc = startRecording(rawPath)
    await waitForRecording(rawPath)
    console.log('Recording started.')
  }

  const warmups = []
  const runs = []
  const totalRuns = options.warmup + options.runs
  for (let i = 0; i < totalRuns; i++) {
    const warmup = i < options.warmup
    const run = await runOnce(options, i, workDir)
    ;(warmup ? warmups : runs).push(run)
    const status = run.error ? `FAILED: ${run.error} (log ${run.logFile})` : formatMs(run.times[options.metric])
    console.log(
      `${warmup ? 'warmup' : 'run'} ${i}: ${options.metric} ${status}, startup-complete ${formatMs(
        run.times['startup-complete'],
      )}`,
    )
    if (options.record) {
      runRecords.push({
        index: i,
        warmup,
        launchedAt: run.launchedAt,
        stoppedAt: run.stoppedAt,
        firstWindowShownMs: run.times[options.metric],
      })
    }
    // Keep 1.5 s of idle screen between runs so each launch is clearly separate.
    if (i < totalRuns - 1 && options.record) await sleep(1_500)
  }

  if (ffmpegProc) {
    await stopRecording(ffmpegProc)
    const ffprobeBin = resolveFfprobe(ffmpegBin)
    recordingStart = recordingStartPts(rawPath, ffprobeBin)
    console.log(`Recording start (epoch s): ${recordingStart}`)
    const mp4Path = path.resolve(options.record)
    try {
      renderRecording(rawPath, mp4Path, runRecords, recordingStart)
      console.log(`Rendered ${mp4Path}`)
    } catch (error) {
      // The raw capture and the offsets in --json are enough to render it again.
      console.error(error)
      process.exitCode = 1
    }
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
    const jsonPayload = {
      platform: process.platform,
      arch: process.arch,
      options,
      warmups,
      runs,
      summary: rows,
      median,
      verdict,
    }
    if (options.record && recordingStart != null) {
      jsonPayload.recording = {
        startEpochSeconds: recordingStart,
        rawPath,
        mp4Path: path.resolve(options.record),
        runs: runRecords.map((r) => ({
          index: r.index,
          warmup: r.warmup,
          launchedAt: r.launchedAt,
          stoppedAt: r.stoppedAt,
          firstWindowShownMs: r.firstWindowShownMs,
          launchOffsetSeconds: r.launchedAt / 1000 - recordingStart,
          endOffsetSeconds: r.stoppedAt / 1000 - recordingStart,
        })),
      }
    }
    writeFileSync(options.json, JSON.stringify(jsonPayload, null, 2))
  }
  if (ownDataDir && !failed.length) rmSync(options.dataDir, {recursive: true, force: true})
  process.exitCode = failed.length || overBudget || process.exitCode ? 1 : 0
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
