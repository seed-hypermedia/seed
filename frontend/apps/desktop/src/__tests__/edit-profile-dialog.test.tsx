import {AVATAR_IMAGE_POLICY} from '@shm/ui/image-processing'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import React from 'react'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React

const universal = vi.hoisted(() => ({
  current: null as {profile?: unknown; published: Uint8Array[]; signer: unknown} | null,
}))
const fileUploadMock = vi.hoisted(() => vi.fn())
const invalidateQueriesMock = vi.hoisted(() => vi.fn())
const useAccountMock = vi.hoisted(() => vi.fn())
const toastSuccessMock = vi.hoisted(() => vi.fn())
const capturedFormProps = vi.hoisted(() => ({current: null as any}))

vi.mock('@/desktop-universal-client', async () => {
  const {ipldToDagJson} = await import('@seed-hypermedia/client/dag-json')
  const {hmId} = await import('@shm/shared/utils/entity-id-url')
  return {
    desktopUniversalClient: {
      getSigner: () => universal.current!.signer,
      request: async (key: string, input: unknown) => {
        const profile = universal.current!.profile as {cid: {toString(): string}; decoded: unknown} | undefined
        if (key === 'StrictAccount') {
          return profile
            ? {type: 'account', id: hmId(input as string), metadata: null, profileVersion: profile.cid.toString()}
            : {type: 'account-not-found', uid: input}
        }
        return {value: JSON.parse(JSON.stringify(ipldToDagJson(profile!.decoded)))}
      },
      publish: async ({blobs}: {blobs: {data: Uint8Array}[]}) => {
        universal.current!.published.push(...blobs.map((b) => b.data))
      },
    },
  }
})

vi.mock('@/utils/file-upload', () => ({
  fileUpload: fileUploadMock,
}))

vi.mock('@shm/shared', () => ({
  queryKeys: {
    ACCOUNT: 'ACCOUNT',
    LIST_ACCOUNTS: 'LIST_ACCOUNTS',
  },
}))

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: useAccountMock,
}))

vi.mock('@shm/shared/models/query-client', () => ({
  invalidateQueries: invalidateQueriesMock,
}))

vi.mock('@shm/ui/components/dialog', async () => {
  const React = await import('react')
  return {
    DialogTitle: ({children}: {children: React.ReactNode}) =>
      React.createElement('h2', {'data-testid': 'dialog-title'}, children),
  }
})

vi.mock('@shm/ui/components/account-profile-form', async () => {
  const React = await import('react')
  return {
    AccountProfileForm: (props: any) => {
      capturedFormProps.current = props
      return React.createElement('div', {'data-testid': 'account-profile-form'})
    },
  }
})

vi.mock('@shm/ui/get-file-url', () => ({
  getDaemonFileUrl: (url: string) => `daemon:${url}`,
}))

vi.mock('@shm/ui/spinner', async () => {
  const React = await import('react')
  return {
    Spinner: () => React.createElement('div', {'data-testid': 'spinner'}),
  }
})

vi.mock('@shm/ui/toast', () => ({
  toast: {
    success: toastSuccessMock,
  },
}))

vi.mock('@shm/ui/universal-dialog', () => ({
  useAppDialog: vi.fn(),
}))

import * as blobs from '@seed-hypermedia/client/blobs'
import * as cbor from '@seed-hypermedia/client/cbor'
import {EditProfileDialog} from '../components/edit-profile-dialog'

const ACCOUNT_UID = 'z6MkaccountExampleUid'

/** Serves `fields` as the account's current Profile, or none when undefined. */
async function serveProfile(fields: Record<string, unknown> | undefined) {
  const kp = blobs.generateNobleKeyPair()
  const profile = fields
    ? blobs.encode(
        await blobs.sign(kp, {
          type: 'Profile',
          signer: kp.principal,
          sig: new Uint8Array(blobs.ED25519_SIGNATURE_SIZE),
          ts: 1000,
          ...fields,
        } as blobs.Profile),
      )
    : undefined
  universal.current = {signer: kp, profile, published: []}
}

/** The one Profile the dialog published, decoded and verified. */
function publishedProfile() {
  expect(universal.current!.published).toHaveLength(1)
  const profile = cbor.decode<blobs.Profile>(universal.current!.published[0]!)
  expect(blobs.verify(profile)).toBe(true)
  return profile
}

function renderDialog(onClose: () => void) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const queryClient = new QueryClient({
    defaultOptions: {queries: {retry: false}},
  })

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <EditProfileDialog onClose={onClose} input={{accountUid: ACCOUNT_UID}} />
      </QueryClientProvider>,
    )
  })

  return {container, root, queryClient}
}

