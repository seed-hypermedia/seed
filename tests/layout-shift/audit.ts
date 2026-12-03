#!/usr/bin/env bun
/**
 * Layout-shift audit CLI.
 *
 * Brings up a fixture daemon + web server, seeds the design fixtures, then loads every selected
 * scenario at every selected viewport in a throttled (Slow 3G), cache-disabled Chromium with
 * the layout-shift regions overlay on. Each run is compared with its budget in
 * `tests/layout-shift/baseline.json`; the audit fails when any run regresses or errors.
 *
 * Usage:
 *   bun tests/layout-shift/audit.ts [--only=<ids>] [--viewports=mobile,desktop]
 *     [--out=<dir>] [--skip-build] [--update-baseline] [--profile=slow3g|slow4g|none]
 *     [--parallel=3] [--keep-frames] [--merge-shards=<dir>]
 *
 * Flags:
 *   --only=<scenario ids>      Comma-separated scenario ids to run (default: all).
 *   --viewports=mobile,desktop Comma-separated viewports (default: mobile,desktop).
 *   --out=<dir>                Output directory (default: os.tmpdir()/seed-layout-shift-<short sha>).
 *   --skip-build               Skip the web app build (use the existing build).
 *   --update-baseline          Merge error-free final measurements into tests/layout-shift/baseline.json.
 *   --profile=slow3g|slow4g|none  Network profile (default: slow3g).
 *   --parallel=3               Number of parallel browser workers (default: 3).
 *   --keep-frames              Keep the per-run frames/ directories (deleted by default).
 *   --merge-shards=<dir>       Re-evaluate downloaded viewport artifacts without running Chromium.
 *
 * Exit code: 1 if any run has a failing status (with --update-baseline: only errors/missing fail).
 */
import {execSync} from 'node:child_process'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

import {
  FAILING_STATUS,
  evaluate,
  mergeBaseline,
  nearestFrames,
  renderReport,
  runMetrics,
  serializeBaseline,
  toBaseline,
  type Baseline,
  type Metrics,
  type RunStatus,
} from './budget'
import {measureRun, type ProfileName, PROFILES, type RunResult} from './measure'
import {collectShardRuns} from './shard-report'
import {SCENARIOS, type Scenario, type Viewport} from './scenarios'

import type {TestEnv} from '../integration/test-env'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const BASELINE_PATH = path.join(ROOT, 'tests/layout-shift/baseline.json')
const VALID_VIEWPORTS = new Set<Viewport>(['mobile', 'desktop'])

function parseOptions(argv: string[]) {
  const {values} = parseArgs({
    args: argv,
    options: {
      only: {type: 'string'},
      viewports: {type: 'string', default: 'mobile,desktop'},
      out: {type: 'string'},
      'skip-build': {type: 'boolean', default: false},
      'update-baseline': {type: 'boolean', default: false},
      profile: {type: 'string', default: 'slow3g'},
      parallel: {type: 'string', default: '3'},
      'keep-frames': {type: 'boolean', default: false},
      'merge-shards': {type: 'string'},
    },
  })
  const profile = values.profile as ProfileName
  if (!(profile in PROFILES)) throw new Error(`unknown profile: ${values.profile}`)
  const viewports = values.viewports.split(',').filter(Boolean) as Viewport[]
  for (const v of viewports) {
    if (!VALID_VIEWPORTS.has(v)) throw new Error(`unknown viewport: ${v} (expected mobile or desktop)`)
  }
  const only = values.only ? values.only.split(',').filter(Boolean) : null
  if (only) {
    const known = new Set(SCENARIOS.map((s) => s.id))
    const unknown = only.filter((id) => !known.has(id))
    if (unknown.length) throw new Error(`unknown scenario ids: ${unknown.join(', ')}`)
  }
  return {
    only,
    viewports,
    out: values.out ?? path.join(tmpdir(), `seed-layout-shift-${shortSha()}`),
    skipBuild: !!values['skip-build'],
    updateBaseline: !!values['update-baseline'],
    profile,
    parallel: Math.max(1, Number(values.parallel)),
    keepFrames: !!values['keep-frames'],
    mergeShards: values['merge-shards'],
  }
}

function shortSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', {encoding: 'utf8', cwd: ROOT}).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function commit(): string {
  try {
    return execSync('git rev-parse HEAD', {encoding: 'utf8', cwd: ROOT}).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function readBaseline(): Baseline {
  if (!fs.existsSync(BASELINE_PATH)) return {}
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
}

function writeReport(
  opts: {out: string; profile: ProfileName},
  evaluations: ReturnType<typeof evaluate>,
  measured: RunResult[],
  firstPassMetrics: Map<string, Metrics>,
) {
  fs.writeFileSync(path.join(opts.out, 'results.json'), serializeBaseline(toBaseline(measured)))
  const report = renderReport({commit: commit(), profile: opts.profile, evaluations, measured, firstPassMetrics})
  fs.writeFileSync(path.join(opts.out, 'report.md'), report)
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report)
  }
}

