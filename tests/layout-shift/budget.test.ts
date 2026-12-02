import {describe, expect, it} from 'vitest'

import {
  CLS_TOLERANCE,
  evaluate,
  mergeBaseline,
  roundUpCls,
  runMetrics,
  serializeBaseline,
  toBaseline,
  type Baseline,
} from './budget'
import type {RunResult} from './measure'

function run(overrides: Partial<RunResult> = {}): RunResult {
  return {
    runId: 'x--desktop',
    scenario: 'x',
    path: '/x',
    viewport: 'desktop',
    profile: 'slow3g',
    base: 'http://x',
    marks: [],
    shifts: [],
    moves: [],
    resources: [],
    paints: [],
    frames: [],
    consoleErrors: [],
    stepErrors: [],
    error: null,
    ...overrides,
  }
}

describe('roundUpCls', () => {
  it('rounds 0.0151 to 0.0151, 0.00022 to 0.0003, 0 to 0', () => {
    expect(roundUpCls(0)).toBe(0)
    expect(roundUpCls(0.0151)).toBe(0.0151)
    expect(roundUpCls(0.00022)).toBe(0.0003)
    expect(roundUpCls(0.0001)).toBe(0.0001)
    expect(roundUpCls(0.00011)).toBe(0.0002)
  })
})

describe('runMetrics', () => {
  it('ignores hadRecentInput shifts', () => {
    const r = run({
      shifts: [{value: 0.01, hadRecentInput: false} as any, {value: 0.5, hadRecentInput: true} as any],
    })
    expect(runMetrics(r).cls).toBe(0.01)
  })

  it('ignores scrolled move frames and non-load moves, uses max(|dx|,|dy|)', () => {
    const r = run({
      moves: [
        {scrolled: true, phase: 'load', moved: [{dx: 100, dy: 0, dw: 0, dh: 0}]} as any,
        {scrolled: false, phase: 'interaction', moved: [{dx: 50, dy: 0, dw: 0, dh: 0}]} as any,
        {scrolled: false, phase: 'load', moved: [{dx: 3, dy: 14, dw: 0, dh: 0}]} as any,
        {scrolled: false, phase: 'load', moved: [{dx: 5, dy: 9, dw: 0, dh: 0}]} as any,
      ],
    })
    expect(runMetrics(r).jumpPx).toBe(14)
  })

  it('returns 0 jumpPx when no load moves', () => {
    const r = run({moves: [{scrolled: false, phase: 'load', moved: []} as any]})
    expect(runMetrics(r).jumpPx).toBe(0)
  })
})

