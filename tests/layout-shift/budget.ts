/**
 * Pure budget evaluation for the layout-shift audit. No playwright, fs, or browser imports —
 * everything here is unit-testable in isolation.
 *
 * A run "passes" when its measured CLS and jump-pixel values are within tolerance of its
 * baseline budget. Pages at zero stay at zero; pages with known residual shifts fail only if
 * they get worse. The tolerance absorbs run-to-run noise in the CLS score (Chrome's
 * layout-shift score is a float that can vary in the 4th decimal between identical runs).
 */
import type {MoveEntry, RunResult, ShiftEntry} from './measure'

/** CLS tolerance: a measured value up to `budget + CLS_TOLERANCE` still passes. */
export const CLS_TOLERANCE = 0.0002

/** Per-run budget: the maximum allowed CLS score and load-phase landmark jump (in pixels). */
export type Budget = {cls: number; jumpPx: number}

/** The baseline file shape: `{[runId]: Budget}`, sorted by runId. */
export type Baseline = Record<string, Budget>

/** A measured run's metrics, derived by `runMetrics`. */
export type Metrics = {cls: number; jumpPx: number; hydrationFailed: boolean}

/** Per-run evaluation status: `pass` (within budget), `regressed` (exceeded budget), `unbudgeted` (no baseline entry), `missing` (selected but no measurement), or `error` (run errored). */
export type RunStatus = 'pass' | 'regressed' | 'unbudgeted' | 'missing' | 'error'

/** Per-run evaluation result. */
export type RunEvaluation = {
  runId: string
  status: RunStatus
  metrics?: Metrics
  budget?: Budget
  /** Which budget(s) were exceeded, for `regressed` runs. */
  exceeded?: ('cls' | 'jumpPx' | 'hydration')[]
  /** True when the budget is looser than the measurement and could be lowered. */
  canTighten?: boolean
  /** For `missing` runs: the baseline entry that had no measurement. */
  reason?: string
}

/**
 * Round a CLS value up to 4 decimal places, so 0.0151 stays 0.0151, 0.00022 → 0.0003, 0 → 0.
 * The 1e-9 guards against floating-point error pushing a whole number up by one ulp.
 */
export function roundUpCls(x: number): number {
  if (x <= 0) return 0
  return Math.ceil(x * 10000 - 1e-9) / 10000
}

const HYDRATION_RE = /Hydration failed|server HTML was replaced/

/**
 * Derive a run's metrics from its raw result:
 * - `cls` = sum of `value` over shifts with `hadRecentInput === false` (whole run, all phases).
 * - `jumpPx` = max over moves with `scrolled === false && phase === 'load'` of max(|dx|,|dy|)
 *   across their moved landmarks; 0 if none.
 * - `hydrationFailed` = some consoleError matches `/Hydration failed|server HTML was replaced/`.
 */
export function runMetrics(run: RunResult): Metrics {
  const cls = run.shifts.filter((s) => !s.hadRecentInput).reduce((a, s) => a + s.value, 0)
  const loadMoves = run.moves.filter((m) => !m.scrolled && m.phase === 'load')
  let jumpPx = 0
  for (const m of loadMoves) {
    for (const lm of m.moved) {
      const d = Math.max(Math.abs(lm.dx), Math.abs(lm.dy))
      if (d > jumpPx) jumpPx = d
    }
  }
  const hydrationFailed = run.consoleErrors.some((e) => HYDRATION_RE.test(e))
  return {cls, jumpPx, hydrationFailed}
}

/**
 * Evaluate a set of measured runs against a baseline.
 *
 * For each `selected` runId:
 * - `error` if the run has `error` or any `stepErrors`.
 * - `unbudgeted` if there is no baseline entry for the runId.
 * - `regressed` if `cls > budget.cls + CLS_TOLERANCE` or `jumpPx > budget.jumpPx` (record which).
 * - `pass` otherwise, with `canTighten` true when the budget could be lowered
 *   (`budget.cls - cls > CLS_TOLERANCE` or `jumpPx < budget.jumpPx`).
 *
 * Baseline entries whose runId is in `selected` but has no measurement → `missing`.
 * Baseline entries not in `selected` are ignored.
 */
