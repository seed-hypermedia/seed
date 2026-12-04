import {describe, expect, test} from 'bun:test'
import {decode} from '../cbor'
import {createAgentEnvelope, createChangeOps, principalToString, signerFromKeyPair} from '../index'

// Exact hands sources `time.epochAtZero + performanceNow()`, which is fractional.
const FRACTIONAL_NOW = 1_700_000_000_123.75
const signer = signerFromKeyPair(new Uint8Array(32).fill(7))

describe('explicit clocks accept Exact time values', () => {
  test('change timestamps truncate fractional milliseconds instead of throwing', () => {
    const {ts} = createChangeOps({ops: [], timestampMs: FRACTIONAL_NOW})
    expect(ts).toBe(1_700_000_000_123n)
  })
  test('agents envelopes carry an integer ts, as RN Date.now() does', async () => {
    const {bytes} = await createAgentEnvelope({
      signer,
      accountUid: principalToString(signer.principal),
      action: {_: 'ListAgents'},
      timestampMs: FRACTIONAL_NOW,
    })
    expect(decode<any>(bytes).action.ts).toBe(1_700_000_000_123)
  })
  test('non-finite clocks are refused', () => {
    expect(() => createChangeOps({ops: [], timestampMs: Number.NaN})).toThrow('timestamp')
  })
})
