import {Account, Profile} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import * as blobs from '@shm/shared/blobs'
import * as hmauth from '@shm/shared/hmauth'
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {MemoryRouter} from 'react-router-dom'
import {StoreContext, createStore} from '@/frontend/store'
import {createMockBlockstore, createMockClient} from '@/frontend/test-utils'
import {SiteView} from './SiteView'

const originalLocation = window.location
const state = 'AAAAAAAAAAAAAAAAAAAAAA'

async function renderSiteView({inVault = true, withProfile = true} = {}) {
  const kp = blobs.generateNobleKeyPair()
  const principal = blobs.principalToString(kp.principal)
  const blockstore = createMockBlockstore()
  const current = await blobs.createProfile(kp, {name: 'Garden', description: 'Kept'}, 1)
  await blockstore.put(current.cid, current.data, {space: principal, area: 'public'})
  const client = createMockClient({
    getAccount: async () =>
      new Account({
        id: principal,
        profile: withProfile ? new Profile({name: 'Garden', version: current.cid.toString()}) : undefined,
      }),
  })
  const store = createStore(client, blockstore)
  store.state.profiles[principal] = {name: 'Garden'}
  store.state.decryptedDEK = new Uint8Array(32)
  store.state.vaultData = {
    version: 2,
    accounts: inVault ? [{seed: kp.seed, createTime: 1, delegations: []}] : [],
  }
  const request: hmauth.SiteRequest = {
    account: principal,
    siteUrl: 'https://example.com',
    redirectUri: 'https://web.example.com/hm/site/callback',
    state,
  }
  const url = hmauth.buildSiteRequestUrl('https://vault.example.com/vault', request)
  store.actions.parseDelegationFromUrl(url)
  store.actions.parseSiteRequestFromUrl(url)
  expect(store.state.error).toBe('')

  render(
    <MemoryRouter initialEntries={['/site']}>
      <StoreContext.Provider value={store}>
        <SiteView />
      </StoreContext.Provider>
    </MemoryRouter>,
  )
  return {store, principal, blockstore}
}

describe('SiteView', () => {
  beforeEach(() => {
    // @ts-expect-error
    delete window.location
    // @ts-expect-error
    window.location = {href: '', pathname: '/vault/site', origin: 'https://vault.example.com'}
  })
  afterEach(() => {
    cleanup()
    window.sessionStorage.clear()
    window.location = originalLocation as any
  })

  test('says what will be published and shows the requesting origin', async () => {
    await renderSiteView()
    const description = screen.getByText('Requested by https://web.example.com').parentElement!
    expect(description.textContent).toContain('People who visit Garden will be sent to https://example.com.')
    expect(description.textContent).toContain('The server at example.com will be able to read all private documents')
    expect(screen.getByText('Requested by https://web.example.com')).toBeDefined()
    expect(screen.getByRole('button', {name: 'Set web address'})).toBeDefined()
  })

  test('refuses an account that is not in the vault', async () => {
    await renderSiteView({inVault: false})
    expect(screen.getByText('This space belongs to an account that is not in your vault.')).toBeDefined()
    expect((screen.getByRole('button', {name: 'Set web address'}) as HTMLButtonElement).disabled).toBe(true)
  })

  test('confirming signs a Profile with the account key that keeps its fields and returns it', async () => {
    const {store, principal, blockstore} = await renderSiteView()
    fireEvent.click(screen.getByRole('button', {name: 'Set web address'}))
    await waitFor(() => expect(window.location.href).toContain('https://web.example.com/hm/site/callback'))
    const callback = hmauth.parseSiteCallback(window.location.href)!
    expect(callback.state).toBe(state)
    const profile = callback.profile!.decoded
    expect(() => hmauth.verifySiteProfile(profile, principal, 'https://example.com')).not.toThrow()
    expect(profile.name).toBe('Garden')
    expect(profile.description).toBe('Kept')
    // The vault's own backend has the new Profile too.
    expect(await blockstore.get(callback.profile!.cid)).toEqual(callback.profile!.data)
    expect(store.state.siteRequest).toBeNull()
  })

  test('refuses to invent a name for an account without a Profile', async () => {
    const {store} = await renderSiteView({withProfile: false})
    await act(async () => {
      expect(await store.actions.completeSiteRequest()).toBe(false)
    })
    expect(store.state.error).toContain('create it in your vault first')
    expect(window.location.href).toBe('')
  })

  test('cancel returns an error with the request state', async () => {
    const {store} = await renderSiteView()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {name: 'Cancel'}))
    })
    expect(hmauth.parseSiteCallback(window.location.href)).toEqual({state, error: 'access_denied'})
    expect(store.state.siteRequest).toBeNull()
  })
})
