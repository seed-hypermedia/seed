// @vitest-environment jsdom
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useLeaveSite} from '../join-site'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

type Contact = {
  id: string
  account: string
  subject: string
  signer: string
  name: string
  subscribe?: {site?: boolean; profile?: boolean}
}

const state = vi.hoisted(() => ({
  account: 'me' as string | null,
  contacts: [] as Contact[],
  saveContact: vi.fn<(input: unknown) => Promise<void>>(),
  deleteContact: vi.fn<(input: unknown) => Promise<void>>(),
}))

vi.mock('../entity', () => ({
  useResource: () => ({data: undefined}),
  useSelectedAccountId: () => state.account,
}))
vi.mock('../contacts', () => ({
  useSelectedAccountContacts: () => ({data: state.contacts}),
  useSaveContact: () => ({mutateAsync: state.saveContact, isPending: false}),
  useDeleteContact: () => ({mutateAsync: state.deleteContact, isPending: false}),
}))

const contact = (id: string, subject: string, subscribe?: Contact['subscribe']): Contact => ({
  id,
  account: 'me',
  subject,
  signer: 'me-key',
  name: `${subject} contact`,
  subscribe,
})

let leaveSite: () => Promise<void>
function Harness() {
  leaveSite = useLeaveSite({siteUid: 'space'}).leaveSite
  return null
}

describe('useLeaveSite', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    state.account = 'me'
    state.contacts = []
    state.saveContact.mockReset().mockResolvedValue(undefined)
    state.deleteContact.mockReset().mockResolvedValue(undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  const render = () => act(() => root.render(<Harness />))

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('deletes every contact that joined the space, since a space joined twice has two', async () => {
    state.contacts = [contact('c1', 'space', {site: true}), contact('c2', 'space', {site: true})]
    render()
    await leaveSite()
    expect(state.deleteContact).toHaveBeenCalledTimes(2)
    expect(state.deleteContact).toHaveBeenCalledWith({id: 'c1', account: 'me', subject: 'space', signer: 'me-key'})
    expect(state.deleteContact).toHaveBeenCalledWith({id: 'c2', account: 'me', subject: 'space', signer: 'me-key'})
    expect(state.saveContact).not.toHaveBeenCalled()
  })

  it('keeps following the profile when the contact also follows it', async () => {
    state.contacts = [contact('c1', 'space', {site: true, profile: true})]
    render()
    await leaveSite()
    expect(state.saveContact).toHaveBeenCalledWith({
      accountUid: 'me',
      name: 'space contact',
      subjectUid: 'space',
      subscribe: {profile: true},
      editId: 'c1',
    })
    expect(state.deleteContact).not.toHaveBeenCalled()
  })

  it('leaves profile follows and other spaces alone', async () => {
    state.contacts = [
      contact('c1', 'space', {profile: true}),
      contact('c2', 'space'),
      contact('c3', 'other', {site: true}),
    ]
    render()
    await leaveSite()
    expect(state.saveContact).not.toHaveBeenCalled()
    expect(state.deleteContact).not.toHaveBeenCalled()
  })

  it('fails without a selected account', async () => {
    state.account = null
    state.contacts = [contact('c1', 'space', {site: true})]
    render()
    await expect(leaveSite()).rejects.toThrow('No account selected')
    expect(state.deleteContact).not.toHaveBeenCalled()
  })
})
