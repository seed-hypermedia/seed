import {renderToStaticMarkup} from 'react-dom/server'
import {describe, expect, it} from 'vitest'
import {NotificationPageEmptyState} from '../notifications-page'

describe('NotificationPageEmptyState', () => {
  it('matches the shared comments empty state markup', () => {
    const markup = renderToStaticMarkup(
      <NotificationPageEmptyState title="No notifications yet" description="Mentions and replies will appear here." />,
    )

    expect(markup).toContain('bg-brand-11 text-brand-2 flex size-12 items-center justify-center rounded-full')
    expect(markup).toContain('<h3 class="text-base font-semibold">No notifications yet</h3>')
    expect(markup).toContain('<p class="text-sm leading-5">Mentions and replies will appear here.</p>')
    expect(markup).not.toContain('bg-muted')
  })
})
