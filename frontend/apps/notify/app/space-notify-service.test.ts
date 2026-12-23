import {describe, expect, it, vi} from 'vitest'
import {createSpaceNotifyServiceResolver} from './space-notify-service'

const config = (body: unknown, ok = true) =>
  vi.fn(async () => ({ok, json: async () => body}) as Response) as unknown as typeof fetch

describe('space notify service', () => {
  const hosted = 'https://hyper.media'

  it('steps back for a space whose site advertises its own notify service', async () => {
    const fetchImpl = config({notifyServiceUrl: 'https://team.example/hm/api/notify'})
    const resolver = createSpaceNotifyServiceResolver({ownOrigin: hosted, fetch: fetchImpl})
    expect(await resolver.belongsToAnotherService('https://team.example/')).toBe(true)
    expect(fetchImpl).toHaveBeenCalledWith('https://team.example/hm/api/config', expect.anything())
  })

  it('keeps notifying for a site that advertises this service, nothing, or cannot be asked', async () => {
    for (const fetchImpl of [
      config({notifyServiceUrl: 'https://hyper.media/hm/api/notify'}),
      config({notifyServiceUrl: 'https://notify.seed.hyper.media'}),
      config({notifyServiceUrl: null}),
      config({}, false),
      vi.fn(async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    ]) {
      const resolver = createSpaceNotifyServiceResolver({ownOrigin: hosted, fetch: fetchImpl})
      expect(await resolver.belongsToAnotherService('https://team.example')).toBe(false)
    }
  })

  it('never steps back for a space without a site, or when it does not know its own origin', async () => {
    const fetchImpl = config({notifyServiceUrl: 'https://team.example/hm/api/notify'})
    expect(
      await createSpaceNotifyServiceResolver({ownOrigin: hosted, fetch: fetchImpl}).belongsToAnotherService(null),
    ).toBe(false)
    expect(
      await createSpaceNotifyServiceResolver({ownOrigin: null, fetch: fetchImpl}).belongsToAnotherService(
        'https://team.example',
      ),
    ).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('asks a site once per ten minutes', async () => {
    let now = 1_000
    const fetchImpl = config({notifyServiceUrl: 'https://team.example/hm/api/notify'})
    const resolver = createSpaceNotifyServiceResolver({ownOrigin: hosted, fetch: fetchImpl, now: () => now})
    await resolver.belongsToAnotherService('https://team.example')
    await resolver.belongsToAnotherService('https://team.example/')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    now += 11 * 60 * 1000
    await resolver.belongsToAnotherService('https://team.example')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})