describe('evaluate', () => {
  it('0.00015 vs budget 0 passes (within tolerance)', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run({shifts: [{value: 0.00015, hadRecentInput: false} as any]})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('pass')
  })

  it('0.0003 vs 0 regresses (exceeds tolerance)', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run({shifts: [{value: 0.0003, hadRecentInput: false} as any]})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('regressed')
    expect(e.exceeded).toEqual(['cls'])
  })

  it('0.0151 vs 0.0151 passes', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0.0151, jumpPx: 0}}
    const measured = [run({shifts: [{value: 0.0151, hadRecentInput: false} as any]})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('pass')
  })

  it('jumpPx 3 vs 0 regresses, 14 vs 14 passes', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run({moves: [{scrolled: false, phase: 'load', moved: [{dx: 3, dy: 0, dw: 0, dh: 0}]} as any]})]
    expect(evaluate({baseline, measured, selected: ['x--desktop']})[0].status).toBe('regressed')
    const baseline2: Baseline = {'x--desktop': {cls: 0, jumpPx: 14}}
    expect(evaluate({baseline: baseline2, measured, selected: ['x--desktop']})[0].status).toBe('pass')
  })

  it('hydration failure with zero metrics → regressed [hydration]', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [
      run({consoleErrors: ["Warning: Hydration failed because the server rendered HTML didn't match the client."]}),
    ]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('regressed')
    expect(e.exceeded).toEqual(['hydration'])
  })

  it('hydration + cls over budget → both listed', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [
      run({consoleErrors: ['server HTML was replaced'], shifts: [{value: 0.01, hadRecentInput: false} as any]}),
    ]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('regressed')
    expect(e.exceeded).toEqual(['cls', 'hydration'])
  })

  it('step error → error even with zero metrics', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run({stepErrors: ['boom']})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('error')
  })

  it('run error → error', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run({error: 'page crashed'})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('error')
  })

  it('measured run without budget → unbudgeted', () => {
    const baseline: Baseline = {}
    const measured = [run()]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('unbudgeted')
  })

  it('selected baseline entry without measurement → missing', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}}
    const e = evaluate({baseline, measured: [], selected: ['x--desktop']})[0]
    expect(e.status).toBe('missing')
  })

  it('selected runId without measurement and no budget → missing (crashed run with no budget)', () => {
    const baseline: Baseline = {}
    const e = evaluate({baseline, measured: [], selected: ['x--desktop']})[0]
    expect(e.status).toBe('missing')
  })

  it('unselected baseline entry is ignored', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0, jumpPx: 0}, 'y--desktop': {cls: 0, jumpPx: 0}}
    const measured = [run()]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})
    expect(e).toHaveLength(1)
    expect(e[0].status).toBe('pass')
  })

  it('canTighten true when budget is looser than measurement', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0.01, jumpPx: 5}}
    const measured = [run({shifts: [{value: 0.001, hadRecentInput: false} as any], moves: []})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('pass')
    expect(e.canTighten).toBe(true)
  })

  it('canTighten false when measurement equals budget', () => {
    const baseline: Baseline = {'x--desktop': {cls: 0.01, jumpPx: 0}}
    const measured = [run({shifts: [{value: 0.01, hadRecentInput: false} as any]})]
    const e = evaluate({baseline, measured, selected: ['x--desktop']})[0]
    expect(e.status).toBe('pass')
    expect(e.canTighten).toBe(false)
  })
})

describe('toBaseline / mergeBaseline / serializeBaseline', () => {
  it('toBaseline rounds cls up and sorts keys', () => {
    const b = toBaseline([
      run({runId: 'b--desktop', shifts: [{value: 0.00022, hadRecentInput: false} as any]}),
      run({runId: 'a--desktop', shifts: [{value: 0.0151, hadRecentInput: false} as any]}),
    ])
    expect(Object.keys(b)).toEqual(['a--desktop', 'b--desktop'])
    expect(b['a--desktop'].cls).toBe(0.0151)
    expect(b['b--desktop'].cls).toBe(0.0003)
  })

  it('mergeBaseline keeps unmeasured entries, replaces measured, sorts keys', () => {
    const old: Baseline = {'a--desktop': {cls: 0, jumpPx: 0}, 'c--desktop': {cls: 0, jumpPx: 0}}
    const update: Baseline = {'a--desktop': {cls: 0.01, jumpPx: 0}, 'b--desktop': {cls: 0, jumpPx: 0}}
    const merged = mergeBaseline(old, update)
    expect(Object.keys(merged)).toEqual(['a--desktop', 'b--desktop', 'c--desktop'])
    expect(merged['a--desktop'].cls).toBe(0.01)
    expect(merged['c--desktop'].cls).toBe(0)
  })

  it('serializeBaseline produces 2-space JSON with trailing newline', () => {
    const s = serializeBaseline({'a--desktop': {cls: 0, jumpPx: 0}})
    expect(s).toBe('{\n  "a--desktop": {\n    "cls": 0,\n    "jumpPx": 0\n  }\n}\n')
  })
})

describe('CLS_TOLERANCE', () => {
  it('is 0.0002', () => {
    expect(CLS_TOLERANCE).toBe(0.0002)
  })
})
