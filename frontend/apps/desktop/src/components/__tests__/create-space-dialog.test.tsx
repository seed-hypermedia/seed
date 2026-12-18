// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const state = vi.hoisted(() => ({
  selectedAccountId: null as string | null,
  home: {isLoading: false, data: undefined as {type: string} | undefined},
  homeTypes: {} as Record<string, string>,
  navigate: vi.fn(),
  writeDraft: vi.fn(),
  requireAccount: vi.fn(),
  openCreateAccount: vi.fn(),
  formState: {name: 'My space'} as Record<string, unknown>,
  universalClient: null as unknown,
}))

vi.mock('@/selected-account', () => ({useSelectedAccountId: () => state.selectedAccountId}))
vi.mock('@/utils/useNavigate', () => ({useNavigate: () => state.navigate}))
vi.mock('@/trpc', () => ({client: {drafts: {write: {mutate: state.writeDraft}}}}))
vi.mock('@/utils/file-upload', () => ({fileUpload: vi.fn()}))
vi.mock('@/models/entities', () => ({
  fetchResource: async (id: {uid: string}) => ({type: state.homeTypes[id.uid] ?? 'not-found'}),
}))
vi.mock('@shm/shared/models/entity', () => ({useResource: () => state.home}))
vi.mock('../desktop-intents', () => ({
  useDesktopAccountIntent: () => ({content: null, requireAccount: state.requireAccount}),
}))
vi.mock('../desktop-auth-dialog', () => ({
  useCreateIdentityDialog: () => ({open: state.openCreateAccount, content: null}),
}))
vi.mock('@shm/ui/create-space-form', () => ({
  CreateSpaceForm: ({onComplete}: {onComplete: (formState: unknown) => void}) => (
    <button onClick={() => onComplete(state.formState)}>Create space</button>
  ),
}))
vi.mock('@/desktop-universal-client', () => ({
  get desktopUniversalClient() {
    return state.universalClient
  },
}))
vi.mock('@shm/ui/create-space-platform', () => ({createSpaceMetadata: (formState: unknown) => formState}))

import * as blobs from '@seed-hypermedia/client/blobs'
import * as cbor from '@seed-hypermedia/client/cbor'
import {ipldToDagJson} from '@seed-hypermedia/client/dag-json'
import {isSpaceSettingsTipQueued} from '@shm/ui/space-settings-tip'
import {CreateSpaceFlow} from '../create-space-dialog'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
const onClose = vi.fn()

function render() {
  act(() => root.render(<CreateSpaceFlow onClose={onClose} />))
}

function button(label: string) {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)
}

async function click(label: string) {
  await act(async () => button(label)!.click())
}

beforeEach(() => {
  localStorage.clear()
  state.selectedAccountId = null
  state.home = {isLoading: false, data: undefined}
  state.homeTypes = {}
  state.navigate.mockReset()
  state.writeDraft.mockReset().mockResolvedValue(undefined)
  state.requireAccount.mockReset()
  state.openCreateAccount.mockReset()
  state.formState = {name: 'My space'}
  state.universalClient = null
  onClose.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('CreateSpaceFlow', () => {
  it('shows the form without an identity and asks for one on submit, like the web page', async () => {
    state.requireAccount.mockImplementation((action: (uid: string) => Promise<void>) => action('new-account'))
    render()

    await click('Create space')

    expect(state.requireAccount).toHaveBeenCalledOnce()
    expect(state.writeDraft).toHaveBeenCalledWith(
      expect.objectContaining({editUid: 'new-account', editPath: [], metadata: {name: 'My space'}}),
    )
    expect(state.navigate).toHaveBeenCalledWith({key: 'document', id: expect.objectContaining({uid: 'new-account'})})
    expect(onClose).toHaveBeenCalled()
    // The new space's settings gear points itself out once.
    expect(isSpaceSettingsTipQueued('new-account')).toBe(true)
  })

  it('does not replace a space the identity signed in on submit already has', async () => {
    state.homeTypes = {'existing-account': 'document'}
    state.requireAccount.mockImplementation((action: (uid: string) => Promise<void>) => action('existing-account'))
    render()

    await click('Create space')

    expect(state.writeDraft).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(isSpaceSettingsTipQueued('existing-account')).toBe(false)
  })

  it('offers an account that already has a space its space or a different account', async () => {
    state.selectedAccountId = 'owner'
    state.home = {isLoading: false, data: {type: 'document'}}
    render()

    expect(container.textContent).toContain('You already have a space')
    expect(button('Create space')).toBeUndefined()

    await click('Use a different account')
    expect(state.openCreateAccount).toHaveBeenCalledOnce()

    await click('Go to your space')
    expect(state.navigate).toHaveBeenCalledWith({key: 'document', id: expect.objectContaining({uid: 'owner'})})
    expect(onClose).toHaveBeenCalled()
  })

  it('waits for the space check before showing the form to a signed-in account', () => {
    state.selectedAccountId = 'owner'
    state.home = {isLoading: true, data: undefined}
    render()

    expect(button('Create space')).toBeUndefined()
    expect(container.textContent).toContain('Checking for your space')
  })

  it('makes a space private without renaming the profile or dropping its fields', async () => {
    const kp = blobs.generateNobleKeyPair()
    const current = blobs.encode(
      await blobs.sign(kp, {
        type: 'Profile',
        signer: kp.principal,
        sig: new Uint8Array(blobs.ED25519_SIGNATURE_SIZE),
        ts: 1000,
        name: 'Alice',
        avatar: 'ipfs://bafyavatar',
        description: 'Writes things',
        futureField: 'kept',
      } as blobs.Profile),
    )
    const published: Uint8Array[] = []
    state.universalClient = {
      getSigner: () => kp,
      request: async (key: string) =>
        key === 'StrictAccount'
          ? {type: 'account', id: {uid: 'owner'}, metadata: null, profileVersion: current.cid.toString()}
          : {value: JSON.parse(JSON.stringify(ipldToDagJson(current.decoded)))},
      publish: async ({blobs: sent}: {blobs: {data: Uint8Array}[]}) => {
        published.push(...sent.map((b) => b.data))
      },
    }
    state.formState = {name: 'My space', access: 'private'}
    state.requireAccount.mockImplementation((action: (uid: string) => Promise<void>) => action('owner'))
    render()

    await click('Create space')

    expect(published).toHaveLength(1)
    const profile = cbor.decode<blobs.Profile>(published[0]!)
    expect(blobs.verify(profile)).toBe(true)
    expect(profile).toMatchObject({
      name: 'Alice',
      avatar: 'ipfs://bafyavatar',
      description: 'Writes things',
      futureField: 'kept',
      private: true,
    })
    expect(state.writeDraft).toHaveBeenCalledWith(
      expect.objectContaining({metadata: expect.objectContaining({name: 'My space'})}),
    )
  })
})