/** Copy the nearest before/after frames for each counted shift/move (max 20 per kind) into `runDir/evidence`. */
function copyEvidence(runDir: string, run: import('./measure').RunResult): void {
  const evidenceDir = path.join(runDir, 'evidence')
  fs.mkdirSync(evidenceDir, {recursive: true})
  const framesDir = path.join(runDir, 'frames')
  const copy = (kind: 'shift' | 'move', i: number, at: number) => {
    if (i >= 20) return
    const {before, after} = nearestFrames(run.frames, at)
    if (!before || !after) return
    const idx = String(i).padStart(2, '0')
    for (const [which, f] of [
      ['before', before],
      ['after', after],
    ] as const) {
      const src = path.join(framesDir, f.file)
      const dst = path.join(evidenceDir, `${kind}-${idx}-${which}.jpg`)
      try {
        fs.copyFileSync(src, dst)
      } catch {}
    }
  }
  run.shifts.filter((s) => !s.hadRecentInput).forEach((s, i) => copy('shift', i, s.at))
  run.moves.filter((m) => !m.scrolled && m.phase === 'load').forEach((m, i) => copy('move', i, m.at))
}

async function main() {
  const opts = parseOptions(process.argv.slice(2))
  fs.mkdirSync(opts.out, {recursive: true})
  console.log(`[audit] out=${opts.out} profile=${opts.profile} parallel=${opts.parallel}`)
  const selectedScenarios = SCENARIOS.filter((s) => !opts.only || opts.only!.includes(s.id))
  const jobs: [Scenario, Viewport][] = []
  for (const s of selectedScenarios) {
    for (const v of opts.viewports) {
      if (s.viewports && !s.viewports.includes(v)) continue
      jobs.push([s, v])
    }
  }
  const selected = jobs.map(([s, v]) => `${s.id}--${v}`)
  console.log(`[audit] ${selected.length} runs selected`)

  if (opts.mergeShards) {
    const {measured, firstPassMetrics} = collectShardRuns(
      opts.mergeShards,
      opts.out,
      jobs.map(([s, viewport]) => ({id: `${s.id}--${viewport}`, viewport})),
    )
    const evaluations = evaluate({baseline: readBaseline(), measured, selected})
    writeReport(opts, evaluations, measured, firstPassMetrics)
    if (evaluations.some((e) => FAILING_STATUS.includes(e.status))) process.exitCode = 1
    return
  }

  let env: TestEnv | undefined
  let browser: import('playwright').Browser | undefined
  try {
    const [{chromium}, {setupTestEnv}, fixtures] = await Promise.all([
      import('playwright'),
      import('../integration/test-env'),
      import('../integration/design-fixtures'),
    ])
    const {FIXTURE_ACCOUNT, seedCollectionStyleVariants, seedDesignComments, seedDesignInventory} = fixtures
    env = await setupTestEnv({
      webPort: 59300,
      daemonHttpPort: 59301,
      daemonGrpcPort: 59302,
      daemonP2pPort: 59303,
      skipBuild: opts.skipBuild,
    })
    console.log('[audit] seeding fixtures...')
    await seedDesignInventory(env.web.baseUrl, FIXTURE_ACCOUNT)
    await seedCollectionStyleVariants(env.web.baseUrl, FIXTURE_ACCOUNT)
    await seedDesignComments(env.web.baseUrl, FIXTURE_ACCOUNT)
    console.log('[audit] fixtures seeded')

    browser = await chromium.launch({headless: true})
    const measureOpts = {out: opts.out, base: env.web.baseUrl, profile: opts.profile, overlay: true}

    // First pass.
    const firstPass = new Map<string, import('./measure').RunResult>()
    await runJobs(browser, jobs, measureOpts, opts.parallel, firstPass)

    // Retry regressed/error/missing runs once in a fresh context, use the retry's measurement.
    const baseline = readBaseline()
    const firstEval = evaluate({baseline, measured: [...firstPass.values()], selected})
    const retryIds = new Set(
      firstEval
        .filter((e) => e.status === 'regressed' || e.status === 'error' || e.status === 'missing')
        .map((e) => e.runId),
    )
    const firstPassMetrics = new Map<string, Metrics>()
    if (retryIds.size) {
      console.log(`[audit] retrying ${retryIds.size} runs: ${[...retryIds].join(', ')}`)
      // Preserve first-pass evidence: rename <out>/<runId> to <out>/<runId>--first-pass and copy
      // evidence there (frames deleted unless --keep-frames) before the retry overwrites it.
      for (const id of retryIds) {
        const runDir = path.join(opts.out, id)
        if (!fs.existsSync(runDir)) continue
        const firstDir = path.join(opts.out, `${id}--first-pass`)
        fs.renameSync(runDir, firstDir)
        const prev = firstPass.get(id)
        if (prev) copyEvidence(firstDir, prev)
        if (!opts.keepFrames) fs.rmSync(path.join(firstDir, 'frames'), {recursive: true, force: true})
      }
      const retryJobs = jobs.filter(([s, v]) => retryIds.has(`${s.id}--${v}`))
      const retryPass = new Map<string, import('./measure').RunResult>()
      await runJobs(browser, retryJobs, measureOpts, opts.parallel, retryPass)
      for (const [id, r] of retryPass) {
        const prev = firstPass.get(id)
        const pm = prev ? runMetrics(prev) : null
        const rm = runMetrics(r)
        if (pm) firstPassMetrics.set(id, pm)
        console.log(
          `[audit] retry ${id}: ${
            pm ? `first cls=${pm.cls.toFixed(4)} jump=${pm.jumpPx} -> ` : ''
          }retry cls=${rm.cls.toFixed(4)} jump=${rm.jumpPx}`,
        )
        firstPass.set(id, r)
      }
    }

    const measured = [...firstPass.values()]
    const evaluations = evaluate({baseline, measured, selected})

    writeReport(opts, evaluations, measured, firstPassMetrics)

    // Copy evidence frames for non-pass runs.
    for (const e of evaluations) {
      if (e.status === 'pass') continue
      const r = measured.find((m) => m.runId === e.runId)
      if (r) copyEvidence(path.join(opts.out, e.runId), r)
    }

    // Delete frames/ dirs unless --keep-frames.
    if (!opts.keepFrames) {
      for (const e of evaluations) {
        const framesDir = path.join(opts.out, e.runId, 'frames')
        fs.rmSync(framesDir, {recursive: true, force: true})
      }
    }

    // --update-baseline: merge error-free final measurements into baseline.json.
    if (opts.updateBaseline) {
      const errorFree = measured.filter((r) => !r.error && r.stepErrors.length === 0)
      const update = toBaseline(errorFree)
      const merged = mergeBaseline(baseline, update)
      fs.writeFileSync(BASELINE_PATH, serializeBaseline(merged))
      console.log(`[audit] updated ${BASELINE_PATH}`)
    }

    // One-line summary per run.
    for (const e of evaluations) {
      const m = e.metrics
      const b = e.budget
      const cls = m ? m.cls.toFixed(4) : '-'
      const clsB = b ? b.cls.toFixed(4) : '-'
      const jp = m ? String(m.jumpPx) : '-'
      const jpB = b ? String(b.jumpPx) : '-'
      console.log(`${e.runId}: ${e.status} (cls ${cls}/${clsB}, jump ${jp}/${jpB})`)
    }
    console.log(`[audit] report: ${path.join(opts.out, 'report.md')}`)

    // Exit code: 1 if any failing status (with --update-baseline: only errors/missing fail).
    const failingStatuses = (opts.updateBaseline ? ['error', 'missing'] : FAILING_STATUS) as readonly RunStatus[]
    const failed = evaluations.filter((e) => failingStatuses.includes(e.status))
    if (failed.length) {
      console.error(`[audit] ${failed.length} failing runs: ${failed.map((f) => f.runId).join(', ')}`)
      process.exitCode = 1
    }
  } finally {
    await browser?.close().catch(() => {})
    await env?.cleanup().catch(() => {})
  }
}

async function runJobs(
  browser: import('playwright').Browser,
  jobs: [Scenario, Viewport][],
  opts: {out: string; base: string; profile: ProfileName; overlay: boolean},
  parallel: number,
  into: Map<string, import('./measure').RunResult>,
): Promise<void> {
  let next = 0
  const workers = Math.max(1, Math.min(parallel, jobs.length))
  await Promise.all(
    Array.from({length: workers}, async () => {
      while (next < jobs.length) {
        const [s, v] = jobs[next++]
        const r = await measureRun(browser, s, v, opts).catch((e) => {
          console.error(`${s.id}--${v} crashed`, e)
          return null
        })
        if (r) into.set(r.runId, r)
      }
    }),
  )
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
