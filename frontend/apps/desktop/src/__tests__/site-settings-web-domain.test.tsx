import {hmId} from '@shm/shared'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mockState = vi.hoisted(() => ({
  siteUrl: undefined as string | undefined,
  role: 'owner' as string | undefined,
  isPrivate: false,
  loggedIn: true,
  domainStatus: undefined as string | undefined,
  pendingDomains: [] as Array<{id?: string; siteUid: string; hostname: string; status?: string}>,
  logout: vi.fn(),
  cancelDomain: vi.fn(),
  cancelError: null as Error | null,
  openPublish: vi.fn(),
  publishDialogMounts: 0,
}))

// Stands in for the open publish dialog, whose step state is lost if React remounts it.
function PublishDialogStub() {
  React.useEffect(() => {
    mockState.publishDialogMounts += 1
  }, [])
  return null
}

vi.mock('@/components/publish-site', () => ({
  usePublishSite: () => ({open: mockState.openPublish, content: <PublishDialogStub />}),
}))

vi.mock('@/models/access-control', () => ({
  useSelectedAccountCapability: () => (mockState.role ? {role: mockState.role} : null),
}))

vi.mock('@/models/gateway-settings', () => ({
  useGatewayUrl: () => ({data: 'https://hyper.media'}),
}))

vi.mock('@/components/hosted-site-settings', () => ({HostedSiteSettings: () => null}))

vi.mock('@/models/host', () => ({
  useHostSession: () => ({
    loggedIn: mockState.loggedIn,
    isSessionLoaded: true,
    hostInfo: {data: {hostDomain: 'hyper.media'}},
    pendingDomains: mockState.pendingDomains,
    email: 'alice@example.com',
    logout: mockState.logout,
    cancelPendingDomain: {mutate: mockState.cancelDomain, isLoading: false, error: mockState.cancelError},
    sites: {
      data: [
        {
          url: 'https://myspace.hyper.media',
          activeConfig: {registeredAccountUid: 'z6MkTestAccount'},
          domainDetails: [{hostname: 'example.com', status: mockState.domainStatus}],
        },
      ],
    },
  }),
}))

vi.mock('@/open-url', () => ({
  useOpenUrl: () => vi.fn(),
}))

vi.mock('@shm/shared/models/entity', () => ({
  useResource: () => ({
    isInitialLoading: false,
    data: {type: 'document', document: {metadata: {name: 'My Space'}}},
  }),
  useAccount: () => ({
    isInitialLoading: false,
    data: {
      id: {uid: 'z6MkTestAccount'},
      isPrivate: mockState.isPrivate,
      metadata: {name: 'My Space', siteUrl: mockState.siteUrl},
    },
  }),
}))

import {WebDomainSettings} from '../components/site-settings-web-domain'

const siteId = hmId('z6MkTestAccount')
let root: Root
let container: HTMLDivElement

function render() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(<WebDomainSettings siteId={siteId} />)
  })
}

function click(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.includes(label),
  )
  expect(button, `button "${label}"`).toBeDefined()
  act(() => {
    button!.click()
  })
}

