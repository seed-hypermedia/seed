import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  startVaultConnection: vi.fn(),
  createAccount: vi.fn(),
  selectIdentityForWindows: vi.fn(),
  openUrl: vi.fn(),
  onClose: vi.fn(),
  openProfileDialog: vi.fn(),
  vaultStatus: undefined as {connectionStatus: number} | undefined,
  accountIds: [] as string[],
}))

vi.mock('@/models/daemon', () => ({
  invalidateVaultDependentQueries: vi.fn(),
  useMyAccountIds: () => ({data: mocks.accountIds, refetch: vi.fn()}),
  useStartVaultConnection: () => ({mutateAsync: mocks.startVaultConnection, isPending: false}),
  useVaultStatus: () => ({data: mocks.vaultStatus, refetch: vi.fn()}),
}))

vi.mock('@/models/gateway-settings', () => ({
  useGatewayUrl: () => ({data: 'https://hyper.media'}),
}))

vi.mock('@/open-url', () => ({useOpenUrl: () => mocks.openUrl}))

vi.mock('@/trpc', () => ({
  client: {selectIdentityForWindowsWithoutAccount: {mutate: mocks.selectIdentityForWindows}},
}))

vi.mock('@/utils/create-site', () => ({syncRemoteSignInSiteHomes: vi.fn()}))

vi.mock('@shm/shared', () => ({
  useUniversalAppContext: () => ({selectedIdentity: undefined, setSelectedIdentity: vi.fn()}),
}))

vi.mock('@shm/shared/use-stream', () => ({useStream: () => null}))

vi.mock('@shm/ui/toast', () => ({toast: {error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn()}}))

vi.mock('@shm/ui/components/dialog', () => ({
  DialogTitle: (props: any) => <h2 {...props} />,
  DialogDescription: (props: any) => <p {...props} />,
}))

// The profile form has its own tests; here it only needs to submit a name.
vi.mock('@shm/ui/components/account-profile-form', () => ({
  AccountProfileForm: ({onSubmit, submitLabel}: {onSubmit: (values: {name: string}) => void; submitLabel: string}) => (
    <button type="button" onClick={() => onSubmit({name: 'Alice'})}>
      {submitLabel}
    </button>
  ),
}))

vi.mock('../create-account', () => ({
  useCreateAccount: () => ({createAccount: mocks.createAccount, isCreating: false}),
  useCreateAccountDialog: () => ({open: mocks.openProfileDialog, content: null}),
}))

// Render the dialog body inline instead of inside the Radix portal.
vi.mock('@shm/ui/universal-dialog', () => ({
  useAppDialog: (Component: React.ComponentType<any>) => {
    const [input, setInput] = React.useState<unknown>(null)
    return {
      open: setInput,
      close: () => setInput(null),
      content: input ? <Component input={input} onClose={mocks.onClose} /> : null,
    }
  },
}))

import {VaultConnectionStatus} from '@shm/shared/client/.generated/daemon/v1alpha/daemon_pb'
import {useCreateIdentityDialog, useDesktopAuthDialog} from '../desktop-auth-dialog'

let root: Root
let container: HTMLDivElement
let dialog: ReturnType<typeof useDesktopAuthDialog>
let createIdentityDialog: ReturnType<typeof useCreateIdentityDialog>

function Harness() {
  dialog = useDesktopAuthDialog()
  createIdentityDialog = useCreateIdentityDialog()
  return (
    <>
      {dialog.content}
      {createIdentityDialog.content}
    </>
  )
}

function openDialog(input: Parameters<typeof dialog.open>[0]) {
  act(() => root.render(<Harness />))
  act(() => dialog.open(input))
}

function getButton(name: string) {
  const button = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === name)
  if (!button) throw new Error(`Button "${name}" not found in: ${container.textContent}`)
  return button
}

