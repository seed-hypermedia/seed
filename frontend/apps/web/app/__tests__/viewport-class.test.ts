import {describe, expect, it} from 'vitest'
import {getViewportClass} from '../viewport-class'

function headers(init: Record<string, string> = {}): Headers {
  return new Headers(init)
}

describe('getViewportClass', () => {
  it('classifies Sec-CH-UA-Mobile ?1 as mobile', () => {
    expect(getViewportClass(headers({'Sec-CH-UA-Mobile': '?1'}))).toBe('mobile')
  })

  it('classifies Sec-CH-UA-Mobile ?0 as desktop', () => {
    expect(getViewportClass(headers({'Sec-CH-UA-Mobile': '?0'}))).toBe('desktop')
  })

  it('falls back to User-Agent: iPhone is mobile', () => {
    expect(getViewportClass(headers({'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'}))).toBe(
      'mobile',
    )
  })

  it('falls back to User-Agent: Android phone (Mobile) is mobile', () => {
    expect(
      getViewportClass(
        headers({'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/ Mobile Safari/537.36'}),
      ),
    ).toBe('mobile')
  })

  it('falls back to User-Agent: Android tablet (no Mobile) is desktop', () => {
    expect(getViewportClass(headers({'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-X810) Safari/537.36'}))).toBe(
      'desktop',
    )
  })

  it('falls back to User-Agent: iPadOS desktop UA is desktop', () => {
    expect(
      getViewportClass(
        headers({'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/ Safari/537.36'}),
      ),
    ).toBe('desktop')
  })

  it('falls back to User-Agent: Windows Phone is mobile', () => {
    expect(
      getViewportClass(headers({'User-Agent': 'Mozilla/5.0 (Windows Phone 10.0; Android 6.0) Safari/537.36'})),
    ).toBe('mobile')
  })

  it('defaults to desktop with no headers', () => {
    expect(getViewportClass(headers())).toBe('desktop')
  })

  it('prefers Sec-CH-UA-Mobile over User-Agent', () => {
    expect(
      getViewportClass(
        headers({'Sec-CH-UA-Mobile': '?1', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Safari/537.36'}),
      ),
    ).toBe('mobile')
  })
})
