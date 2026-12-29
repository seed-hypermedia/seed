import {describe, expect, it, vi} from 'vitest'
import {
  fetchSiteNotifyInfo,
  fetchSiteNotifyServiceUrl,
  privateSpaceNotifyGap,
  privateSpaceNotifyGapMessage,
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

  it('reads the peer of a site along with its service', async () => {
    expect(
      await fetchSiteNotifyInfo(
        'https://team.example',
        respond(200, {notifyServiceUrl: 'https://team.example/hm/api/notify', peerId: '12D3Team'}),
      ),
    ).toEqual({notifyServiceUrl: 'https://team.example/hm/api/notify', peerId: '12D3Team'})
    expect(await fetchSiteNotifyInfo('https://bare.example', respond(200, {}))).toEqual({
      notifyServiceUrl: null,
      peerId: null,
    })
  })

  describe('a private space that gets no notifications', () => {
    const siteUrl = 'https://team.example'
    const site = {notifyServiceUrl: 'https://team.example/hm/api/notify', peerId: '12D3Team'}

    it('is covered when the service reads the private content of the space\u2019s own server', () => {
      expect(
        privateSpaceNotifyGap({isPrivate: true, siteUrl, site, service: {privateContentPeerId: '12D3Team'}}),
      ).toBeNull()
    })

    it('is not covered by a service that reads another server, none, or predates the field', () => {
      for (const service of [{privateContentPeerId: '12D3Hosted'}, {privateContentPeerId: null}, {}]) {
        expect(privateSpaceNotifyGap({isPrivate: true, siteUrl, site, service})).toBe('not-covered')
      }
      // A site that does not say who its server is cannot be matched to any service.
      expect(
        privateSpaceNotifyGap({
          isPrivate: true,
          siteUrl,
          site: {notifyServiceUrl: null, peerId: null},
          service: {privateContentPeerId: '12D3Team'},
        }),
      ).toBe('not-covered')
    })

    it('names a space without a server, and a server or service that did not answer', () => {
      expect(privateSpaceNotifyGap({isPrivate: true, siteUrl: '', site: undefined, service: undefined})).toBe('no-site')
      expect(privateSpaceNotifyGap({isPrivate: true, siteUrl, site: null, service: undefined})).toBe('site-unreachable')
      expect(privateSpaceNotifyGap({isPrivate: true, siteUrl, site, service: null})).toBe('service-unreachable')
    })

    it('says nothing while it does not know, and nothing about a space that is not private', () => {
      expect(privateSpaceNotifyGap({isPrivate: true, siteUrl, site: undefined, service: undefined})).toBeNull()
      expect(privateSpaceNotifyGap({isPrivate: true, siteUrl, site, service: undefined})).toBeNull()
      expect(privateSpaceNotifyGap({isPrivate: false, siteUrl: '', site: null, service: null})).toBeNull()
      expect(privateSpaceNotifyGap({isPrivate: undefined, siteUrl, site, service: {}})).toBeNull()
    })

    it('names the server in the message', () => {
      expect(privateSpaceNotifyGapMessage('not-covered', siteUrl).description).toContain('team.example')
      expect(privateSpaceNotifyGapMessage('not-covered', 'not a url').description).toContain('its server does not')
    })
  })
})
