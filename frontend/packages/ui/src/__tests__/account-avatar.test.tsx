// @vitest-environment jsdom
import {hmId} from '@shm/shared'
import {queryClient} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import React from 'react'
import {createRoot} from 'react-dom/client'
import {renderToStaticMarkup} from 'react-dom/server'
import {act} from 'react-dom/test-utils'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {AccountAvatar} from '../account-avatar'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@shm/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shm/shared')>()),
  useRouteLink: (route: {key: string; id: {uid: string}; accountUid?: string}) => ({
    href: `/${route.key}/${route.id.uid}/${route.accountUid || ''}`,
  }),
}))

vi.mock('../hm-icon', () => ({HMIcon: ({name}: {name?: string}) => <span data-avatar>{name}</span>}))
vi.mock('../hover-card', () => ({
  HoverCard: ({children}: {children: React.ReactNode}) => <>{children}</>,
  HoverCardTrigger: ({children}: {children: React.ReactNode}) => <>{children}</>,
  HoverCardContent: ({
    children,
    collisionPadding,
    className,
  }: {
    children: React.ReactNode
    collisionPadding?: number
    className?: string
  }) => (
    <aside data-collision-padding={collisionPadding} className={className}>
      {children}
    </aside>
  ),
}))

describe('AccountAvatar', () => {
  it('links the avatar and hover-card action to the global profile', () => {
    const html = renderToStaticMarkup(<AccountAvatar id={hmId('alice')} name="Alice" />)

    expect(html).toContain('aria-label="Open Alice profile"')
    expect(html.match(/href="\/profile\/alice\/"/g)).toHaveLength(2)
    expect(html).toContain('View profile')
  })

  it('uses the current site profile and an abbreviated id fallback', () => {
    const html = renderToStaticMarkup(<AccountAvatar id={hmId('z6Mkalice')} siteUid="team" />)

    expect(html).toContain('href="/site-profile/team/z6Mkalice"')
    expect(html).toContain('Open 6Mkalice profile')
  })

  it('keeps the hover card inside narrow viewport edges', () => {
    const html = renderToStaticMarkup(<AccountAvatar id={hmId('alice')} name="Alice" />)

    expect(html).toContain('data-collision-padding="12"')
    expect(html).toContain('max-w-[calc(100vw-1.5rem)]')
  })

  describe('with the account cache', () => {
    let container: HTMLDivElement | null = null

    afterEach(() => {
      container?.remove()
      container = null
      queryClient.clear()
    })

    function render(element: React.ReactElement) {
      container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      act(() => root.render(element))
      return root
    }

    it('prefers the cached profile over the name it was given', () => {
      queryClient.setQueryData([queryKeys.ACCOUNT, 'alice'], {id: hmId('alice'), metadata: {name: 'Alice Cached'}})

      render(<AccountAvatar id={hmId('alice')} name="Listing Alice" />)

      expect(container?.querySelector('[aria-label="Open Alice Cached profile"]')).not.toBeNull()
    })

    it('uses the given name until the cache learns the account, then follows the cache', () => {
      render(<AccountAvatar id={hmId('alice')} name="Listing Alice" />)
      expect(container?.querySelector('[aria-label="Open Listing Alice profile"]')).not.toBeNull()

      act(() => {
        queryClient.setQueryData([queryKeys.ACCOUNT, 'alice'], {id: hmId('alice'), metadata: {name: 'Renamed'}})
      })

      expect(container?.querySelector('[aria-label="Open Renamed profile"]')).not.toBeNull()
    })

    it('goes back to the given name while the cached account is invalidated', () => {
      queryClient.setQueryData([queryKeys.ACCOUNT, 'alice'], {id: hmId('alice'), metadata: {name: 'Before'}})
      render(<AccountAvatar id={hmId('alice')} name="Fresh From List" />)
      expect(container?.querySelector('[aria-label="Open Before profile"]')).not.toBeNull()

      act(() => {
        void queryClient.invalidateQueries([queryKeys.ACCOUNT, 'alice'])
      })

      expect(container?.querySelector('[aria-label="Open Fresh From List profile"]')).not.toBeNull()
    })

    it('never requests an account it was not given', () => {
      render(<AccountAvatar id={hmId('nobody')} />)

      expect(queryClient.getQueryState([queryKeys.ACCOUNT, 'nobody'])?.fetchStatus).not.toBe('fetching')
      expect(queryClient.getQueryData([queryKeys.ACCOUNT, 'nobody'])).toBeUndefined()
    })
  })
})
