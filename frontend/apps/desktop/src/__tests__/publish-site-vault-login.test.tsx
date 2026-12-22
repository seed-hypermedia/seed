import {hmId} from '@shm/shared'
import {TooltipProvider} from '@shm/ui/tooltip'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mockState = vi.hoisted(() => ({
  loggedIn: false,
  siteUrl: undefined as string | undefined,
  loginWithVault: vi.fn(),
  startEmailCode: vi.fn(),
  verifyEmailCode: vi.fn(),
  createSite: vi.fn(),
  sites: [] as Array<{name: string; url: string; activeConfig: {registeredAccountUid: string}}>,
  register: vi.fn(),
  onAuthenticated: undefined as undefined | (() => void),
}))

vi.mock('@/models/host', () => ({
  useHostSession: (options: {onAuthenticated?: () => void} = {}) => {
    if (options.onAuthenticated) mockState.onAuthenticated = options.onAuthenticated
    return {
      loggedIn: mockState.loggedIn,
      isSessionLoaded: true,
      email: mockState.loggedIn ? 'alice@example.com' : null,
      loginWithVault: mockState.loginWithVault,
      startEmailCode: {mutateAsync: mockState.startEmailCode, isLoading: false, error: null, reset: vi.fn()},
      verifyEmailCode: {mutate: mockState.verifyEmailCode, isLoading: false, error: null, reset: vi.fn()},
      logout: vi.fn(),
      sites: {data: mockState.sites},
      createSite: {mutateAsync: mockState.createSite, isLoading: false, error: null},
      createDomain: {mutateAsync: vi.fn(), isLoading: false, error: null},
      hostInfo: {
        isLoading: false,
        error: null,
        data: {
          hostDomain: 'hyper.media',
          pricing: {
            free: {gbStorage: 1, gbBandwidth: 50, siteCount: 1},
            premium: {
              gbStorage: 20,
              gbBandwidth: 200,
              siteCount: 5,
              gbStorageOverageUSDCents: 10,
              gbBandwidthOverageUSDCents: 2,
              siteCountOverageUSDCents: 100,
              monthlyPriceUSDCents: 500,
            },
          },
        },
      },
    }
  },
}))

// The steps render inside the app dialog, which is not part of these tests.
vi.mock('@shm/ui/components/dialog', () => ({
  DialogHeader: (props: any) => <div {...props} />,
  DialogFooter: (props: any) => <div {...props} />,
  DialogTitle: (props: any) => <h2 {...props} />,
  DialogDescription: (props: any) => <p {...props} />,
}))

vi.mock('@/models/site', () => ({
  useSiteRegistration: () => ({mutateAsync: mockState.register, isLoading: false, error: null}),
}))

vi.mock('@/grpc-client', () => ({
  grpcClient: {},
}))

vi.mock('@shm/shared/models/entity', () => ({
  useResource: () => ({data: {type: 'document', document: {metadata: {name: 'My Space'}}}}),
  useAccount: () => ({data: {id: {uid: 'z6MkTestAccount'}, metadata: {name: 'My Space', siteUrl: mockState.siteUrl}}}),
}))

vi.mock('@/utils/useNavigate', () => ({
  useNavigate: () => vi.fn(),
}))

import {PublishSiteDialog, SeedHostContent} from '../components/publish-site'

let root: Root
let container: HTMLDivElement

function render() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  rerender()
}

function rerender() {
  act(() => {
    root.render(
      <TooltipProvider>
        <SeedHostContent id={hmId('z6MkTestAccount')} onBack={() => {}} onClose={() => {}} />
      </TooltipProvider>,
    )
  })
}

function renderDialog(step?: 'seed-host-custom-domain') {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(<PublishSiteDialog input={{id: hmId('z6MkTestAccount'), step}} onClose={() => {}} />)
  })
}

