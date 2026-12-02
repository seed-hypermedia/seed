import {describe, expect, it} from 'vitest'
import {getDownloadPlatform} from '../download-platform'

function headers(init: Record<string, string> = {}): Headers {
  return new Headers(init)
}

describe('getDownloadPlatform', () => {
  it('classifies Sec-CH-UA-Platform "macOS" as mac', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"macOS"'}))).toEqual({os: 'mac', isArm64: null})
  })

  it('classifies Sec-CH-UA-Platform "Windows" as windows', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"Windows"'}))).toEqual({os: 'windows', isArm64: null})
  })

  it('classifies Sec-CH-UA-Platform "Linux" as linux', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"Linux"'}))).toEqual({os: 'linux', isArm64: null})
  })

  it('falls back to User-Agent: Macintosh → mac', () => {
    expect(
      getDownloadPlatform(headers({'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/537.36'})),
    ).toEqual({os: 'mac', isArm64: null})
  })

  it('falls back to User-Agent: Windows → windows', () => {
    expect(
      getDownloadPlatform(headers({'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Safari/537.36'})),
    ).toEqual({os: 'windows', isArm64: null})
  })

  it('falls back to User-Agent: Linux → linux', () => {
    expect(getDownloadPlatform(headers({'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Safari/537.36'}))).toEqual({
      os: 'linux',
      isArm64: null,
    })
  })

  it('returns undefined os for iPhone User-Agent', () => {
    expect(
      getDownloadPlatform(headers({'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'})),
    ).toEqual({os: undefined, isArm64: null})
  })

  it('returns undefined os for Android User-Agent', () => {
    expect(
      getDownloadPlatform(headers({'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Mobile Safari/537.36'})),
    ).toEqual({os: undefined, isArm64: null})
  })

  it('classifies Sec-CH-UA-Arch "arm" as isArm64 true', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"macOS"', 'Sec-CH-UA-Arch': '"arm"'}))).toEqual({
      os: 'mac',
      isArm64: true,
    })
  })

  it('classifies Sec-CH-UA-Arch "x86" as isArm64 false', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"Windows"', 'Sec-CH-UA-Arch': '"x86"'}))).toEqual({
      os: 'windows',
      isArm64: false,
    })
  })

  it('returns null arch when Sec-CH-UA-Arch is absent', () => {
    expect(getDownloadPlatform(headers({'Sec-CH-UA-Platform': '"Linux"'}))).toEqual({os: 'linux', isArm64: null})
  })

  it('defaults to undefined os and null arch with no headers', () => {
    expect(getDownloadPlatform(headers())).toEqual({os: undefined, isArm64: null})
  })
})
