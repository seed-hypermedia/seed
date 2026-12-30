import {describe, expect, it, vi} from 'vitest'
import {
  fetchSiteNotifyServiceUrl,
  spaceNotifyService,
  spaceWithoutNotificationsMessage,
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

  it('gives a space the service its own site names, and none when the site names none', () => {
    const defaultServiceUrl = 'https://hyper.media/hm/api/notify'
    const siteUrl = 'https://team.example'
    expect(
      spaceNotifyService({siteUrl, siteNotifyServiceUrl: 'https://team.example/hm/api/notify', defaultServiceUrl}),
    ).toEqual({kind: 'own', url: 'https://team.example/hm/api/notify'})
    expect(
      spaceNotifyService({siteUrl, siteNotifyServiceUrl: 'https://hyper.media/hm/api/notify/', defaultServiceUrl}),
    ).toEqual({kind: 'default'})
    // The default service is not a fallback for a site that runs no notify service.
    expect(spaceNotifyService({siteUrl, siteNotifyServiceUrl: null, defaultServiceUrl})).toEqual({kind: 'none'})
    // Not known yet, or the site could not be asked.
    expect(spaceNotifyService({siteUrl, siteNotifyServiceUrl: undefined, defaultServiceUrl})).toEqual({kind: 'default'})
    // A space without a site has no server of its own.
    expect(spaceNotifyService({siteUrl: null, siteNotifyServiceUrl: null, defaultServiceUrl})).toEqual({
      kind: 'default',
    })
  })

  it('uses the site service on a site and the sign-in service on a gateway', () => {
    const urls = {
      siteNotifyServiceUrl: 'https://team.example/hm/api/notify',
      signInNotifyServiceUrl: 'https://hyper.media/hm/api/notify',
    }
    expect(webNotifyService({isGateway: false, ...urls})).toBe('https://team.example/hm/api/notify')
    expect(webNotifyService({isGateway: true, ...urls})).toBe('https://hyper.media/hm/api/notify')
    // A site that names no service has none: the sign-in service does not fill in.
    expect(webNotifyService({isGateway: false, ...urls, siteNotifyServiceUrl: undefined})).toBeNull()
    expect(webNotifyService({isGateway: true, ...urls, signInNotifyServiceUrl: null})).toBe(
      'https://team.example/hm/api/notify',
    )
  })

  it('says why a space gets no notifications, naming its server', () => {
    const privateSpace = spaceWithoutNotificationsMessage({siteUrl: 'https://team.example', isPrivate: true})
    expect(privateSpace.title).toBe('No notifications for this space')
    expect(privateSpace.description).toContain('team.example, does not run a notification service for it')
    expect(spaceWithoutNotificationsMessage({siteUrl: 'not a url', isPrivate: true}).description).toContain(
      'its server does not',
    )
    expect(spaceWithoutNotificationsMessage({siteUrl: null, isPrivate: true}).description).toContain('has no server')
    const publicSpace = spaceWithoutNotificationsMessage({siteUrl: 'https://team.example', isPrivate: false})
    expect(publicSpace.description).toContain('The server of this space, team.example, does not run')
    expect(publicSpace.description).not.toContain('private')
  })
})
