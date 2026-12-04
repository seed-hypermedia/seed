// @vitest-environment jsdom
import {renderToStaticMarkup} from 'react-dom/server'
import {describe, expect, it} from 'vitest'
import {MediaHintProvider, useMedia} from '../use-media'

function MediaProbe() {
  const media = useMedia()
  return <span data-xs={String(media.xs)} data-gt-lg={String(media.gtLg)} />
}

describe('MediaHintProvider', () => {
  it('seeds useMedia with the mobile viewport class on the server render', () => {
    const html = renderToStaticMarkup(
      <MediaHintProvider viewport="mobile">
        <MediaProbe />
      </MediaHintProvider>,
    )
    expect(html).toContain('data-xs="true"')
    expect(html).toContain('data-gt-lg="false"')
  })

  it('seeds useMedia with the desktop viewport class on the server render', () => {
    const html = renderToStaticMarkup(
      <MediaHintProvider viewport="desktop">
        <MediaProbe />
      </MediaHintProvider>,
    )
    expect(html).toContain('data-xs="false"')
    expect(html).toContain('data-gt-lg="true"')
  })

  it('falls back to all-false when no provider is mounted', () => {
    const html = renderToStaticMarkup(<MediaProbe />)
    expect(html).toContain('data-xs="false"')
    expect(html).toContain('data-gt-lg="false"')
  })
})
