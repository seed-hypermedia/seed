import {describe, expect, it} from 'bun:test'
import {claimErrorReport, errorReportFingerprint} from './sentry'

describe('errorReportFingerprint', () => {
  it('gives one key to the same failure on different events', () => {
    const a = errorReportFingerprint(
      'Slow getComment: bafkreigh2akiscaildcuj3pww4f2ptib34dm5x took 5200ms (threshold: 5000ms)',
    )
    const b = errorReportFingerprint(
      'Slow getComment: bafy2bzacedexveqjcytw4trm6a4lxgxyssrg took 9100ms (threshold: 5000ms)',
    )
    expect(a).toBe(b)
    expect(a).not.toBe(errorReportFingerprint('Slow loadRefEvent: bafy2bzacedexveqjcytw4trm6a4 took 9100ms'))
  })
})

describe('claimErrorReport', () => {
  it('lets a repeated report through once per ten minutes', () => {
    expect(claimErrorReport('test-key', 0)).toBe(true)
    expect(claimErrorReport('test-key', 9 * 60_000)).toBe(false)
    expect(claimErrorReport('other-key', 9 * 60_000)).toBe(true)
    expect(claimErrorReport('test-key', 10 * 60_000)).toBe(true)
  })
})