describe('WebDomainSettings', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    mockState.siteUrl = undefined
    mockState.role = 'owner'
    mockState.isPrivate = false
    mockState.loggedIn = true
    mockState.domainStatus = 'Active'
    mockState.pendingDomains = []
    mockState.cancelError = null
    mockState.logout.mockReset()
    mockState.cancelDomain.mockReset()
    mockState.openPublish.mockReset()
    mockState.publishDialogMounts = 0
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('offers a free address or an own domain to a space that has no address', () => {
    render()

    expect(container.textContent).not.toContain('Change Address')
    click('Get hyper.media URL')
    expect(mockState.openPublish).toHaveBeenLastCalledWith({id: siteId, step: 'seed-host-subdomain'})
    click('Connect domain')
    expect(mockState.openPublish).toHaveBeenLastCalledWith({id: siteId, step: 'custom-domain'})
  })

  it('keeps the publish dialog mounted when publishing sets the site URL', () => {
    render()
    expect(mockState.publishDialogMounts).toBe(1)

    mockState.siteUrl = 'https://myspace.hyper.media'
    act(() => {
      root.render(<WebDomainSettings siteId={siteId} />)
    })

    expect(container.textContent).toContain('myspace.hyper.media')
    expect(mockState.publishDialogMounts).toBe(1)
  })

  it('explains private hosting without promising public access', () => {
    mockState.isPrivate = true
    render()
    expect(container.textContent).toContain('space stays private')
    click('Get hyper.media URL')
  })

  it('changes the address of a published space, but never removes it', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()

    expect(container.textContent).toContain('myspace.hyper.media')
    expect(container.textContent).not.toContain('Get hyper.media URL')
    expect(container.textContent).not.toContain('Disconnect')
    click('Change Address')
    expect(mockState.openPublish).toHaveBeenCalledWith({id: siteId})
  })

  it('offers a custom domain only for a space on the free subdomain', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()
    click('Connect your own domain')
    expect(mockState.openPublish).toHaveBeenCalledWith({id: siteId, step: 'seed-host-custom-domain'})
    act(() => {
      root.unmount()
    })
    container.remove()

    mockState.siteUrl = 'https://example.com'
    render()
    expect(container.textContent).not.toContain('Connect your own domain')
    expect(container.textContent).toContain('Change Address')
  })

  it('offers a custom domain for a free address before signing in to hosting', () => {
    mockState.loggedIn = false
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()

    expect(container.textContent).toContain('Hypermedia domain')
    expect(container.textContent).toContain('Connect your own domain')
  })

  it('says a custom domain is connected only when the hosting service reports it active', () => {
    mockState.siteUrl = 'https://example.com'
    render()
    expect(container.textContent).toContain('Connected')

    mockState.domainStatus = 'Error'
    act(() => {
      root.render(<WebDomainSettings siteId={siteId} />)
    })
    expect(container.textContent).toContain('Custom domain')
    expect(container.textContent).not.toContain('Connected')
  })

  it('shows the DNS steps of a domain that is still being set up', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    mockState.pendingDomains = [{siteUid: 'z6MkTestAccount', hostname: 'example.com', status: 'waiting-dns'}]
    render()

    expect(container.textContent).toContain('Not connected')
    expect(container.textContent).toContain('At your DNS provider')
    expect(container.textContent).not.toContain('Connect your own domain')
  })

  it('cancels a domain setup and says when that failed', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    mockState.pendingDomains = [{id: 'd1', siteUid: 'z6MkTestAccount', hostname: 'example.com', status: 'waiting-dns'}]
    mockState.cancelError = new Error('Hosting request failed (500)')
    render()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Hosting request failed (500)')
    click('Cancel Domain Setup')
    expect(mockState.cancelDomain).toHaveBeenCalledWith('d1')
  })

  it('can still cancel a domain setup of a space whose Profile names no address', () => {
    mockState.pendingDomains = [{id: 'd1', siteUid: 'z6MkTestAccount', hostname: 'example.com', status: 'waiting-dns'}]
    render()
    expect(container.textContent).toContain('Get hyper.media URL')
    click('Cancel Domain Setup')
    expect(mockState.cancelDomain).toHaveBeenCalledWith('d1')
  })

  it('logs out of hosting, but not while a domain is being set up', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()
    expect(container.textContent).toContain('Seed Hosting: alice@example.com')
    click('Log out of Hosting')
    expect(mockState.logout).toHaveBeenCalledOnce()

    mockState.pendingDomains = [{id: 'd1', siteUid: 'z6MkOtherSpace', hostname: 'example.com', status: 'waiting-dns'}]
    act(() => {
      root.render(<WebDomainSettings siteId={siteId} />)
    })
    const logout = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Log out of Hosting')
    expect(logout!.disabled).toBe(true)
    expect(container.textContent).toContain('first finish or cancel the setup of example.com')
  })

  it.each(['writer', undefined])('shows no actions to non-owners (%s)', (role) => {
    mockState.role = role
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()

    expect(container.querySelectorAll('button')).toHaveLength(0)
  })
})