describe('desktop auth dialog identity creation', () => {
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mocks.startVaultConnection.mockResolvedValue({vaultUrl: 'https://hyper.media/vault', connectToken: 'token'})
    mocks.selectIdentityForWindows.mockResolvedValue(undefined)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.clearAllMocks()
    mocks.vaultStatus = undefined
    mocks.accountIds = []
  })

  it('asks where to save the identity before opening the browser', () => {
    openDialog({initialSubmit: {type: 'register'}})

    expect(container.textContent).toContain('Create identity')
    expect(getButton('Yes, save my identity')).toBeTruthy()
    expect(getButton('No — just this device for now')).toBeTruthy()
    expect(mocks.startVaultConnection).not.toHaveBeenCalled()
  })

  it('starts the identity server sign-up when the user saves the identity', async () => {
    openDialog({initialSubmit: {type: 'register'}})

    await act(async () => getButton('Yes, save my identity').click())

    expect(mocks.startVaultConnection).toHaveBeenCalledWith({vaultUrl: 'https://hyper.media/vault', force: true})
    expect(mocks.openUrl).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Your browser will open to finish setup')
  })

  it('opens the browser once when the identity server connects after the user saves the identity', async () => {
    openDialog({initialSubmit: {type: 'register'}})
    await act(async () => getButton('Yes, save my identity').click())

    // The browser sign-up finishes and this device is now connected.
    mocks.vaultStatus = {connectionStatus: VaultConnectionStatus.CONNECTED}
    await act(async () => root.render(<Harness />))

    expect(mocks.startVaultConnection).toHaveBeenCalledTimes(1)
    expect(mocks.openUrl).toHaveBeenCalledTimes(1)
  })

  it('creates a device-only account from the profile screen without an email', async () => {
    const onReady = vi.fn()
    openDialog({initialSubmit: {type: 'register'}, onReady})
    mocks.createAccount.mockResolvedValue({accountId: 'z6MkLocal', publicKey: 'z6MkLocal'})

    act(() => getButton('No — just this device for now').click())
    expect(container.textContent).toContain('Your identity will be stored only on this device.')
    expect(container.textContent).toContain('Identity Settings')

    await act(async () => getButton('Create Account').click())

    expect(mocks.createAccount).toHaveBeenCalledWith({name: 'Alice', icon: null, description: ''})
    expect(mocks.startVaultConnection).not.toHaveBeenCalled()
    expect(mocks.openUrl).not.toHaveBeenCalled()
    expect(mocks.onClose).toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledWith('z6MkLocal')
  })

  it('shows the choice when creating an identity from the sign-in dialog', () => {
    openDialog({})

    act(() => getButton('Create Identity on Hypermedia').click())

    expect(getButton('Yes, save my identity')).toBeTruthy()
    expect(mocks.startVaultConnection).not.toHaveBeenCalled()
  })

  it('still opens the browser right away for sign-in', async () => {
    openDialog({initialSubmit: {type: 'login'}})
    await act(async () => {})

    expect(mocks.startVaultConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Yes, save my identity')
  })

  it('creates the identity on the identity server without asking once this device is connected', async () => {
    mocks.vaultStatus = {connectionStatus: VaultConnectionStatus.CONNECTED}
    openDialog({initialSubmit: {type: 'register'}})
    await act(async () => {})

    expect(mocks.startVaultConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Yes, save my identity')
  })

  it('creates the identity on the identity server without asking when opened to connect this device', async () => {
    openDialog({connectOnly: true})

    await act(async () => getButton('Create Identity on Hypermedia').click())

    expect(mocks.startVaultConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Yes, save my identity')
  })

  it('tells the identity server this device brings its identities when moving them there', async () => {
    mocks.accountIds = ['z6MkLocal']
    openDialog({connectOnly: true})

    await act(async () => getButton('Create Identity on Hypermedia').click())

    expect(mocks.openUrl).toHaveBeenCalledWith(expect.stringContaining('localAccounts=1'))
  })

  it('asks the identity server for a profile when the user saves a new identity next to local ones', async () => {
    mocks.accountIds = ['z6MkLocal']
    openDialog({initialSubmit: {type: 'register'}})

    await act(async () => getButton('Yes, save my identity').click())

    expect(mocks.openUrl).toHaveBeenCalledTimes(1)
    expect(mocks.openUrl).not.toHaveBeenCalledWith(expect.stringContaining('localAccounts'))
  })
})

describe('creating another identity', () => {
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root.render(<Harness />))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.clearAllMocks()
    mocks.vaultStatus = undefined
  })

  it('asks where to save it while identities are stored on this device', () => {
    act(() => createIdentityDialog.open())

    expect(getButton('Yes, save my identity')).toBeTruthy()
    expect(mocks.openProfileDialog).not.toHaveBeenCalled()
  })

  it('goes straight to the profile form once this device is connected to the identity server', () => {
    mocks.vaultStatus = {connectionStatus: VaultConnectionStatus.CONNECTED}
    act(() => root.render(<Harness />))

    act(() => createIdentityDialog.open())

    expect(mocks.openProfileDialog).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('Yes, save my identity')
  })
})