function fireInput(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setValue.call(input, value)
  input.dispatchEvent(new Event('input', {bubbles: true}))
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

describe('choosing a domain', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    mockState.loggedIn = false
    mockState.loginWithVault.mockReset()
    renderDialog()
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('offers a free domain and a custom domain', () => {
    expect(container.textContent).toContain('Free hyper.media domain')
    expect(container.textContent).toContain('Custom domain')
    expect(container.textContent).not.toContain('Self Host')
    expect(mockState.loginWithVault).not.toHaveBeenCalled()
  })

  it('goes straight to Seed hosting for a free domain', () => {
    click('Free hyper.media domain')
    expect(mockState.loginWithVault).toHaveBeenCalledTimes(1)
  })

  it('asks how to host a custom domain', () => {
    click('Custom domain')
    expect(container.textContent).toContain('Hosting by Seed Hypermedia')
    expect(container.textContent).toContain('Self Host on Your Own Server')
    expect(container.textContent).toContain('Paste a Hosting Setup URL')
    expect(container.textContent).not.toContain('Connect an Existing Site')
    expect(mockState.loginWithVault).not.toHaveBeenCalled()
  })
})

describe('connecting a custom domain to a published space', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    mockState.siteUrl = 'https://myspace.hyper.media'
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    mockState.siteUrl = undefined
  })

  it('asks for the hosting account first when signed out', () => {
    mockState.loggedIn = false
    renderDialog('seed-host-custom-domain')
    expect(container.textContent).toContain('Log in to Seed Hosting')
    expect(container.textContent).not.toContain('Domain Name')
  })

  it('asks for the domain when signed in', () => {
    mockState.loggedIn = true
    renderDialog('seed-host-custom-domain')
    expect(container.textContent).toContain('Domain Name')
  })
})

