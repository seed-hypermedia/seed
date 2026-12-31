import {encode as cborEncode} from '@ipld/dag-cbor'
import {PRIVATE_SPACE_NOT_COVERED} from '@shm/shared/models/notification-service'
import {describe, expect, it} from 'vitest'
import {APIError, cborApiAction} from './server-api'
import {createSpaceCoverage} from './space-coverage'

function setup(answer: (space: string) => boolean) {
  const state = {now: 1_000, token: true, answer, asked: [] as string[]}
  const coverage = createSpaceCoverage({
    readsClosedContent: () => state.token,
    checkPrivateAccess: async (space) => {
      state.asked.push(space)
      return state.answer(space)
    },
    now: () => state.now,
  })
  return {state, coverage}
}

describe('space coverage', () => {
  it('answers what the daemon answers, and remembers it for a short while', async () => {
    const {state, coverage} = setup((space) => space === 'served')
    expect(await coverage.coversPrivateSpace('served')).toBe(true)
    expect(await coverage.coversPrivateSpace('elsewhere')).toBe(false)
    state.now = 20_000
    expect(await coverage.coversPrivateSpace('served')).toBe(true)
    expect(state.asked).toEqual(['served', 'elsewhere'])

    // The answer is asked for again once it is old, so a space that moves away stops being covered.
    state.answer = () => false
    state.now = 60_000
    expect(await coverage.coversPrivateSpace('served')).toBe(false)
  })

  it('covers nothing without the site service token, and does not ask', async () => {
    const {state, coverage} = setup(() => true)
    state.token = false
    expect(await coverage.coversPrivateSpace('space')).toBe(false)
    expect(state.asked).toEqual([])
  })

  it('lets a request about a covered space through', async () => {
    const {coverage} = setup(() => true)
    await expect(coverage.requireCoverage('space')).resolves.toBeUndefined()
  })

  it('fails a request about a private space it does not cover, with the code clients look for', async () => {
    const {coverage} = setup(() => false)
    const error = await coverage.requireCoverage('space').catch((e) => e)
    expect(error).toBeInstanceOf(APIError)
    expect(error.status).toBe(409)
    expect(error.code).toBe(PRIVATE_SPACE_NOT_COVERED)
  })

  it('does not say "not covered" when the daemon could not be asked', async () => {
    const {coverage} = setup(() => {
      throw new Error('daemon down')
    })
    const error = await coverage.requireCoverage('space').catch((e) => e)
    expect(error.status).toBe(503)
    expect(error.code).toBeUndefined()
  })

  it('reaches the client as a status and a code beside the message', async () => {
    const {coverage} = setup(() => false)
    const handler = cborApiAction(async () => coverage.requireCoverage('space'))
    const response = await handler(
      new Request('https://team.example/hm/api/notify/notifications', {method: 'POST', body: cborEncode({})}),
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({code: PRIVATE_SPACE_NOT_COVERED})
  })
})
