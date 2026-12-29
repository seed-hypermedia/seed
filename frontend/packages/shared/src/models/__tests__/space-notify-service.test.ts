import {describe, expect, it, vi} from 'vitest'
import {
  fetchSiteNotifyServiceUrl,
  privateSpaceNotCoveredMessage,
  spaceOwnNotifyService,
  webNotifyService,
} from '../space-notify-service'

const respond = (status: number, body: unknown) =>
  vi.fn(async () => ({status, json: async () => body}) as Response) as unknown as typeof fetch

describe('space notify service', () => {
  it('reads the service a site advertises', async () => {
    const fetchImpl = respond(200, {notifyServiceUrl: 'https://team.example/hm/api/notify/'})
    expect(await fetchSiteNotifyServiceUrl('https://team.example/', fetchImpl)).toBe(
      'https://team.example/hm/api/notify',
    )
    expect(fetchImpl).toHaveBeenCalledWith('https://team.example/hm/api/config', {})
    expect(
      await fetchSiteNotifyServiceUrl('https://old.example', respond(200, {notifyServiceHost: 'https://n.example'})),
    ).toBe('https://n.example')
    expect(await fetchSiteNotifyServiceUrl('https://none.example', respond(200, {notifyServiceUrl: null}))).toBeNull()
    await expect(fetchSiteNotifyServiceUrl('https://down.example', respond(502, {}))).rejects.toThrow('502')
  })

  it('treats a space as its own service only when the site names a different one', () => {
    const defaultServiceUrl = 'https://hyper.media/hm/api/notify'
    expect(spaceOwnNotifyService({siteNotifyServiceUrl: 'https://team.example/hm/api/notify', defaultServiceUrl})).toBe(
      'https://team.example/hm/api/notify',
    )
    expect(
      spaceOwnNotifyService({siteNotifyServiceUrl: 'https://hyper.media/hm/api/notify/', defaultServiceUrl}),
    ).toBeNull()
    expect(spaceOwnNotifyService({siteNotifyServiceUrl: null, defaultServiceUrl})).toBeNull()
  })

  it('uses the site service on a site and the sign-in service on a gateway', () => {
    const urls = {
      siteNotifyServiceUrl: 'https://team.example/hm/api/notify',
      signInNotifyServiceUrl: 'https://hyper.media/hm/api/notify',
    }
    expect(webNotifyService({isGateway: false, ...urls})).toBe('https://team.example/hm/api/notify')
    expect(webNotifyService({isGateway: true, ...urls})).toBe('https://hyper.media/hm/api/notify')
    expect(webNotifyService({isGateway: false, ...urls, siteNotifyServiceUrl: undefined})).toBe(
      'https://hyper.media/hm/api/notify',
    )
    expect(webNotifyService({isGateway: true, ...urls, signInNotifyServiceUrl: null})).toBe(
      'https://team.example/hm/api/notify',
    )
  })

  it('says why a private space gets no notifications, naming its server', () => {
    const withServer = privateSpaceNotCoveredMessage('https://team.example')
    expect(withServer.title).toBe('No notifications for this space')
    expect(withServer.description).toContain('team.example, does not run a notification service')
    expect(privateSpaceNotCoveredMessage('not a url').description).toContain('its server does not')
    expect(privateSpaceNotCoveredMessage(null).description).toContain('has no server')
  })
})
