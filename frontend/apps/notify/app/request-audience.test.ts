import {describe, expect, it} from 'vitest'
import {createRequestAudience, WRONG_AUDIENCE} from './request-audience'

describe('request audience', () => {
  const service = createRequestAudience({ownServiceUrl: 'https://hyper.media/hm/api/notify/'})

  it('accepts a request signed for this service', () => {
    expect(service.check('https://hyper.media')).toEqual({bound: true})
    expect(service.check('https://HYPER.media')).toEqual({bound: true})
  })

  it('refuses a request signed for another service: a site cannot pass on what an app sent it', () => {
    for (const audience of ['https://evil.example', 'http://hyper.media', 'https://hyper.media.evil.example', 7]) {
      expect(() => service.check(audience)).toThrowError(
        expect.objectContaining({status: 403, code: WRONG_AUDIENCE}) as never,
      )
    }
  })

  it('serves an app older than the field, but not as a request bound to this service', () => {
    expect(service.check(undefined)).toEqual({bound: false})
  })

  it('knows the retired hosted hostnames as the hosted service', () => {
    const retired = createRequestAudience({ownServiceUrl: 'https://notify.seed.hyper.media'})
    expect(retired.check('https://hyper.media')).toEqual({bound: true})
  })

  it('cannot check when it was not told its own address', () => {
    expect(createRequestAudience({ownServiceUrl: ''}).check('https://anything.example')).toEqual({bound: true})
  })
})
