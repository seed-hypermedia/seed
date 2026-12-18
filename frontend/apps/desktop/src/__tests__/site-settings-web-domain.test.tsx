import {hmId} from '@shm/shared'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mockState = vi.hoisted(() => ({
  siteUrl: undefined as string | undefined,
  role: 'owner' as string | undefined,
  isPrivate: false,
  pendingDomains: [] as Array<{siteUid: string; hostname: string}>,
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
    loggedIn: true,
    pendingDomains: mockState.pendingDomains,
    sites: {data: [{url: 'https://myspace.hyper.media', activeConfig: {registeredAccountUid: 'z6MkTestAccount'}}]},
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
    mockState.pendingDomains = []
    mockState.openPublish.mockReset()
    mockState.publishDialogMounts = 0
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('offers to publish a space that has no web domain', () => {
    render()

    expect(container.textContent).not.toContain('Change Web Address')
    click('Publish to Web Domain')
    expect(mockState.openPublish).toHaveBeenCalledWith({id: siteId})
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
    click('Publish to Web Domain')
  })

  it('changes the domain of a published space', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()

    expect(container.textContent).toContain('myspace.hyper.media')
    expect(container.textContent).not.toContain('Publish to Web Domain')
    click('Change Web Address')
    expect(mockState.openPublish).toHaveBeenCalledWith({id: siteId})
  })

  it('offers a custom domain only for a space on the free subdomain', () => {
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()
    click('Publish Custom Domain')
    expect(mockState.openPublish).toHaveBeenCalledWith({id: siteId, step: 'seed-host-custom-domain'})
    act(() => {
      root.unmount()
    })
    container.remove()

    mockState.siteUrl = 'https://example.com'
    render()
    expect(container.textContent).not.toContain('Publish Custom Domain')
    expect(container.textContent).toContain('Change Web Address')
  })

  it.each(['writer', undefined])('shows no actions to non-owners (%s)', (role) => {
    mockState.role = role
    mockState.siteUrl = 'https://myspace.hyper.media'
    render()

    expect(container.querySelectorAll('button')).toHaveLength(0)
  })
})