function cleanup(root: Root, container: HTMLDivElement, queryClient: QueryClient) {
  act(() => {
    root.unmount()
  })
  queryClient.clear()
  container.remove()
}

describe('EditProfileDialog', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    universal.current = null
    fileUploadMock.mockReset()
    invalidateQueriesMock.mockReset()
    useAccountMock.mockReset()
    toastSuccessMock.mockReset()
    capturedFormProps.current = null
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('keeps every other field of the current profile when only the name is edited', async () => {
    await serveProfile({
      name: 'Old Name',
      avatar: 'ipfs://oldiconcid',
      description: 'Existing description',
      private: true,
      futureField: 'kept',
    })
    useAccountMock.mockReturnValue({
      isLoading: false,
      data: {
        metadata: {
          name: 'Old Name',
          icon: 'ipfs://oldiconcid',
          summary: 'Existing description',
        },
      },
    })

    const onClose = vi.fn()
    const {container, root, queryClient} = renderDialog(onClose)

    expect(capturedFormProps.current).not.toBeNull()
    expect(capturedFormProps.current.initialName).toBe('Old Name')
    expect(capturedFormProps.current.initialImageUrl).toBe('daemon:ipfs://oldiconcid')
    expect(capturedFormProps.current.showDescription).toBe(false)

    await act(async () => {
      await capturedFormProps.current.onSubmit({name: 'New Name'})
    })

    expect(fileUploadMock).not.toHaveBeenCalled()
    expect(publishedProfile()).toMatchObject({
      name: 'New Name',
      avatar: 'ipfs://oldiconcid',
      description: 'Existing description',
      private: true,
      futureField: 'kept',
    })
    expect(invalidateQueriesMock).toHaveBeenCalledWith(['ACCOUNT', ACCOUNT_UID])
    expect(invalidateQueriesMock).toHaveBeenCalledWith(['LIST_ACCOUNTS'])
    expect(toastSuccessMock).toHaveBeenCalledWith('Profile updated')
    expect(onClose).toHaveBeenCalledTimes(1)

    cleanup(root, container, queryClient)
  })

  it('uploads a newly picked image and publishes the resulting ipfs URI', async () => {
    await serveProfile({name: 'Alice', description: 'Alice bio'})
    useAccountMock.mockReturnValue({
      isLoading: false,
      data: {
        metadata: {
          name: 'Alice',
          icon: '',
          summary: 'Alice bio',
        },
      },
    })
    fileUploadMock.mockResolvedValue('newcid123')

    const onClose = vi.fn()
    const {container, root, queryClient} = renderDialog(onClose)

    const imageFile = new File([new Uint8Array([1, 2, 3])], 'avatar.png', {type: 'image/png'})
    await act(async () => {
      await capturedFormProps.current.onSubmit({name: 'Alice', imageFile})
    })

    expect(fileUploadMock).toHaveBeenCalledTimes(1)
    expect(fileUploadMock).toHaveBeenCalledWith(imageFile, AVATAR_IMAGE_POLICY, {space: ACCOUNT_UID, area: 'public'})

    expect(publishedProfile()).toMatchObject({
      name: 'Alice',
      avatar: 'ipfs://newcid123',
      description: 'Alice bio',
    })

    cleanup(root, container, queryClient)
  })

  it('publishes a first profile with only a name when the account has none', async () => {
    await serveProfile(undefined)
    useAccountMock.mockReturnValue({
      isLoading: false,
      data: {
        metadata: {
          name: '',
          icon: undefined,
          summary: undefined,
        },
      },
    })

    const onClose = vi.fn()
    const {container, root, queryClient} = renderDialog(onClose)

    expect(capturedFormProps.current.initialImageUrl).toBe('')

    await act(async () => {
      await capturedFormProps.current.onSubmit({name: 'Bob'})
    })

    expect(fileUploadMock).not.toHaveBeenCalled()
    const profile = publishedProfile()
    expect(profile.name).toBe('Bob')
    expect(profile).not.toHaveProperty('avatar')
    expect(profile).not.toHaveProperty('description')

    cleanup(root, container, queryClient)
  })

  it('renders spinner while account is loading', () => {
    useAccountMock.mockReturnValue({isLoading: true, data: undefined})

    const {container, root, queryClient} = renderDialog(() => {})

    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="account-profile-form"]')).toBeNull()

    cleanup(root, container, queryClient)
  })
})
