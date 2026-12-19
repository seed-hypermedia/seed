import {describe, expect, it, vi} from 'vitest'

// app-startup-gate imports ./daemon at module level, which references the Vite-only define
// __SEED_P2P_TESTNET_NAME__. Mock the daemon module so the pure toWindowDaemonState mapping can
// be tested in isolation.
vi.mock('../daemon', () => ({
  getDaemonState: () => ({t: 'ready'}),
  subscribeDaemonState: () => () => {},
}))

import {toWindowDaemonState} from '../app-startup-gate'
import type {GoDaemonState} from '../daemon'

describe('toWindowDaemonState', () => {
  const ready: GoDaemonState = {t: 'ready'}
  const startup: GoDaemonState = {t: 'startup'}
  const migrating: GoDaemonState = {t: 'migrating', completed: 3, total: 10}
  const error: GoDaemonState = {t: 'error', message: 'boom'}

  it('passes error through regardless of gate', () => {
    expect(toWindowDaemonState(error, false)).toEqual(error)
    expect(toWindowDaemonState(error, true)).toEqual(error)
  })

  it('passes migrating through when the gate is closed', () => {
    expect(toWindowDaemonState(migrating, false)).toEqual(migrating)
  })

  it('collapses ready to startup when the gate is closed', () => {
    expect(toWindowDaemonState(ready, false)).toEqual({t: 'startup'})
  })

  it('collapses startup to startup when the gate is closed', () => {
    expect(toWindowDaemonState(startup, false)).toEqual({t: 'startup'})
  })

  it('passes ready through unchanged when the gate is open', () => {
    expect(toWindowDaemonState(ready, true)).toEqual(ready)
  })

  it('passes startup through unchanged when the gate is open', () => {
    expect(toWindowDaemonState(startup, true)).toEqual(startup)
  })

  it('passes migrating through unchanged when the gate is open', () => {
    expect(toWindowDaemonState(migrating, true)).toEqual(migrating)
  })
})