export function evaluate(args: {baseline: Baseline; measured: RunResult[]; selected: string[]}): RunEvaluation[] {
  const measuredById = new Map<string, RunResult>()
  for (const r of args.measured) measuredById.set(r.runId, r)
  const out: RunEvaluation[] = []
  for (const runId of args.selected) {
    const run = measuredById.get(runId)
    if (!run) {
      out.push({runId, status: 'missing', reason: 'no measurement for selected run'})
      continue
    }
    const metrics = runMetrics(run)
    if (run.error || run.stepErrors.length) {
      out.push({runId, status: 'error', metrics, reason: run.error ?? run.stepErrors.join(' | ')})
      continue
    }
    const budget = args.baseline[runId]
    if (!budget) {
      out.push({runId, status: 'unbudgeted', metrics})
      continue
    }
    const exceeded: ('cls' | 'jumpPx' | 'hydration')[] = []
    if (metrics.cls > budget.cls + CLS_TOLERANCE) exceeded.push('cls')
    if (metrics.jumpPx > budget.jumpPx) exceeded.push('jumpPx')
    if (metrics.hydrationFailed) exceeded.push('hydration')
    if (exceeded.length) {
      out.push({runId, status: 'regressed', metrics, budget, exceeded})
      continue
    }
    const canTighten = budget.cls - metrics.cls > CLS_TOLERANCE || metrics.jumpPx < budget.jumpPx
    out.push({runId, status: 'pass', metrics, budget, canTighten})
  }
  return out
}

/** Build a baseline object from measured runs: `{[runId]: {cls: roundUpCls(cls), jumpPx}}`. */
export function toBaseline(measured: RunResult[]): Baseline {
  const out: Baseline = {}
  for (const r of measured) {
    const {cls, jumpPx} = runMetrics(r)
    out[r.runId] = {cls: roundUpCls(cls), jumpPx}
  }
  return sortBaseline(out)
}

/**
 * Merge an update into an old baseline: keep unmeasured entries, replace measured ones, sort keys.
 */
export function mergeBaseline(old: Baseline, update: Baseline): Baseline {
  return sortBaseline({...old, ...update})
}

function sortBaseline(b: Baseline): Baseline {
  const out: Baseline = {}
  for (const k of Object.keys(b).sort()) out[k] = b[k]
  return out
}

/** Serialize a baseline object as 2-space JSON with a trailing newline. */
export function serializeBaseline(b: Baseline): string {
  return `${JSON.stringify(b, null, 2)}\n`
}

/** Failing statuses (cause the audit to exit 1). */
export const FAILING_STATUS: RunStatus[] = ['error', 'unbudgeted', 'regressed', 'missing']

/** Find the screencast frames immediately before and after a timestamp (ms). */
export function nearestFrames(frames: {file: string; at: number}[], at: number): {before: any; after: any} {
  let before: any = null
  let after: any = null
  for (const f of frames) {
    if (f.at < at - 4) before = f
    else if (!after && f.at >= at - 4) after = f
  }
  return {before, after}
}

function fmtRect(r: any): string {
  return r ? `${r.x},${r.y} ${r.w}x${r.h}` : '-'
}

/**
 * Render the evaluation as a markdown report.
 *
 * Header line with commit, profile, counts per status; a table of all runs (failing rows first);
 * a `## <runId>` section for each non-pass run with its path, error/step errors, each counted
 * shift (value, phase, sources: tag, text, prev→cur rect, node path) and each counted load-phase
 * move frame (top 5 landmarks), with evidence file names; then a "Budgets that can be lowered"
 * list; and a footer explaining how to accept new numbers.
 *
 * `firstPassMetrics` (optional) maps runId → first-pass metrics for runs that were retried; the
 * table's Note column shows `retried; first pass cls X, jump Y` for those runs.
 */
