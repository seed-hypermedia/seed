import {expect, it, vi} from 'vitest'
import {executePublication} from './publication'

it('does not publish when durable intent cannot be saved', async () => {
  const publish = vi.fn()
  const result = await executePublication({
    profile: 'durable-follow-up',
    prepare: async () => {
      throw new Error('disk full')
    },
    publish,
    release: vi.fn(),
  })
  expect(result).toMatchObject({status: 'not-published', error: new Error('disk full')})
  expect(publish).not.toHaveBeenCalled()
})

it.each([false, true])('retains the child receipt with maintenance failure=%s', async (fail) => {
  const calls: string[] = []
  const receipt = {version: 'signed-child-version'}
  const result = await executePublication({
    profile: 'durable-follow-up',
    prepare: async () => {
      calls.push('persist')
      return ['job']
    },
    publish: async () => {
      calls.push('publish')
      return receipt
    },
    release: async () => {
      calls.push('release')
      if (fail) throw new Error('storage unavailable')
    },
  })
  expect(calls).toEqual(['persist', 'publish', 'release'])
  expect(result).toMatchObject({
    status: 'published',
    receipt,
    maintenance: {status: fail ? 'needs-attention' : 'pending', jobIds: ['job']},
  })
})

it('prepares strict submissions without claiming verified parent visibility', async () => {
  const calls: string[] = []
  const result = await executePublication({
    profile: 'strict',
    prepare: async () => {
      calls.push('prepare')
    },
    publish: async () => {
      calls.push('submit')
      return 'receipt'
    },
  })
  expect(calls).toEqual(['prepare', 'submit'])
  expect(result).toMatchObject({status: 'published', receipt: 'receipt', maintenance: {status: 'submitted'}})
})

it('retains held jobs when submission is unconfirmed instead of reporting rejection', async () => {
  const release = vi.fn()
  const result = await executePublication({
    profile: 'durable-follow-up',
    prepare: async () => ['job'],
    publish: async () => {
      throw new Error('response lost')
    },
    release,
  })
  expect(result).toMatchObject({status: 'unconfirmed', jobIds: ['job'], error: new Error('response lost')})
  expect(release).not.toHaveBeenCalled()
})