describe('publishing to Seed hosting while connected to a remote vault', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    mockState.loggedIn = false
    mockState.loginWithVault.mockReset()
    mockState.startEmailCode.mockReset()
    mockState.verifyEmailCode.mockReset()
    mockState.createSite.mockReset().mockImplementation(() => new Promise(() => {}))
    mockState.sites = []
    mockState.register.mockReset()
    mockState.onAuthenticated = undefined
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('opens without a pricing page', () => {
    render()
    expect(container.textContent).not.toContain('Get Started')
    expect(mockState.loginWithVault).toHaveBeenCalledTimes(1)
  })

  it('skips the email step when the vault login succeeds', () => {
    render()
    expect(mockState.loginWithVault).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Log in to Seed Hosting')

    mockState.loggedIn = true
    act(() => {
      mockState.loginWithVault.mock.calls[0]![1].onSuccess()
    })
    rerender()

    expect(container.textContent).toContain('Choose Your Subdomain')
    expect(container.textContent).toContain('alice@example.com')
    expect(container.textContent).not.toContain('Log in to Seed Hosting')
  })

  it('asks for the email when the vault login is not possible', () => {
    render()

    act(() => {
      mockState.loginWithVault.mock.calls[0]![1].onError(new Error('Email validation required.'))
    })

    expect(container.textContent).toContain('Log in to Seed Hosting')
    expect(container.querySelector('input')).not.toBeNull()
  })

  it('logs in with a code sent by email', async () => {
    render()
    act(() => {
      mockState.loginWithVault.mock.calls[0]![1].onError(new Error('Email validation required.'))
    })
    mockState.startEmailCode.mockResolvedValue({
      status: 'code-sent',
      email: 'alice@example.com',
      binding: 'binding-1',
      expireTime: Date.now() + 15 * 60_000,
      resendAllowedTime: Date.now() + 60_000,
    })

    const emailInput = container.querySelector('input')!
    await act(async () => {
      fireInput(emailInput, 'alice@example.com')
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
      // react-hook-form validates asynchronously before submitting
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mockState.startEmailCode).toHaveBeenCalledWith('alice@example.com')
    expect(container.textContent).toContain('Check Your Inbox')
    expect(container.textContent).toContain('4-digit code')
    expect(container.textContent).toContain('alice@example.com')

    const digits = Array.from(container.querySelectorAll('input[inputmode="numeric"]')) as HTMLInputElement[]
    expect(digits).toHaveLength(4)
    await act(async () => {
      '482'.split('').forEach((digit, i) => fireInput(digits[i]!, digit))
    })
    expect(mockState.verifyEmailCode).not.toHaveBeenCalled()
    await act(async () => {
      fireInput(digits[3]!, '1')
    })
    expect(mockState.verifyEmailCode).toHaveBeenCalledWith({
      email: 'alice@example.com',
      binding: 'binding-1',
      code: '4821',
    })
  })

  it('submits a completed normalized subdomain through the redesigned publishing form', async () => {
    mockState.loggedIn = true
    render()
    await act(async () => {
      fireInput(container.querySelector('input')!, 'My Space ')
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mockState.createSite).toHaveBeenCalledWith({subdomain: 'my-space'})
  })

  it('repairs an existing registration after reopening the hosting dialog', async () => {
    mockState.loggedIn = true
    const url = 'https://garden.hyper.media'
    mockState.sites = [{name: 'garden', url, activeConfig: {registeredAccountUid: 'z6MkTestAccount'}}]
    mockState.register.mockResolvedValue(url)
    render()
    await act(async () => fireInput(container.querySelector('input')!, 'garden'))
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
    })
    expect(mockState.createSite).not.toHaveBeenCalled()
    expect(mockState.register).toHaveBeenCalledExactlyOnceWith({url})
    expect(container.textContent).toContain(url)
  })

  it('retries registration without reserving the subdomain twice', async () => {
    mockState.loggedIn = true
    const host = 'https://garden.hyper.media'
    const setupUrl = `${host}/hm/register?secret=test`
    mockState.createSite.mockResolvedValue({subdomain: 'garden', host, setupUrl})
    mockState.register.mockRejectedValueOnce(new Error('Sync failed')).mockResolvedValueOnce(host)
    render()
    await act(async () => fireInput(container.querySelector('input')!, 'garden'))
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
      })
    }
    expect(mockState.createSite).toHaveBeenCalledTimes(1)
    expect(mockState.register).toHaveBeenCalledTimes(2)
    expect(mockState.register).toHaveBeenLastCalledWith({url: setupUrl})
    expect(container.textContent).toContain('Published to the Web!')
  })

  it('retains domain label validation after combining the new publishing layout', async () => {
    mockState.loggedIn = true
    render()
    await act(async () => {
      fireInput(container.querySelector('input')!, 'a'.repeat(64))
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mockState.createSite).not.toHaveBeenCalled()
    expect(container.textContent).toContain('at most 63 characters')
  })

  it('does not ask the vault when already logged in', () => {
    mockState.loggedIn = true
    render()

    expect(mockState.loginWithVault).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Choose Your Subdomain')
  })

  it('offers sign-in after session rejection and preserves the subdomain for retry', async () => {
    mockState.loggedIn = true
    mockState.createSite.mockRejectedValue(Object.assign(new Error('Invalid authorization'), {status: 401}))
    render()
    await act(async () => {
      fireInput(container.querySelector('input')!, 'my-retry-space')
      container.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
    })
    await vi.waitFor(() => expect(mockState.createSite).toHaveBeenCalledWith({subdomain: 'my-retry-space'}))
    mockState.loggedIn = false
    rerender()
    expect(container.textContent).toContain('Your hosting session is no longer valid')
    expect(container.textContent).toContain('Log in to Seed Hosting')
    expect(container.textContent).not.toContain('Logged in to')
    expect(mockState.loginWithVault).not.toHaveBeenCalled()

    mockState.loggedIn = true
    act(() => mockState.onAuthenticated!())
    rerender()
    expect(container.textContent).toContain('Choose Your Subdomain')
    expect(container.querySelector('input')!.value).toBe('my-retry-space')
  })
})