export function renderReport(args: {
  commit: string
  profile: string
  evaluations: RunEvaluation[]
  measured: RunResult[]
  firstPassMetrics?: Map<string, Metrics>
}): string {
  const {commit, profile, evaluations} = args
  const firstPassMetrics = args.firstPassMetrics ?? new Map<string, Metrics>()
  const measuredById = new Map<string, RunResult>()
  for (const r of args.measured) measuredById.set(r.runId, r)
  const counts: Record<string, number> = {}
  for (const e of evaluations) counts[e.status] = (counts[e.status] ?? 0) + 1
  const lines: string[] = [
    `# Layout shift audit — ${commit}`,
    '',
    `Profile: ${profile}`,
    '',
    `Counts: ${Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
    '',
    '| Run | Status | CLS (budget) | Jump px (budget) | Note |',
    '|---|---|---|---|---|',
  ]
  const sorted = [...evaluations].sort((a, b) => {
    const fa = FAILING_STATUS.includes(a.status) ? 0 : 1
    const fb = FAILING_STATUS.includes(b.status) ? 0 : 1
    if (fa !== fb) return fa - fb
    return a.runId.localeCompare(b.runId)
  })
  for (const e of sorted) {
    const m = e.metrics
    const b = e.budget
    const cls = m ? m.cls.toFixed(4) : '-'
    const clsB = b ? b.cls.toFixed(4) : '-'
    const jp = m ? String(m.jumpPx) : '-'
    const jpB = b ? String(b.jumpPx) : '-'
    const parts: string[] = []
    if (e.exceeded?.length) parts.push(`regressed: ${e.exceeded.join(', ')}`)
    if (firstPassMetrics.has(e.runId)) {
      const fp = firstPassMetrics.get(e.runId)!
      parts.push(`retried; first pass cls ${fp.cls.toFixed(4)}, jump ${fp.jumpPx}`)
    } else if (e.reason) parts.push(e.reason)
    const note = parts.join('; ').replace(/\s+/g, ' ').replace(/\|/g, '\\|')
    lines.push(`| ${e.runId} | ${e.status} | ${cls} (${clsB}) | ${jp} (${jpB}) | ${note} |`)
  }
  for (const e of sorted) {
    if (e.status === 'pass') continue
    const run = measuredById.get(e.runId)
    if (!run) continue
    lines.push('', `## ${e.runId}`, '', `Path: ${run.path}`, '')
    if (firstPassMetrics.has(e.runId)) {
      const fp = firstPassMetrics.get(e.runId)!
      lines.push(`First-pass evidence: \`${e.runId}--first-pass/evidence/` + '`')
      lines.push(`First-pass metrics: cls ${fp.cls.toFixed(4)}, jump ${fp.jumpPx}`)
    }
    if (run.error) lines.push('```', run.error.slice(0, 800), '```')
    if (run.stepErrors.length) lines.push('Step errors: ' + run.stepErrors.join(' | '))
    const t0 = run.marks[0]?.at ?? 0
    const countedShifts = run.shifts.filter((s) => !s.hadRecentInput)
    countedShifts.forEach((s: ShiftEntry, i: number) => {
      const rel = Math.round(s.at - t0)
      lines.push('', `### shift #${i} @${rel}ms phase=${s.phase} value=${s.value.toFixed(5)}`)
      for (const src of s.sources) {
        const n = src.node || {}
        lines.push(
          `- ${n.tag ?? '?'}${n.textNode ? '(text)' : ''} ${fmtRect(src.prev)} -> ${fmtRect(src.cur)} | text="${
            n.text ?? ''
          }" | ${n.attrs ?? ''}${n.isInteractive ? ' | INTERACTIVE' : ''}${
            n.containsInteractive ? ` | contains ${n.containsInteractive} interactive` : ''
          }`,
        )
        lines.push(`  - path: ${n.path ?? ''}`)
      }
      if (i < 20) {
        const {before, after} = nearestFrames(run.frames, s.at)
        if (before && after) {
          lines.push(`- frames: ${before.file} -> ${after.file}`)
          lines.push(`- evidence: ${e.runId}/evidence/shift-${String(i).padStart(2, '0')}-{before,after}.jpg`)
        }
      }
    })
    const loadMoves = run.moves.filter((m) => !m.scrolled && m.phase === 'load')
    if (loadMoves.length) {
      lines.push('', `#### Landmark moves (load phase, ${loadMoves.length} frames)`)
      loadMoves.slice(0, 40).forEach((m: MoveEntry, i: number) => {
        const maxD = Math.max(
          ...m.moved.map((x) => Math.max(Math.abs(x.dx), Math.abs(x.dy), Math.abs(x.dw), Math.abs(x.dh))),
        )
        lines.push(
          `- move ${i} @${Math.round(m.at - t0)}ms moved=${m.count}/${m.tracked} max=${maxD}px: ` +
            m.moved
              .slice(0, 5)
              .map((x) => `"${x.key.slice(0, 50)}" d=(${x.dx},${x.dy}) size=(${x.dw},${x.dh}) y=${x.y}`)
              .join(' | '),
        )
        if (i < 20) {
          const {before, after} = nearestFrames(run.frames, m.at)
          if (before && after) {
            lines.push(`  - frames: ${before.file} -> ${after.file}`)
            lines.push(`  - evidence: ${e.runId}/evidence/move-${String(i).padStart(2, '0')}-{before,after}.jpg`)
          }
        }
      })
    }
    if (run.consoleErrors.length)
      lines.push('', 'Console errors:', ...run.consoleErrors.slice(0, 8).map((e) => `- ${e}`))
  }
  const tighten = evaluations.filter((e) => e.status === 'pass' && e.canTighten)
  if (tighten.length) {
    lines.push('', '## Budgets that can be lowered', '')
    for (const e of tighten) {
      const m = e.metrics!
      const b = e.budget!
      lines.push(
        `- ${e.runId}: cls ${m.cls.toFixed(4)} (budget ${b.cls.toFixed(4)}), jump ${m.jumpPx} (budget ${b.jumpPx})`,
      )
    }
  }
  lines.push(
    '',
    '## Accepting new numbers',
    '',
    'To accept the measured numbers as the new baseline, run:',
    '',
    '```',
    'bun tests/layout-shift/audit.ts --update-baseline',
    '```',
    '',
    'or copy `results.json` from the `layout-shift-report` CI artifact over `tests/layout-shift/baseline.json`.',
  )
  return lines.join('\n') + '\n'
}
