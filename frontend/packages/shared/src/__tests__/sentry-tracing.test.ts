import {describe, expect, it} from 'vitest'
import {seedBrowserTracePropagationTargets} from '../sentry-tracing'

function matchesTracePropagationTarget(url: string) {
  return seedBrowserTracePropagationTargets.some((target) => {
    if (typeof target === 'string') return url.includes(target)
    return target.test(url)
  })
}

describe('seedBrowserTracePropagationTargets', () => {
  it('matches public hyper.media web origins', () => {
    expect(matchesTracePropagationTarget('https://hyper.media')).toBe(true)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/download')).toBe(true)
    expect(matchesTracePropagationTarget('https://seed.hyper.media/resources/self-host-seed')).toBe(true)
    expect(matchesTracePropagationTarget('https://mysite.hyper.media/hm/example')).toBe(true)
  })

  it('does not match service or loopback origins that do not consume browser trace headers', () => {
    expect(matchesTracePropagationTarget('https://host.seed.hyper.media/api/info')).toBe(false)
    expect(matchesTracePropagationTarget('https://host-dev.seed.hyper.media/api/info')).toBe(false)
    expect(matchesTracePropagationTarget('https://ln.seed.hyper.media')).toBe(false)
    expect(matchesTracePropagationTarget('https://notify.seed.hyper.media')).toBe(false)
    expect(matchesTracePropagationTarget('http://localhost:56001/ipfs/file-upload')).toBe(false)
    expect(matchesTracePropagationTarget('http://127.0.0.1:56001/ipfs/file-upload')).toBe(false)
  })

  it('does not match the services a site serves under its own origin', () => {
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/apps/message')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/apps')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/agents/message')).toBe(false)
    expect(matchesTracePropagationTarget('https://mysite.hyper.media/hm/api/apps/health')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/notify/notification-inbox')).toBe(false)
    // Notify's legacy leaves, which web sign-in sessions call (they hold the notify origin only).
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/notifications')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/public-subscribe')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/email-notif-token?token=x')).toBe(false)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/notificationsx')).toBe(true)
    // The site's own API, and paths that merely start the same way, still match.
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/config')).toBe(true)
    expect(matchesTracePropagationTarget('https://hyper.media/hm/api/appstore')).toBe(true)
  })

  it('does not match lookalike domains', () => {
    expect(matchesTracePropagationTarget('https://hyper.media.evil.example')).toBe(false)
    expect(matchesTracePropagationTarget('https://seed.hyper.media.evil.example')).toBe(false)
  })
})
