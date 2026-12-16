import * as base64 from '@seed-hypermedia/client/base64'
import type {HMArea} from '@seed-hypermedia/client/areas'
import * as blobs from '@shm/shared/blobs'
import * as cbor from '@shm/shared/cbor'
import {Struct} from '@bufbuild/protobuf'
import {Account, DocumentInfo, Profile} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import * as keyfile from '@seed-hypermedia/client/keyfile'
import * as simplewebauthn from '@simplewebauthn/browser'
import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test'
import {code as rawCodec} from 'multiformats/codecs/raw'
import {CID} from 'multiformats/cid'
import type {SaveVaultRequest} from '@/api'
import * as joinedSite from '@shm/shared/publish-default-joined-site'
import * as sharedPassword from '@shm/ui/components/password-input'
import {APIError} from './api-client'
import * as localCrypto from './crypto'
import * as notificationApi from './notification-api'
import {createStore, getPendingFlowPath} from './store'
import {createMockBlockstore, createMockClient, createSuccessMockClient} from './test-utils'
import * as vault from './vault'

// Mock simplewebauthn browser functions (external dependency).
const mockStartRegistration = spyOn(simplewebauthn, 'startRegistration')
const mockStartAuthentication = spyOn(simplewebauthn, 'startAuthentication')

/**
 * Creates vault state with the given number of accounts, each with delegations.
 * Returns the state object and references to principals for assertions.
 */
async function makeVaultState(accountCount: number) {
  const keyPairs = Array.from({length: accountCount}, () => blobs.generateNobleKeyPair())
  const profiles = await Promise.all(keyPairs.map((kp, i) => blobs.createProfile(kp, {name: `Acc ${i}`}, Date.now())))

  // Create cross-account capabilities: each account delegates to the next one's principal.
  const capabilities = await Promise.all(
    keyPairs.map((kp, i) => {
      const targetIdx = (i + 1) % accountCount
      return blobs.createCapability(kp, keyPairs[targetIdx]!.principal, 'WRITER', 0)
    }),
  )

  const accounts: vault.State['accounts'] = keyPairs.map((_kp, i) => ({
    seed: keyPairs[i]!.seed,
    createTime: Date.now(),
    delegations: [
      {
        clientId: String(i),
        createTime: 0,
        deviceType: 'desktop' as const,
        capability: {
          cid: capabilities[i]!.cid,
          delegate: keyPairs[(i + 1) % accountCount]!.principal,
        },
      },
    ],
  }))

  const principals = keyPairs.map((kp) => blobs.principalToString(kp.principal))

  return {
    vaultData: {version: 2 as const, accounts},
    principals,
  }
}

async function collectStream(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = readable.getReader()
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

async function decompress(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  writer.write(data as Uint8Array<ArrayBuffer>)
  writer.close()
  return collectStream(ds.readable)
}

describe('Store', () => {
  describe('getPendingFlowPath', () => {
    test('returns delegation route when delegation is pending', () => {
      expect(
        getPendingFlowPath({
          delegationRequest: {} as any,
          vaultConnectionRequest: {connectToken: 'token'},
        }),
      ).toBe('/delegate')
    })

    test('returns connect route when desktop connection is pending', () => {
      expect(
        getPendingFlowPath({
          delegationRequest: null,
          vaultConnectionRequest: {connectToken: 'token'},
        }),
      ).toBe('/connect')
    })

    test('returns root route when no external flow is pending', () => {
      expect(
        getPendingFlowPath({
          delegationRequest: null,
          vaultConnectionRequest: null,
        }),
      ).toBe('/')
    })

    test('returns recorded return path when no external flow is pending', () => {
      expect(
        getPendingFlowPath({
          delegationRequest: null,
          vaultConnectionRequest: null,
          returnToPath: '/settings',
        }),
      ).toBe('/settings')
    })

    test('external flows take priority over the recorded return path', () => {
      expect(
        getPendingFlowPath({
          delegationRequest: null,
          vaultConnectionRequest: {connectToken: 'token'},
          returnToPath: '/settings',
        }),
      ).toBe('/connect')
    })
  })

  describe('handlePreLogin', () => {
    test('navigates to verify-pending when user does not exist', async () => {
      const client = createMockClient({
        preLogin: async () => ({exists: false}),
        registerStart: async () => ({
          message: 'ok',
          expireTime: 1000,
          resendAllowedTime: 500,
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.email = 'new@user.com'

      await actions.handlePreLogin()

      expect(navigate).toHaveBeenCalledWith('/verify/pending')
      expect(state.verificationExpireTime).toBe(1000)
      expect(state.resendAllowedTime).toBe(500)
    })

    test('navigates to login when user exists', async () => {
      const client = createMockClient({
        preLogin: async () => ({
          exists: true,
          credentials: {
            password: true,
          },
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.email = 'existing@user.com'

      await actions.handlePreLogin()

      expect(navigate).toHaveBeenCalledWith('/login')
      expect(state.userHasPassword).toBe(true)
    })

    test('restarts verification when an existing user has no credentials yet', async () => {
      const client = createMockClient({
        preLogin: async () => ({
          exists: true,
          credentials: {},
        }),
        registerStart: async () => ({
          message: 'ok',
          expireTime: 2000,
          resendAllowedTime: 1500,
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.email = 'existing@user.com'

      await actions.handlePreLogin()

      expect(navigate).toHaveBeenCalledWith('/verify/pending')
      expect(state.verificationExpireTime).toBe(2000)
      expect(state.resendAllowedTime).toBe(1500)
      expect(state.userHasPassword).toBe(false)
      expect(state.userHasPasskey).toBe(false)
    })

    test('sets error on fetch failure', async () => {
      const client = createMockClient({
        preLogin: async () => {
          throw new Error('Network error')
        },
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.email = 'test@user.com'

      await actions.handlePreLogin()

      expect(state.error).toBe('Connection failed. Please try again.')
      expect(navigate).not.toHaveBeenCalled()
    })

    test('sets loading state correctly', async () => {
      let loadingDuringFetch = false
      const {state, actions} = createStore(
        createMockClient({
          preLogin: async () => {
            loadingDuringFetch = state.loading
            return {exists: false}
          },
          registerStart: async () => ({message: 'ok', expireTime: 1000, resendAllowedTime: 500}),
        }),
        createMockBlockstore(),
      )

      await actions.handlePreLogin()

      expect(loadingDuringFetch).toBe(true)
      expect(state.loading).toBe(false)
    })
  })

  describe('checkSession', () => {
    const originalLocation = window.location

    // Mock window.location for these tests
    beforeEach(() => {
      // @ts-expect-error
      delete window.location
      // @ts-expect-error
      window.location = {pathname: '/'}
    })

    afterEach(() => {
      window.location = originalLocation as any
    })

    test('redirects to credential setup if authenticated without credentials', async () => {
      const client = createMockClient({
        getSession: async () => ({
          authenticated: true,
          relyingPartyOrigin: 'https://example.com',
          email: 'test@test.com',
          credentials: {},
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      await actions.checkSession()

      expect(navigate).toHaveBeenCalledWith('/auth/choose')
      expect(state.session?.authenticated).toBe(true)
      expect(state.sessionChecked).toBe(true)
    })

    test('does not redirect if authenticated with keys', async () => {
      const client = createMockClient({
        getSession: async () => ({
          authenticated: true,
          relyingPartyOrigin: 'https://example.com',
          email: 'test@test.com',
          credentials: {
            password: true,
          },
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.decryptedDEK = new Uint8Array(32)
      window.location.pathname = '/vault'
      await actions.checkSession()

      expect(navigate).not.toHaveBeenCalled()
      expect(state.sessionChecked).toBe(true)
    })
  })

  describe('loadVaultData', () => {
    test('creates an empty vault when the server returns an empty encrypted payload', async () => {
      const client = createMockClient({
        getVault: async () => ({
          encryptedData: '',
          version: 7,
          credentials: [],
        }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)

      await actions.loadVaultData()

      expect(state.vaultData).toEqual(vault.createEmpty())
      expect(state.creatingAccount).toBe(true)
      expect(state.vaultVersion).toBe(7)
    })
  })

  describe('saveNotificationServerUrl', () => {
    test('stores a custom notification server URL in encrypted vault data', async () => {
      const saveVaultDataCalls: SaveVaultRequest[] = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore(), '', 'https://notify.default.example.com')

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultVersion = 4

      await actions.saveNotificationServerUrl('https://notify.custom.example.com/path')

      expect(state.vaultData.notificationServerUrl).toBe('https://notify.custom.example.com/path')
      expect(state.vaultVersion).toBe(5)
      expect(saveVaultDataCalls).toHaveLength(1)

      const decryptedVaultData = await localCrypto.decrypt(
        base64.decode(saveVaultDataCalls[0]!.encryptedData),
        state.decryptedDEK,
      )
      const savedVaultData = await vault.deserialize(decryptedVaultData)
      expect(savedVaultData.notificationServerUrl).toBe('https://notify.custom.example.com/path')
    })

    test('resets the notification server URL override when saving the server default', async () => {
      const saveVaultDataCalls: SaveVaultRequest[] = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore(), '', 'https://notify.default.example.com')

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        notificationServerUrl: 'https://notify.custom.example.com',
        accounts: [],
      }
      state.vaultVersion = 9

      await actions.saveNotificationServerUrl('https://notify.default.example.com')

      expect(state.vaultData.notificationServerUrl).toBeUndefined()
      expect(state.vaultVersion).toBe(10)
      expect(saveVaultDataCalls).toHaveLength(1)

      const decryptedVaultData = await localCrypto.decrypt(
        base64.decode(saveVaultDataCalls[0]!.encryptedData),
        state.decryptedDEK,
      )
      const savedVaultData = await vault.deserialize(decryptedVaultData)
      expect(savedVaultData.notificationServerUrl).toBeUndefined()
    })
  })

  describe('ensureProfileLoaded', () => {
    let consoleErrorSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
      consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      consoleErrorSpy.mockRestore()
    })

    test('loads profile data from the vault account API', async () => {
      const client = createMockClient({
        getAccount: async () =>
          new Account({
            id: 'alice',
            profile: new Profile({
              name: 'Alice',
              icon: 'ipfs://avatar',
              description: 'Hello',
            }),
          }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toEqual({
        name: 'Alice',
        avatar: 'ipfs://avatar',
        description: 'Hello',
      })
    })

    test('does not cache an empty profile response', async () => {
      const client = createMockClient({
        getAccount: async () => new Account({id: 'alice'}),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toBeUndefined()
    })

    test('tracks unavailable profile loads so the UI can show a graceful fallback', async () => {
      const client = createMockClient({
        getAccount: async () => {
          throw new Error('profile fetch failed')
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toBeUndefined()
      expect(state.profileLoadStates.alice).toBe('unavailable')
      expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to fetch profile', expect.any(Error))
    })

    test('tracks not found profile loads separately from backend failures', async () => {
      const client = createMockClient({
        getAccount: async () => {
          throw new APIError('Account not found', 404)
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toBeUndefined()
      expect(state.profileLoadStates.alice).toBe('not_found')
      expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to fetch profile', expect.any(APIError))
    })

    test('clears a previous profile load failure after a successful retry', async () => {
      const client = createMockClient({
        getAccount: mock(async () => {
          throw new APIError('Account not found', 404)
        }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to fetch profile', expect.any(APIError))

      client.getAccount = mock(
        async () =>
          new Account({
            id: 'alice',
            profile: new Profile({
              name: 'Alice',
            }),
          }),
      )

      await actions.ensureProfileLoaded('alice')

      expect(state.profileLoadStates.alice).toBeUndefined()
      expect(state.profiles.alice).toEqual({name: 'Alice', avatar: undefined, description: undefined})
    })

    test('does not fall back to home document metadata when the profile is missing', async () => {
      // The home document carries name/icon/summary, but those describe the
      // space, not the person — they must not populate the profile entry.
      const homeMetadata = new Struct({
        fields: {
          name: {kind: {case: 'stringValue', value: 'Home Name'}},
          icon: {kind: {case: 'stringValue', value: 'home-icon'}},
          summary: {kind: {case: 'stringValue', value: 'Home Summary'}},
        },
      })
      const client = createMockClient({
        getAccount: async () =>
          new Account({
            id: 'alice',
            homeDocumentInfo: new DocumentInfo({metadata: homeMetadata}),
          }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toBeUndefined()
    })

    test('uses only profile fields even when home document metadata is present', async () => {
      const homeMetadata = new Struct({
        fields: {
          name: {kind: {case: 'stringValue', value: 'Home Name'}},
          icon: {kind: {case: 'stringValue', value: 'home-icon'}},
        },
      })
      const client = createMockClient({
        getAccount: async () =>
          new Account({
            id: 'alice',
            homeDocumentInfo: new DocumentInfo({metadata: homeMetadata}),
            profile: new Profile({name: 'Alice', icon: 'profile-icon', description: 'Hello'}),
          }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.ensureProfileLoaded('alice')

      expect(state.profiles.alice).toEqual({
        name: 'Alice',
        avatar: 'profile-icon',
        description: 'Hello',
      })
    })
  })

  describe('handleStartRegistration', () => {
    test('navigates to verify-pending on success and stores verification times', async () => {
      const client = createMockClient({
        registerStart: async () => ({
          message: 'ok',
          expireTime: 3000,
          resendAllowedTime: 2500,
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.email = 'new@user.com'

      await actions.handleStartRegistration()

      expect(navigate).toHaveBeenCalledWith('/verify/pending')
      expect(state.verificationExpireTime).toBe(3000)
      expect(state.resendAllowedTime).toBe(2500)
    })

    test('sets error on failure', async () => {
      const client = createMockClient({
        registerStart: async () => {
          throw new Error('Rate limited')
        },
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      await actions.handleStartRegistration()

      expect(state.error).toBe('Rate limited')
      expect(navigate).not.toHaveBeenCalled()
    })
  })

  describe('handleRegisterVerify', () => {
    test('coalesces automatic and manual verification through session refresh and ignores late submits', async () => {
      let resolveVerification!: (value: {verified: boolean; userId: string}) => void
      const verification = new Promise<{verified: boolean; userId: string}>((resolve) => {
        resolveVerification = resolve
      })
      let resolveSession!: () => void
      const sessionReady = new Promise<void>((resolve) => {
        resolveSession = resolve
      })
      let markSessionStarted!: () => void
      const sessionStarted = new Promise<void>((resolve) => {
        markSessionStarted = resolve
      })
      const registerVerify = mock(async () => verification)
      const getSession = mock(async () => {
        markSessionStarted()
        await sessionReady
        return {
          authenticated: true as const,
          relyingPartyOrigin: 'https://example.com',
          userId: 'user-1',
          email: 'test@example.com',
          credentials: {},
        }
      })
      const {state, actions, navigator} = createStore(
        createMockClient({registerVerify, getSession}),
        createMockBlockstore(),
      )
      navigator.setNavigate(mock())
      const automatic = actions.handleRegisterVerify('1234')
      const manual = actions.handleRegisterVerify('1234')
      expect(registerVerify).toHaveBeenCalledTimes(1)
      resolveVerification({verified: true, userId: 'user-1'})
      await sessionStarted
      const duringRefresh = actions.handleRegisterVerify('1234')
      expect(registerVerify).toHaveBeenCalledTimes(1)
      expect(state.loading).toBe(true)
      resolveSession()
      await Promise.all([automatic, manual, duringRefresh])
      await actions.handleRegisterVerify('1234')
      expect(registerVerify).toHaveBeenCalledTimes(1)
      expect(state.error).toBe('')
      expect(state.loading).toBe(false)
    })

    test('allows retry after invalid code and verification after a new challenge', async () => {
      const registerVerify = mock(async ({code}: {code: string}) => {
        if (code === '0000') throw new Error('Invalid code')
        return {verified: true, userId: 'user-1'}
      })
      const {state, actions, navigator} = createStore(
        createMockClient({
          registerVerify,
          registerStart: async () => ({message: 'ok', expireTime: 3000, resendAllowedTime: 2500}),
          getSession: async () => ({
            authenticated: true,
            relyingPartyOrigin: 'https://example.com',
            userId: 'user-1',
            email: 'test@example.com',
            credentials: {},
          }),
        }),
        createMockBlockstore(),
      )
      navigator.setNavigate(mock())
      await actions.handleRegisterVerify('0000')
      expect(state.error).toBe('Invalid code')
      await actions.handleRegisterVerify('1234')
      expect(state.error).toBe('')
      await actions.handleStartRegistration()
      await actions.handleRegisterVerify('5678')
      expect(registerVerify).toHaveBeenCalledTimes(3)
      expect(state.error).toBe('')
    })

    test('calls register verify API with code', async () => {
      let receivedCode = ''
      const client = createMockClient({
        registerVerify: async (req) => {
          receivedCode = req.code
          return {verified: true, userId: 'user-1'}
        },
        getSession: async () => ({
          authenticated: true,
          relyingPartyOrigin: 'https://example.com',
          userId: 'user-1',
          email: 'test@example.com',
          credentials: {},
        }),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)
      state.email = 'test@example.com'

      await actions.handleRegisterVerify('1234')

      expect(receivedCode).toBe('1234')
      expect(navigate).toHaveBeenCalledWith('/auth/choose')
    })

    test('sets error on invalid code', async () => {
      const client = createMockClient({
        registerVerify: async () => {
          throw new Error('Invalid or expired verification code')
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      await actions.handleRegisterVerify('0000')

      expect(state.error).toBe('Invalid or expired verification code')
    })
  })

  describe('email change (dialog)', () => {
    test('start returns the verification code expiry', async () => {
      const client = createMockClient({
        changeEmailStart: async () => ({
          message: 'ok',
          expireTime: 4000,
          resendAllowedTime: 3500,
        }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())
      state.session = {authenticated: true, relyingPartyOrigin: 'https://example.com', email: 'old@example.com'}

      const result = await actions.changeEmailDialogStart('new@example.com')

      expect(result.expireTimeMs).toBe(4000)
    })

    test('verify updates the active session email', async () => {
      let receivedCode = ''
      const client = createMockClient({
        changeEmailVerify: async (req) => {
          receivedCode = req.code
          return {verified: true, newEmail: 'new@example.com'}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())
      state.session = {authenticated: true, relyingPartyOrigin: 'https://example.com', email: 'old@example.com'}

      await actions.changeEmailDialogVerify('1234')

      expect(receivedCode).toBe('1234')
      expect(state.session?.email).toBe('new@example.com')
      expect(state.email).toBe('new@example.com')
    })
  })

  describe('handleSetPassword', () => {
    test('validates password match', async () => {
      const {state, actions} = createStore(createMockClient(), createMockBlockstore())
      state.password = 'password1'
      state.confirmPassword = 'password2'

      await actions.handleSetPassword()

      expect(state.error).toBe('Passwords do not match')
    })

    test('validates password strength', async () => {
      const {state, actions} = createStore(createMockClient(), createMockBlockstore())

      // Use a genuinely weak password (< 8 chars).
      state.password = 'weak'
      state.confirmPassword = 'weak'

      await actions.handleSetPassword()

      expect(state.error).toContain('too weak')
    })

    test('accepts a minimal password that meets the checklist', async () => {
      const {state, actions} = createStore(createMockClient(), createMockBlockstore())
      state.password = 'Abcdefg1'
      state.confirmPassword = 'Abcdefg1'
      expect(sharedPassword.checkPasswordStrength(state.password)).toBe(1)

      await actions.handleSetPassword()

      expect(state.error).not.toContain('too weak')
    })

    test('explains what is missing when the checklist passes but the strength minimum does not', async () => {
      const {state, actions} = createStore(createMockClient(), createMockBlockstore())
      state.password = 'ABCDEFG1'
      state.confirmPassword = 'ABCDEFG1'

      await actions.handleSetPassword()

      expect(state.error).toBe('Password is too weak. Add a lowercase letter, or make it at least 12 characters.')
    })
  })

  describe('handleLogout', () => {
    test('resets session state and navigates to pre-login', async () => {
      const client = createMockClient({
        logout: async () => ({success: true}),
      })
      const {state, actions, navigator} = createStore(client, createMockBlockstore())
      const navigate = mock()
      navigator.setNavigate(navigate)

      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://example.com',
        email: 'test@test.com',
      }
      state.decryptedDEK = new Uint8Array(64)
      state.password = 'secret'

      await actions.handleLogout()

      expect(state.session).toBeNull()
      expect(state.decryptedDEK).toBeNull()
      expect(state.password).toBe('')
      expect(navigate).toHaveBeenCalledWith('/')
    })
  })

  describe('handleSetPasskey', () => {
    test('sets error when user cancels registration prompt', async () => {
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
      const {state, actions} = createStore(
        createSuccessMockClient({
          getSession: async () => ({
            authenticated: true,
            relyingPartyOrigin: 'https://example.com',
            email: 'test@passkey.com',
          }),
        }),
        createMockBlockstore(),
      )
      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://example.com',
      }

      mockStartRegistration.mockRejectedValueOnce(new Error('The operation was canceled'))

      await actions.handleSetPasskey()

      expect(state.error).toContain('try again')
      expect(state.session).not.toBeNull()

      consoleErrorSpy.mockRestore()
      mockStartRegistration.mockReset()
    })

    test('completes registration with PRF from auth fallback', async () => {
      const addPasskeyFinish = mock(async (_req: {response: {id: string}; wrappedDEK: string}) => ({
        success: true,
        credentialId: 'cred-1',
        backupEligible: true,
        backupState: true,
        prfEnabled: true,
      }))
      const loginPasskeyStart = mock(async () => ({
        challenge: 'server-login-should-not-run',
        allowCredentials: [],
      }))
      const {state, actions} = createStore(
        createSuccessMockClient({
          addPasskeyFinish,
          getSession: async () => ({
            authenticated: true,
            relyingPartyOrigin: 'https://example.com',
            email: 'test@passkey.com',
          }),
          loginPasskeyStart,
        }),
        createMockBlockstore(),
      )
      state.email = 'test@passkey.com'
      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://example.com',
      }

      // Registration succeeds but without PRF output.
      mockStartRegistration.mockResolvedValueOnce({
        id: 'cred123',
        rawId: 'cred123',
        type: 'public-key',
        response: {
          clientDataJSON: 'mock-client-data',
          attestationObject: 'mock-attestation',
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {prf: {enabled: true}},
      } as unknown as Awaited<ReturnType<typeof simplewebauthn.startRegistration>>)

      // Auth fallback provides PRF output.
      mockStartAuthentication.mockResolvedValueOnce({
        id: 'cred123',
        rawId: 'cred123',
        type: 'public-key',
        response: {
          clientDataJSON: 'mock-client-data',
          authenticatorData: 'mock-auth-data',
          signature: 'mock-signature',
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {
          prf: {
            results: {
              first: new Uint8Array(32).buffer,
            },
          },
        },
      } as unknown as Awaited<ReturnType<typeof simplewebauthn.startAuthentication>>)

      await actions.handleSetPasskey()

      expect(state.error).toBe('')
      expect(state.decryptedDEK).not.toBeNull()
      expect(addPasskeyFinish).toHaveBeenCalledTimes(1)
      const firstAddPasskeyFinishCall = addPasskeyFinish.mock.calls.at(0)?.[0]
      expect(firstAddPasskeyFinishCall).toMatchObject({
        response: {id: 'cred123'},
      })
      expect(firstAddPasskeyFinishCall?.wrappedDEK).toBeTruthy()
      expect(loginPasskeyStart).not.toHaveBeenCalled()

      mockStartRegistration.mockReset()
      mockStartAuthentication.mockReset()
    })
  })

  describe('createAccount', () => {
    test('creates an account when description is omitted', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const saveVaultDataCalls: unknown[] = []
      const publishCalls: Array<{cid: unknown; data: Uint8Array}> = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(
        client,
        createMockBlockstore({
          put: async (cid, data) => {
            publishCalls.push({cid, data})
          },
        }),
      )

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      expect(state.vaultData!.accounts.length).toBe(1)
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.creatingAccount).toBe(false)
      expect(state.error).toBe('')
      expect(saveVaultDataCalls.length).toBe(1)
      expect(publishCalls.length).toBe(1)
      expect(publishDefaultJoinedSiteSpy).toHaveBeenCalledTimes(1)
      expect(publishDefaultJoinedSiteSpy.mock.calls[0]?.[0]).toEqual({
        accountUid: expect.any(String),
      })
      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('creates an account when the vault payload has not loaded yet', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const saveVaultDataCalls: unknown[] = []
      const client = createMockClient({
        getVault: async () => ({
          encryptedData: '',
          version: 0,
          credentials: [],
        }),
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = null
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      const vaultData = state.vaultData as vault.State | null
      expect(vaultData).not.toBeNull()
      expect(vaultData?.version).toBe(2)
      expect(vaultData?.accounts).toEqual([expect.objectContaining({createTime: expect.any(Number), delegations: []})])
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.creatingAccount).toBe(false)
      expect(state.error).toBe('')
      expect(saveVaultDataCalls.length).toBe(1)

      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('waits for the initial vault load before saving a new account', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const saveVaultDataCalls: Array<{version: number}> = []
      let resolveGetVault: (value: {encryptedData: string; version: number; credentials: []}) => void = () => {}
      const client = createMockClient({
        getVault: () =>
          new Promise<{encryptedData: string; version: number; credentials: []}>((resolve) => {
            resolveGetVault = resolve
          }),
        saveVault: async (req) => {
          saveVaultDataCalls.push({version: req.version})
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = null
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      const initialLoad = actions.loadVaultData()
      const createAccountPromise = actions.createAccount('Test')

      resolveGetVault({
        encryptedData: '',
        version: 7,
        credentials: [],
      })

      await initialLoad
      await createAccountPromise

      const vaultData = state.vaultData as vault.State | null

      expect(saveVaultDataCalls).toEqual([{version: 7}])
      expect(state.vaultVersion).toBe(8)
      expect(vaultData?.accounts).toHaveLength(1)
      expect(state.error).toBe('')

      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('does not save a new account when the initial vault load fails', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const saveVault = mock(async () => ({success: true}))
      const client = createMockClient({
        getVault: async () => {
          throw new Error('vault load failed')
        },
        saveVault,
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = null
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      expect(saveVault).not.toHaveBeenCalled()
      expect(state.vaultData).toBeNull()
      expect(state.selectedAccountIndex).toBe(-1)
      expect(state.creatingAccount).toBe(true)
      expect(state.error).toBe('vault load failed')
      expect(publishDefaultJoinedSiteSpy).not.toHaveBeenCalled()

      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('refetches and retries account creation after a version conflict', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const saveVaultDataCalls: number[] = []
      const client = createMockClient({
        getVault: mock(async () => ({
          encryptedData: '',
          version: 7,
          credentials: [],
        })),
        saveVault: mock(async (req) => {
          saveVaultDataCalls.push(req.version)
          if (saveVaultDataCalls.length === 1) {
            throw new APIError('Vault has been modified by another session. Please reload.', 409)
          }
          return {success: true}
        }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      expect(saveVaultDataCalls).toEqual([0, 7])
      expect(client.getVault).toHaveBeenCalledTimes(1)
      expect(state.vaultData?.accounts).toHaveLength(1)
      expect(state.vaultData?.accounts[0]?.name).toBe(
        blobs.principalToString(blobs.nobleKeyPairFromSeed(state.vaultData!.accounts[0]!.seed).principal),
      )
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.creatingAccount).toBe(false)
      expect(state.error).toBe('')

      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('rolls back local state without publishing when vault save fails', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const client = createMockClient({
        saveVault: async () => ({success: true}),
      })
      const publishCalls: Array<{cid: unknown; data: Uint8Array}> = []
      const {state, actions} = createStore(
        client,
        createMockBlockstore({
          put: async (cid, data) => {
            publishCalls.push({cid, data})
          },
        }),
      )
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
      const serializeSpy = spyOn(vault, 'serialize').mockRejectedValueOnce(new Error('dag-cbor failed'))

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test', 'Description')

      expect(state.vaultData!.accounts.length).toBe(0)
      expect(state.selectedAccountIndex).toBe(-1)
      expect(state.creatingAccount).toBe(true)
      expect(state.error).toContain('dag-cbor failed')
      expect(publishCalls.length).toBe(0)
      expect(publishDefaultJoinedSiteSpy).not.toHaveBeenCalled()
      serializeSpy.mockRestore()
      consoleErrorSpy.mockRestore()
      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('surfaces a backend-unavailable error when saving the new account fails over the network', async () => {
      const client = createMockClient({
        saveVault: async () => {
          throw new TypeError('Load failed')
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      expect(state.vaultData!.accounts.length).toBe(0)
      expect(state.selectedAccountIndex).toBe(-1)
      expect(state.creatingAccount).toBe(true)
      expect(state.error).toBe(
        "Couldn't reach the Vault backend to save your changes. Make sure the backend server is running and try again.",
      )

      consoleErrorSpy.mockRestore()
    })

    test('keeps the saved account when publishing the new profile fails', async () => {
      const callOrder: string[] = []
      const client = createMockClient({
        saveVault: async () => {
          callOrder.push('save')
          return {success: true}
        },
      })
      const {state, actions} = createStore(
        client,
        createMockBlockstore({
          put: async () => {
            callOrder.push('put')
            throw new TypeError('Load failed')
          },
        }),
      )
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      await actions.createAccount('Test')

      expect(callOrder).toEqual(['save', 'put'])
      expect(state.vaultData!.accounts.length).toBe(1)
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.creatingAccount).toBe(false)
      expect(state.error).toBe(
        "Couldn't reach the Vault backend to publish your profile. Make sure the backend server is running and try again.",
      )

      const principal = blobs.principalToString(
        blobs.nobleKeyPairFromSeed(state.vaultData!.accounts[0]!.seed).principal,
      )
      expect(state.profiles[principal]).toBeUndefined()
      expect(state.profileLoadStates[principal]).toBeUndefined()

      consoleErrorSpy.mockRestore()
    })

    test('uploads an avatar block before publishing the new profile', async () => {
      // publishDefaultJoinedSite publishes an extra Contact blob for the SHM site.
      // That's not relevant to this test (avatar → profile order), so mock it out.
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockImplementation(
        async () => true,
      )

      const published: Array<{cid: string; data: Uint8Array}> = []
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore({
          put: async (cid, data) => {
            published.push({cid: cid.toString(), data})
          },
        }),
      )

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1
      state.creatingAccount = true

      const avatarBytes = new Uint8Array([1, 2, 3, 4, 5])
      const avatarFile = new File([avatarBytes], 'avatar.png', {type: 'image/png'})

      await actions.createAccount('Test', 'Description', avatarFile)

      expect(published.length).toBe(2)
      expect(published[0]?.data).toEqual(avatarBytes)
      expect(CID.parse(published[0]!.cid).code).toBe(rawCodec)

      const profileBlob = published[1]
      expect(profileBlob).toBeDefined()
      const decoded = blobs.decodeBlob<blobs.Profile>(profileBlob!.data, CID.parse(profileBlob!.cid))
      expect(decoded.decoded.avatar).toBe(`ipfs://${published[0]!.cid}`)
      expect(decoded.decoded.description).toBe('Description')

      publishDefaultJoinedSiteSpy.mockRestore()
    })

    test('registers the new account on the notification server by default without an email', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const registerNotificationInboxSpy = spyOn(notificationApi, 'registerNotificationInbox').mockResolvedValue(true)
      const setNotificationConfigSpy = spyOn(notificationApi, 'setNotificationConfig').mockResolvedValue({
        accountId: 'account-default',
        email: null,
        verifiedTime: null,
        verificationSendTime: null,
        verificationExpired: false,
        isRegistered: true,
      })
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore(),
        '',
        'https://notify.default.example.com',
      )

      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://vault.example.com',
        email: 'notify@example.com',
      }
      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }

      try {
        const didCreateAccount = await actions.createAccount('Test')

        expect(didCreateAccount).toBe(true)
        expect(registerNotificationInboxSpy).toHaveBeenCalledTimes(1)
        expect(setNotificationConfigSpy).not.toHaveBeenCalled()

        const [notifyServiceHost, signer] = registerNotificationInboxSpy.mock.calls[0]!
        expect(notifyServiceHost).toBe('https://notify.default.example.com')

        const createdAccount = state.vaultData!.accounts[0]
        expect(createdAccount).toBeDefined()
        expect(blobs.principalToString(signer.principal)).toBe(
          blobs.principalToString(blobs.nobleKeyPairFromSeed(createdAccount!.seed).principal),
        )
      } finally {
        registerNotificationInboxSpy.mockRestore()
        setNotificationConfigSpy.mockRestore()
        publishDefaultJoinedSiteSpy.mockRestore()
      }
    })

    test('registers the new account on the notification server with the user email when requested', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const registerNotificationInboxSpy = spyOn(notificationApi, 'registerNotificationInbox').mockResolvedValue(true)
      const setNotificationConfigSpy = spyOn(notificationApi, 'setNotificationConfig').mockResolvedValue({
        accountId: 'account-1',
        email: 'notify@example.com',
        verifiedTime: null,
        verificationSendTime: null,
        verificationExpired: false,
        isRegistered: true,
      })
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore(),
        '',
        'https://notify.default.example.com',
      )

      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://vault.example.com',
        email: 'notify@example.com',
      }
      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }

      try {
        const didCreateAccount = await actions.createAccount('Test', undefined, undefined, {
          notificationRegistration: {
            includeEmail: true,
          },
        })

        expect(didCreateAccount).toBe(true)
        expect(registerNotificationInboxSpy).toHaveBeenCalledTimes(1)
        expect(setNotificationConfigSpy).toHaveBeenCalledTimes(1)

        const [notifyServiceHost, signer] = registerNotificationInboxSpy.mock.calls[0]!
        expect(notifyServiceHost).toBe('https://notify.default.example.com')
        const createdAccount = state.vaultData!.accounts[0]
        expect(createdAccount).toBeDefined()
        expect(blobs.principalToString(signer.principal)).toBe(
          blobs.principalToString(blobs.nobleKeyPairFromSeed(createdAccount!.seed).principal),
        )

        const [configHost, configSigner, configEmail, configPrevalidation] = setNotificationConfigSpy.mock.calls[0]!
        expect(configHost).toBe('https://notify.default.example.com')
        expect(blobs.principalToString(configSigner.principal)).toBe(
          blobs.principalToString(blobs.nobleKeyPairFromSeed(createdAccount!.seed).principal),
        )
        expect(configEmail).toBe('notify@example.com')
        expect(configPrevalidation).toBeNull()
      } finally {
        registerNotificationInboxSpy.mockRestore()
        setNotificationConfigSpy.mockRestore()
        publishDefaultJoinedSiteSpy.mockRestore()
      }
    })

    test('registers the new account on the notification server without an email when requested', async () => {
      const publishDefaultJoinedSiteSpy = spyOn(joinedSite, 'publishDefaultJoinedSite').mockResolvedValue(true)
      const registerNotificationInboxSpy = spyOn(notificationApi, 'registerNotificationInbox').mockResolvedValue(true)
      const setNotificationConfigSpy = spyOn(notificationApi, 'setNotificationConfig').mockResolvedValue({
        accountId: 'account-2',
        email: null,
        verifiedTime: null,
        verificationSendTime: null,
        verificationExpired: false,
        isRegistered: true,
      })
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore(),
        '',
        'https://notify.default.example.com',
      )

      state.session = {
        authenticated: true,
        relyingPartyOrigin: 'https://vault.example.com',
        email: 'notify@example.com',
      }
      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }

      try {
        const didCreateAccount = await actions.createAccount('Test', undefined, undefined, {
          notificationRegistration: {
            includeEmail: false,
          },
        })

        expect(didCreateAccount).toBe(true)
        expect(registerNotificationInboxSpy).toHaveBeenCalledTimes(1)
        expect(setNotificationConfigSpy).not.toHaveBeenCalled()

        const [notifyServiceHost, signer] = registerNotificationInboxSpy.mock.calls[0]!
        expect(notifyServiceHost).toBe('https://notify.default.example.com')

        const createdAccount = state.vaultData!.accounts[0]
        expect(createdAccount).toBeDefined()
        expect(blobs.principalToString(signer.principal)).toBe(
          blobs.principalToString(blobs.nobleKeyPairFromSeed(createdAccount!.seed).principal),
        )
      } finally {
        registerNotificationInboxSpy.mockRestore()
        setNotificationConfigSpy.mockRestore()
        publishDefaultJoinedSiteSpy.mockRestore()
      }
    })
  })

  describe('importAccount', () => {
    test('imports a plaintext key file into the vault', async () => {
      const saveVaultDataCalls: unknown[] = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())
      const kp = blobs.generateNobleKeyPair()

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1

      const payload = await keyfile.create({
        publicKey: blobs.principalToString(kp.principal),
        key: kp.seed,
        createTime: '2026-03-17T00:00:00.000Z',
      })

      const principal = await actions.importAccount(keyfile.stringify(payload))

      expect(principal).toBe(blobs.principalToString(kp.principal))
      expect(state.vaultData!.accounts).toHaveLength(1)
      expect(state.vaultData!.accounts[0]!.name).toBe(blobs.principalToString(kp.principal))
      expect(state.vaultData!.accounts[0]!.seed).toEqual(kp.seed)
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.error).toBe('')
      expect(saveVaultDataCalls).toHaveLength(1)
    })

    test('imports an encrypted key file into the vault', async () => {
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore(),
      )
      const kp = blobs.generateNobleKeyPair()

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true

      const payload = await keyfile.create({
        publicKey: blobs.principalToString(kp.principal),
        key: kp.seed,
        password: 'secret-password',
        createTime: '2026-03-17T00:00:00.000Z',
      })

      await actions.importAccount(keyfile.stringify(payload), 'secret-password')

      expect(state.vaultData!.accounts).toHaveLength(1)
      expect(state.vaultData!.accounts[0]!.seed).toEqual(kp.seed)
    })

    test('rejects duplicate account imports', async () => {
      const {state, actions} = createStore(
        createMockClient({
          saveVault: async () => ({success: true}),
        }),
        createMockBlockstore(),
      )
      const kp = blobs.generateNobleKeyPair()

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [
          {
            seed: kp.seed,
            createTime: Date.now(),
            delegations: [],
          },
        ],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = 0

      const payload = await keyfile.create({
        publicKey: blobs.principalToString(kp.principal),
        key: kp.seed,
        createTime: '2026-03-17T00:00:00.000Z',
      })

      await expect(actions.importAccount(keyfile.stringify(payload))).rejects.toThrow(
        `Account ${blobs.principalToString(kp.principal)} already exists in vault`,
      )
      expect(state.vaultData!.accounts).toHaveLength(1)
      expect(state.selectedAccountIndex).toBe(0)
    })

    test('rejects importing a key the vault already holds under a label', async () => {
      const {state, actions} = createStore(
        createMockClient({saveVault: async () => ({success: true})}),
        createMockBlockstore(),
      )
      const kp = blobs.generateNobleKeyPair()

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [{name: 'main', seed: kp.seed, createTime: Date.now(), delegations: []}],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = 0

      const payload = await keyfile.create({
        publicKey: blobs.principalToString(kp.principal),
        key: kp.seed,
        createTime: '2026-03-17T00:00:00.000Z',
      })

      await expect(actions.importAccount(keyfile.stringify(payload))).rejects.toThrow(
        `Account ${blobs.principalToString(kp.principal)} already exists in vault`,
      )
      expect(state.vaultData!.accounts).toHaveLength(1)
    })

    test('refetches and retries account import after a version conflict', async () => {
      const kp = blobs.generateNobleKeyPair()
      const saveVaultDataCalls: number[] = []
      const client = createMockClient({
        getVault: mock(async () => ({
          encryptedData: '',
          version: 4,
          credentials: [],
        })),
        saveVault: mock(async (req) => {
          saveVaultDataCalls.push(req.version)
          if (saveVaultDataCalls.length === 1) {
            throw new APIError('Vault has been modified by another session. Please reload.', 409)
          }
          return {success: true}
        }),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [],
      }
      state.vaultLoaded = true
      state.selectedAccountIndex = -1

      const payload = await keyfile.create({
        publicKey: blobs.principalToString(kp.principal),
        key: kp.seed,
        createTime: '2026-03-17T00:00:00.000Z',
      })

      const principal = await actions.importAccount(keyfile.stringify(payload))

      expect(principal).toBe(blobs.principalToString(kp.principal))
      expect(saveVaultDataCalls).toEqual([0, 4])
      expect(client.getVault).toHaveBeenCalledTimes(1)
      expect(state.vaultData?.accounts).toHaveLength(1)
      expect(state.vaultData?.accounts[0]?.name).toBe(blobs.principalToString(kp.principal))
      expect(state.selectedAccountIndex).toBe(0)
      expect(state.error).toBe('')
    })
  })

  describe('updateAccountProfile', () => {
    test('publishes an updated profile and keeps the fields it does not change', async () => {
      const kp = blobs.generateNobleKeyPair()
      const principal = blobs.principalToString(kp.principal)

      // The server's current Profile has fields the vault doesn't show.
      const current = await blobs.createProfile(
        kp,
        {
          name: 'Alice',
          avatar: 'ipfs://avatar',
          description: 'Old bio',
          private: true,
          siteUrl: 'https://alice.example',
        },
        Date.now() - 1000,
      )

      const published: Array<{cid: unknown; data: Uint8Array}> = []
      const {state, actions} = createStore(
        createMockClient({
          getAccount: async () =>
            new Account({id: principal, profile: new Profile({name: 'Alice', version: current.cid.toString()})}),
        }),
        createMockBlockstore({
          get: async (cid) => {
            if (!cid.equals(current.cid)) throw new Error(`Blockstore: block not found for CID ${cid}`)
            return current.data
          },
          put: async (cid, data) => {
            published.push({cid, data})
          },
        }),
      )

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [
          {
            seed: kp.seed,
            createTime: Date.now(),
            delegations: [],
          },
        ],
      }
      state.profiles[principal] = {
        name: 'Alice',
        avatar: 'ipfs://avatar',
        description: 'Old bio',
      }

      const didUpdate = await actions.updateAccountProfile(principal, {
        name: 'Alice Updated',
        description: 'New bio',
      })

      expect(didUpdate).toBe(true)
      expect(state.profiles[principal]).toEqual({
        name: 'Alice Updated',
        avatar: 'ipfs://avatar',
        description: 'New bio',
      })
      expect(state.profileLoadStates[principal]).toBeUndefined()
      expect(published.length).toBe(1)

      const publishedProfile = published[0]
      expect(publishedProfile).toBeDefined()
      const decoded = blobs.decodeBlob<blobs.Profile>(publishedProfile!.data, publishedProfile!.cid as any)
      expect(decoded.decoded.name).toBe('Alice Updated')
      expect(decoded.decoded.description).toBe('New bio')
      expect(decoded.decoded.avatar).toBe('ipfs://avatar')
      expect(decoded.decoded.private).toBe(true)
      expect(decoded.decoded.siteUrl).toBe('https://alice.example')
      expect(blobs.principalToString(decoded.decoded.signer)).toBe(principal)
    })

    test('uploads a replacement avatar and publishes its ipfs URI', async () => {
      const kp = blobs.generateNobleKeyPair()
      const principal = blobs.principalToString(kp.principal)

      const published: Array<{cid: string; data: Uint8Array}> = []
      const {state, actions} = createStore(
        // An older server, which doesn't give the version of the account's Profile.
        createMockClient({
          getAccount: async () => new Account({id: principal, profile: new Profile({name: 'Alice'})}),
        }),
        createMockBlockstore({
          put: async (cid, data) => {
            published.push({cid: cid.toString(), data})
          },
        }),
      )

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [
          {
            seed: kp.seed,
            createTime: Date.now(),
            delegations: [],
          },
        ],
      }
      state.profiles[principal] = {
        name: 'Alice',
        avatar: 'ipfs://old-avatar',
        description: 'Old bio',
      }

      const avatarBytes = new Uint8Array([9, 8, 7, 6])
      const avatarFile = new File([avatarBytes], 'next-avatar.png', {type: 'image/png'})

      const didUpdate = await actions.updateAccountProfile(principal, {
        name: 'Alice Updated',
        description: 'New bio',
        avatarFile,
      })

      expect(didUpdate).toBe(true)
      expect(published.length).toBe(2)
      expect(published[0]?.data).toEqual(avatarBytes)
      expect(CID.parse(published[0]!.cid).code).toBe(rawCodec)
      expect(state.profiles[principal]).toEqual({
        name: 'Alice Updated',
        avatar: `ipfs://${published[0]!.cid}`,
        description: 'New bio',
      })

      const profileBlob = published[1]
      expect(profileBlob).toBeDefined()
      const decoded = blobs.decodeBlob<blobs.Profile>(profileBlob!.data, CID.parse(profileBlob!.cid))
      expect(decoded.decoded.avatar).toBe(`ipfs://${published[0]!.cid}`)
      expect(decoded.decoded.description).toBe('New bio')
    })

    test('repairs a missing profile by publishing a fresh profile blob', async () => {
      const published: Array<{cid: unknown; data: Uint8Array}> = []
      const {state, actions} = createStore(
        createMockClient(),
        createMockBlockstore({
          put: async (cid, data) => {
            published.push({cid, data})
          },
        }),
      )

      const kp = blobs.generateNobleKeyPair()
      const principal = blobs.principalToString(kp.principal)

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [
          {
            seed: kp.seed,
            createTime: Date.now(),
            delegations: [],
          },
        ],
      }
      state.profileLoadStates[principal] = 'not_found'

      const didUpdate = await actions.updateAccountProfile(principal, {name: 'Recovered'})

      expect(didUpdate).toBe(true)
      expect(state.profiles[principal]).toEqual({
        name: 'Recovered',
        avatar: undefined,
        description: undefined,
      })
      expect(state.profileLoadStates[principal]).toBeUndefined()
      expect(published.length).toBe(1)

      const publishedProfile = published[0]
      expect(publishedProfile).toBeDefined()
      const decoded = blobs.decodeBlob<blobs.Profile>(publishedProfile!.data, publishedProfile!.cid as any)
      expect(decoded.decoded.name).toBe('Recovered')
      expect(decoded.decoded.avatar).toBeUndefined()
      expect(decoded.decoded.description).toBeUndefined()
    })

    test('refuses to overwrite a profile when the current state is unavailable', async () => {
      const published: Array<{cid: unknown; data: Uint8Array}> = []
      const {state, actions} = createStore(
        createMockClient(),
        createMockBlockstore({
          put: async (cid, data) => {
            published.push({cid, data})
          },
        }),
      )

      const kp = blobs.generateNobleKeyPair()
      const principal = blobs.principalToString(kp.principal)

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [
          {
            seed: kp.seed,
            createTime: Date.now(),
            delegations: [],
          },
        ],
      }
      state.profileLoadStates[principal] = 'unavailable'

      const didUpdate = await actions.updateAccountProfile(principal, {name: 'Should Not Publish'})

      expect(didUpdate).toBe(false)
      expect(state.error).toBe('Current profile data is temporarily unavailable. Retry once it finishes loading.')
      expect(published.length).toBe(0)
      expect(state.profiles[principal]).toBeUndefined()
      expect(state.profileLoadStates[principal]).toBe('unavailable')
    })
  })

  describe('deleteAccount', () => {
    test('removes account and related delegations, and updates indexes', async () => {
      const saveVaultDataCalls: unknown[] = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      const {vaultData} = await makeVaultState(3)

      // Add extra cross-delegation to account 1 for richer coverage.
      const extraCap = await blobs.createCapability(
        blobs.generateNobleKeyPair(), // issuer doesn't matter for this test
        blobs.generateNobleKeyPair().principal,
        'WRITER',
        0,
      )
      vaultData.accounts[1]!.delegations.push({
        clientId: '1b',
        createTime: 0,
        deviceType: 'mobile',
        capability: {
          cid: extraCap.cid,
          delegate: extraCap.decoded.delegate,
        },
      })

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = vaultData
      state.selectedAccountIndex = 1

      const kp2 = blobs.nobleKeyPairFromSeed(state.vaultData!.accounts[1]!.seed)
      const principal2 = blobs.principalToString(kp2.principal)
      await actions.deleteAccount(principal2)

      expect(state.vaultData!.accounts.length).toBe(2)
      // They don't have stored profiles anymore, skip name tests

      expect(state.selectedAccountIndex).toBe(0)
      expect(saveVaultDataCalls.length).toBe(1)
    })

    test('records deletion tombstone in deletedAccounts before removing account', async () => {
      const client = createMockClient({
        saveVault: async () => ({success: true}),
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      const {vaultData, principals} = await makeVaultState(1)

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = vaultData
      state.selectedAccountIndex = 0

      const principal = principals[0]!

      await actions.deleteAccount(principal)

      expect(state.vaultData!.accounts.length).toBe(0)
      expect(state.vaultData!.deletedAccounts).toBeDefined()
      expect(state.vaultData!.deletedAccounts![principal]).toBeGreaterThan(0)
    })

    test('a labelled account is tombstoned under its principal, not its label', async () => {
      const client = createMockClient({saveVault: async () => ({success: true})})
      const {state, actions} = createStore(client, createMockBlockstore())
      const kp = blobs.generateNobleKeyPair()
      const principal = blobs.principalToString(kp.principal)

      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = {
        version: 2,
        accounts: [{name: 'main', seed: kp.seed, createTime: 1, delegations: []}],
      }
      state.selectedAccountIndex = 0

      await actions.deleteAccount(principal)

      expect(state.vaultData!.accounts).toHaveLength(0)
      expect(Object.keys(state.vaultData!.deletedAccounts!)).toEqual([principal])
    })
  })

  describe('reorderAccount', () => {
    test('moves account correctly, shifts selection and delegations', async () => {
      const saveVaultDataCalls: unknown[] = []
      const client = createMockClient({
        saveVault: async (req) => {
          saveVaultDataCalls.push(req)
          return {success: true}
        },
      })
      const {state, actions} = createStore(client, createMockBlockstore())

      const {vaultData, principals} = await makeVaultState(3)
      state.decryptedDEK = new Uint8Array(32)
      state.vaultData = vaultData
      state.selectedAccountIndex = 0

      // Move index 0 to index 2
      await actions.reorderAccount(principals[0]!, principals[2]!)

      expect(state.vaultData!.accounts.length).toBe(3)
      // Name properties no longer stored on vault accounts.

      // The selected account was 0 ("Acc 0"). It moved to index 2.
      expect(state.selectedAccountIndex).toBe(2)

      // Delegations correctly follow their respective accounts
      expect(state.vaultData!.accounts[0]!.delegations[0]!.clientId).toBe('1')
      expect(state.vaultData!.accounts[1]!.delegations[0]!.clientId).toBe('2')
      expect(state.vaultData!.accounts[2]!.delegations[0]!.clientId).toBe('0')

      expect(saveVaultDataCalls.length).toBe(1)
    })
  })
})

describe('delegation flow', () => {
  const originalLocation = window.location
  let serverAccount: Account

  /** A client whose server returns the account that `setupDelegationState` creates. */
  function createDelegationClient(overrides: Parameters<typeof createMockClient>[0] = {}) {
    return createMockClient({
      getAccount: async () => serverAccount,
      saveVault: async () => ({success: true}),
      ...overrides,
    })
  }

  async function readCallbackData() {
    const data = new URL(window.location.href).searchParams.get('data')!
    return cbor.decode<{profile?: blobs.Profile; profileCid?: CID}>(await decompress(base64.decode(data)))
  }

  async function makeSignedDelegationUrl(
    clientId = 'https://example.com',
    redirectUri = 'https://example.com/callback',
    vaultOrigin = 'https://example.com',
    emailPrevalidation = false,
  ) {
    const keyPair = (await crypto.subtle.generateKey('Ed25519' as unknown as AlgorithmIdentifier, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
    const sessionKeyPrincipal = blobs.principalToString(blobs.principalFromEd25519(publicKeyRaw))
    const state = 'AAAAAAAAAAAAAAAAAAAAAA'
    const ts = Date.now()
    const unsignedUrl = new URL(`${vaultOrigin}/delegate`)
    unsignedUrl.searchParams.set('client_id', clientId)
    unsignedUrl.searchParams.set('redirect_uri', redirectUri)
    unsignedUrl.searchParams.set('session_key', sessionKeyPrincipal)
    unsignedUrl.searchParams.set('state', state)
    unsignedUrl.searchParams.set('ts', String(ts))
    if (emailPrevalidation) unsignedUrl.searchParams.set('email_prevalidation', '1')
    const payload = new TextEncoder().encode(unsignedUrl.toString())
    const proof = new Uint8Array(
      await crypto.subtle.sign(
        'Ed25519' as unknown as AlgorithmIdentifier,
        keyPair.privateKey,
        payload as ArrayBufferView<ArrayBuffer>,
      ),
    )
    const proofBase64 = base64.encode(proof)
    const delimiter = unsignedUrl.search ? '&' : '?'
    const url = new URL(`${unsignedUrl.toString()}${delimiter}proof=${encodeURIComponent(proofBase64)}`)
    return {url, state}
  }

  async function setupDelegationState(
    store: ReturnType<typeof createStore>,
    delegationUrl: URL,
    blockstore: {put: (cid: any, data: Uint8Array, area: HMArea) => Promise<void>},
  ) {
    store.actions.parseDelegationFromUrl(delegationUrl)

    const kp = blobs.generateNobleKeyPair()
    const ts = Date.now()
    const profile = await blobs.createProfile(kp, {name: 'Test'}, ts)

    // Pre-populate the blockstore so completeDelegation can fetch the profile blob.
    await blockstore.put(profile.cid, profile.data, {space: 'z6Mkfixture', area: 'public'})
    serverAccount = new Account({
      id: blobs.principalToString(kp.principal),
      profile: new Profile({name: 'Test', version: profile.cid.toString()}),
    })

    store.state.decryptedDEK = new Uint8Array(32)
    store.state.vaultData = {
      version: 2,
      accounts: [
        {
          seed: kp.seed,
          createTime: ts,
          delegations: [],
        },
      ],
    }
    store.state.selectedAccountIndex = 0
    store.state.vaultVersion = 0
    store.state.relyingPartyOrigin = 'https://example.com'
    store.state.profiles[blobs.principalToString(kp.principal)] = {
      name: profile.decoded.name,
      avatar: profile.decoded.avatar,
      description: profile.decoded.description,
    }

    return {kp, profile}
  }

  beforeEach(() => {
    // @ts-expect-error
    delete window.location
    // @ts-expect-error
    window.location = {
      href: '',
      pathname: '/',
      origin: 'https://example.com',
    }
  })

  afterEach(() => {
    window.location = originalLocation as any
  })

  test('completes delegation with signed protocol request and redirects with state', async () => {
    const saveVaultDataCalls: unknown[] = []
    const client = createDelegationClient({
      saveVault: async (req) => {
        saveVaultDataCalls.push(req)
        return {success: true}
      },
    })
    const bs = createMockBlockstore()
    const store = createStore(client, bs, '', 'https://notify.example.com')
    const request = await makeSignedDelegationUrl()
    await setupDelegationState(store, request.url, bs)

    const didDelegate = await store.actions.completeDelegation()

    expect(didDelegate).toBe(true)
    expect(saveVaultDataCalls.length).toBe(1)
    expect(window.location.href).toContain('https://example.com/callback')
    expect(window.location.href).toContain('data=')
    expect(window.location.href).toContain(`state=${request.state}`)
    const redirectUrl = new URL(window.location.href)
    const callbackData = cbor.decode<{
      notifyServerUrl: string
      profile: blobs.Profile
      profileCid: CID
    }>(await decompress(base64.decode(redirectUrl.searchParams.get('data')!)))
    expect(callbackData.notifyServerUrl).toBe('https://notify.example.com')
    expect(callbackData.profile.type).toBe('Profile')
    expect(callbackData.profile.name).toBe('Test')
    expect(blobs.encode(callbackData.profile).cid.toString()).toBe(callbackData.profileCid.toString())
    expect(store.state.vaultData!.accounts[0]!.delegations.length).toBe(1)
    expect(store.state.vaultData!.accounts[0]!.delegations[0]!.deviceType).toBeDefined()
    expect(store.state.delegationRequest).toBeNull()
    expect(store.state.delegationConsented).toBe(false)
    expect(store.state.error).toBe('')
  })

  test('reuses the signed profile without signing a new one on every sign-in', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    const {profile} = await setupDelegationState(store, (await makeSignedDelegationUrl()).url, bs)
    const put = spyOn(bs, 'put')

    for (let signIn = 0; signIn < 2; signIn++) {
      store.actions.parseDelegationFromUrl((await makeSignedDelegationUrl()).url)
      expect(await store.actions.completeDelegation()).toBe(true)
      expect((await readCallbackData()).profileCid?.toString()).toBe(profile.cid.toString())
    }

    const storedTypes = put.mock.calls.map(([, data]) => cbor.decode<blobs.Blob>(data).type)
    expect(storedTypes).toEqual(['Capability', 'Capability'])
  })

  test('sends the newest signed profile unchanged when the vault has old profile data', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    const {kp} = await setupDelegationState(store, (await makeSignedDelegationUrl()).url, bs)

    // Edited elsewhere, with a field this vault doesn't know about.
    const edited = blobs.encode(
      await blobs.sign(kp, {
        type: 'Profile',
        signer: kp.principal,
        sig: new Uint8Array(64),
        ts: Date.now() + 1,
        name: 'New name',
        futureField: 'keep me',
      } as blobs.Profile),
    )
    await bs.put(edited.cid, edited.data, {space: 'z6Mkfixture', area: 'public'})
    serverAccount.profile = new Profile({name: 'New name', version: edited.cid.toString()})

    expect(await store.actions.completeDelegation()).toBe(true)

    const {profile, profileCid} = await readCallbackData()
    expect(profileCid?.toString()).toBe(edited.cid.toString())
    expect(blobs.encode(profile!).data).toEqual(edited.data)
    expect(profile!.futureField).toBe('keep me')
    expect(blobs.verify(profile!)).toBe(true)
  })

  test('signs in without a profile when the server does not return its version', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    await setupDelegationState(store, (await makeSignedDelegationUrl()).url, bs)
    serverAccount.profile!.version = ''

    expect(await store.actions.completeDelegation()).toBe(true)
    const callbackData = await readCallbackData()
    expect(callbackData.profile).toBeUndefined()
    expect(callbackData.profileCid).toBeUndefined()
  })

  test('signs in without a profile when its blob cannot be loaded', async () => {
    const bs = createMockBlockstore({
      get: async () => {
        throw new Error('block not found')
      },
    })
    const store = createStore(createDelegationClient(), bs)
    await setupDelegationState(store, (await makeSignedDelegationUrl()).url, bs)
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})

    expect(await store.actions.completeDelegation()).toBe(true)
    expect((await readCallbackData()).profile).toBeUndefined()
    consoleErrorSpy.mockRestore()
  })

  test('does not complete delegation when the account has no profile', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    await setupDelegationState(store, (await makeSignedDelegationUrl()).url, bs)
    serverAccount.profile = undefined

    expect(await store.actions.completeDelegation()).toBe(false)
    expect(store.state.error).toContain('Selected account profile is unavailable')
    expect(window.location.href).toBe('')
  })

  test('sends signed email proof only to opted-in clients and only in the callback fragment', async () => {
    const signer = blobs.generateNobleKeyPair()
    const emailProof = {
      email: 'owner@example.com',
      host: 'https://example.com',
      signer: base64.encode(signer.principal),
      sig: base64.encode(new Uint8Array(64)),
    }
    for (const optIn of [false, true]) {
      const bs = createMockBlockstore()
      const store = createStore(createDelegationClient({saveVault: async () => ({success: true})}), bs)
      const request = await makeSignedDelegationUrl(
        'https://example.com',
        'https://example.com/callback',
        'https://example.com',
        optIn,
      )
      await setupDelegationState(store, request.url, bs)
      store.state.emailPrevalidation = emailProof
      expect(await store.actions.completeDelegation()).toBe(true)
      const callback = new URL(window.location.href)
      const publicData = cbor.decode<any>(await decompress(base64.decode(callback.searchParams.get('data')!)))
      expect(publicData.emailPrevalidation).toBeUndefined()
      expect(callback.searchParams.has('email_prevalidation')).toBe(false)
      const encoded = new URLSearchParams(callback.hash.slice(1)).get('email_prevalidation')
      if (optIn) expect(cbor.decode<typeof emailProof>(base64.decode(encoded!))).toEqual(emailProof)
      else expect(encoded).toBeNull()
    }
  })

  test('omits email proof from a different Vault without blocking delegation', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient({saveVault: async () => ({success: true})}), bs)
    const request = await makeSignedDelegationUrl(
      'https://example.com',
      'https://example.com/callback',
      'https://example.com',
      true,
    )
    await setupDelegationState(store, request.url, bs)
    const signer = blobs.generateNobleKeyPair()
    store.state.emailPrevalidation = {
      email: 'owner@example.com',
      host: 'https://other-vault.example.com',
      signer: base64.encode(signer.principal),
      sig: base64.encode(new Uint8Array(64)),
    }
    expect(await store.actions.completeDelegation()).toBe(true)
    expect(new URL(window.location.href).hash).toBe('')
  })

  test('uses the vault notification server URL override during delegation completion', async () => {
    const bs = createMockBlockstore()
    const store = createStore(
      createDelegationClient({
        saveVault: async () => ({success: true}),
      }),
      bs,
      '',
      'https://notify.default.example.com',
    )
    const request = await makeSignedDelegationUrl()
    await setupDelegationState(store, request.url, bs)
    store.state.vaultData!.notificationServerUrl = 'https://notify.custom.example.com'

    await store.actions.completeDelegation()

    const redirectUrl = new URL(window.location.href)
    const callbackData = cbor.decode<{notifyServerUrl: string}>(
      await decompress(base64.decode(redirectUrl.searchParams.get('data')!)),
    )

    expect(callbackData.notifyServerUrl).toBe('https://notify.custom.example.com')
  })

  test('surfaces serialization errors and does not redirect during delegation completion', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    const request = await makeSignedDelegationUrl()
    await setupDelegationState(store, request.url, bs)

    const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const serializeSpy = spyOn(vault, 'serialize').mockRejectedValueOnce(new Error('dag-cbor failed'))

    await store.actions.completeDelegation()

    expect(store.state.error).toContain('dag-cbor failed')
    expect(store.state.delegationRequest).not.toBeNull()
    expect(window.location.href).toBe('')
    serializeSpy.mockRestore()
    consoleErrorSpy.mockRestore()
  })

  test('rejects tampered proof during delegation completion', async () => {
    const bs = createMockBlockstore()
    const store = createStore(createDelegationClient(), bs)
    const request = await makeSignedDelegationUrl()
    request.url.searchParams.set('proof', 'bad-proof')
    await setupDelegationState(store, request.url, bs)

    const didDelegate = await store.actions.completeDelegation()

    expect(didDelegate).toBe(false)
    expect(store.state.error).toContain('Invalid proof signature encoding')
  })

  test('cancelDelegation redirects with error param', async () => {
    const {state, actions} = createStore(createMockClient(), createMockBlockstore())
    const sessionKeyPair = blobs.generateNobleKeyPair()

    state.delegationRequest = {
      originalUrl:
        'https://example.com/vault/delegate?client_id=https%3A%2F%2Fexample.com&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback&session_key=missing&state=AAAAAAAAAAAAAAAAAAAAAA&ts=1700000000000&proof=cA',
      clientId: 'https://example.com',
      redirectUri: 'https://example.com/callback',
      sessionKeyPrincipal: blobs.principalToString(sessionKeyPair.principal),
      state: 'AAAAAAAAAAAAAAAAAAAAAA',
      requestTs: Date.now(),
      proof: 'cA',
      vaultOrigin: 'https://example.com',
    }

    actions.cancelDelegation()

    expect(window.location.href).toContain('https://example.com/callback')
    expect(window.location.href).toContain('error=access_denied')
    expect(state.delegationRequest).toBeNull()
    expect(state.delegationConsented).toBe(false)
  })
})

describe('vault connection flow', () => {
  const originalLocation = window.location
  const connectToken = base64.encode(new Uint8Array(32).fill(7))

  beforeEach(() => {
    // @ts-expect-error
    delete window.location
    // @ts-expect-error
    window.location = {
      href: 'https://example.com/vault/connect',
      origin: 'https://example.com',
      pathname: '/vault/connect',
    }
  })

  afterEach(() => {
    window.location = originalLocation as any
  })

  async function expectedVaultConnectId() {
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', base64.decode(connectToken) as Uint8Array<ArrayBuffer>),
    )
    return base64.encode(digest)
  }

  test('parses fragment, posts encrypted Vault Connect payload, and registers secret credential', async () => {
    const registerRequests: Array<{authKey: string; wrappedDEK: string}> = []
    const vaultConnectRequests: Array<{connectId: string; payload: string}> = []

    const {state, actions, navigator} = createStore(
      createMockClient({
        addSecretCredential: async (req) => {
          registerRequests.push(req)
          return {success: true, credentialId: 'secret-credential'}
        },
        putVaultConnect: async (req) => {
          vaultConnectRequests.push(req)
          return {success: true, expireTime: Date.now() + 120_000}
        },
      }),
      createMockBlockstore(),
    )
    const navigate = mock()
    navigator.setNavigate(navigate)
    const dek = new Uint8Array(64).fill(9)
    state.decryptedDEK = dek
    state.session = {
      authenticated: true,
      relyingPartyOrigin: 'https://example.com',
      userId: 'user-123',
    }

    actions.parseVaultConnectionFromUrl(`https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`)

    await actions.completeVaultConnection()

    expect(registerRequests).toHaveLength(1)
    expect(vaultConnectRequests).toHaveLength(1)
    expect(vaultConnectRequests[0]?.connectId).toBe(await expectedVaultConnectId())

    const plaintext = await localCrypto.decrypt(
      base64.decode(vaultConnectRequests[0]!.payload),
      base64.decode(connectToken),
    )
    const connectPayload = JSON.parse(new TextDecoder().decode(plaintext))
    expect(connectPayload).toMatchObject({
      vaultUrl: 'https://example.com/vault',
      userId: 'user-123',
      credentialId: 'secret-credential',
    })
    expect(registerRequests[0]?.authKey).toBe(
      base64.encode(await localCrypto.deriveSecretCredentialAuthKey(base64.decode(connectPayload.secret))),
    )
    const decryptedDEK = await localCrypto.decrypt(
      base64.decode(registerRequests[0]!.wrappedDEK),
      base64.decode(connectPayload.secret),
    )
    expect(Array.from(decryptedDEK)).toEqual(Array.from(dek))
    expect(state.vaultConnectionRequest).toBeNull()
    expect(state.error).toBe('')
    expect(navigate).toHaveBeenCalledWith('/connect/success')
  })

  test('scrubs connect token fragment after parsing connection request', () => {
    const replaceState = spyOn(window.history, 'replaceState').mockImplementation(() => undefined)
    try {
      const {state, actions} = createStore(createMockClient(), createMockBlockstore())
      // @ts-expect-error
      window.location = {
        href: `https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`,
        origin: 'https://example.com',
        pathname: '/vault/connect',
        hash: `#token=${encodeURIComponent(connectToken)}`,
      }

      actions.parseVaultConnectionFromUrl(window.location.href)

      expect(state.vaultConnectionRequest).toEqual({connectToken})
      expect(replaceState).toHaveBeenCalledWith(window.history.state, '', 'https://example.com/vault/connect')
    } finally {
      replaceState.mockRestore()
    }
  })

  test('surfaces missing token validation errors', () => {
    const {state, actions} = createStore(createMockClient(), createMockBlockstore())

    actions.parseVaultConnectionFromUrl('https://example.com/vault#callback=http%3A%2F%2F127.0.0.1%3A7777')

    expect(state.vaultConnectionRequest).toBeNull()
    expect(state.error).toContain('Invalid vault connection fragment')
  })

  function createSignedUpStore() {
    const putVaultConnect = mock(async () => ({success: true, expireTime: Date.now() + 120_000}))
    const store = createStore(
      createMockClient({
        addSecretCredential: async () => ({success: true, credentialId: 'secret-credential'}),
        putVaultConnect,
      }),
      createMockBlockstore(),
    )
    const navigate = mock()
    store.navigator.setNavigate(navigate)
    store.state.decryptedDEK = new Uint8Array(64).fill(9)
    store.state.session = {authenticated: true, relyingPartyOrigin: 'https://example.com', userId: 'user-123'}
    return {...store, navigate, putVaultConnect}
  }

  test('connects the desktop app right after sign-up when it brings its own identities', async () => {
    const {state, actions, navigate, putVaultConnect} = createSignedUpStore()
    actions.parseVaultConnectionFromUrl(
      `https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}&localAccounts=1`,
    )
    expect(state.vaultConnectionRequest).toEqual({connectToken, hasLocalAccounts: true})

    await actions.continueAfterSecuring()

    expect(putVaultConnect).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/connect/success')
    expect(navigate).not.toHaveBeenCalledWith('/profile/create')
  })

  test('asks for a profile after sign-up when the desktop app has no identities of its own', async () => {
    const {actions, navigate, putVaultConnect} = createSignedUpStore()
    actions.parseVaultConnectionFromUrl(`https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`)

    await actions.continueAfterSecuring()

    expect(putVaultConnect).not.toHaveBeenCalled()
    expect(navigate).toHaveBeenCalledWith('/profile/create')
  })

  test('keeps pending request when mailbox post fails', async () => {
    const addSecretCredential = mock(async () => ({success: true, credentialId: 'secret-credential'}))
    const putVaultConnect = mock(async () => {
      throw new Error('mailbox unavailable')
    })
    const {state, actions} = createStore(
      createMockClient({
        addSecretCredential,
        putVaultConnect,
      }),
      createMockBlockstore(),
    )
    state.decryptedDEK = new Uint8Array(64)
    state.session = {
      authenticated: true,
      relyingPartyOrigin: 'https://example.com',
      userId: 'user-123',
    }
    actions.parseVaultConnectionFromUrl(`https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`)

    await actions.completeVaultConnection()

    expect(addSecretCredential).toHaveBeenCalledTimes(1)
    expect(putVaultConnect).toHaveBeenCalledTimes(1)
    expect(state.vaultConnectionRequest).toMatchObject({
      connectToken,
      pendingCredential: {
        credentialId: 'secret-credential',
      },
    })
    expect(state.error).toContain('mailbox unavailable')
  })

  test('reuses pending secret credential on Vault Connect retry', async () => {
    const addSecretCredential = mock(async () => ({success: true, credentialId: 'secret-credential'}))
    const vaultConnectRequests: Array<{connectId: string; payload: string}> = []
    let failNextPost = true
    const {state, actions, navigator} = createStore(
      createMockClient({
        addSecretCredential,
        putVaultConnect: async (req) => {
          vaultConnectRequests.push(req)
          if (failNextPost) {
            failNextPost = false
            throw new Error('mailbox unavailable')
          }
          return {success: true, expireTime: Date.now() + 120_000}
        },
      }),
      createMockBlockstore(),
    )
    const navigate = mock()
    navigator.setNavigate(navigate)
    state.decryptedDEK = new Uint8Array(64)
    state.session = {
      authenticated: true,
      relyingPartyOrigin: 'https://example.com',
      userId: 'user-123',
    }
    actions.parseVaultConnectionFromUrl(`https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`)

    await actions.completeVaultConnection()
    const pendingCredential = state.vaultConnectionRequest?.pendingCredential
    expect(pendingCredential).toBeDefined()

    await actions.completeVaultConnection()

    expect(addSecretCredential).toHaveBeenCalledTimes(1)
    expect(vaultConnectRequests).toHaveLength(2)
    const firstPlaintext = await localCrypto.decrypt(
      base64.decode(vaultConnectRequests[0]!.payload),
      base64.decode(connectToken),
    )
    const secondPlaintext = await localCrypto.decrypt(
      base64.decode(vaultConnectRequests[1]!.payload),
      base64.decode(connectToken),
    )
    expect(JSON.parse(new TextDecoder().decode(firstPlaintext))).toEqual(
      JSON.parse(new TextDecoder().decode(secondPlaintext)),
    )
    expect(state.vaultConnectionRequest).toBeNull()
    expect(state.error).toBe('')
    expect(navigate).toHaveBeenCalledWith('/connect/success')
  })

  test('cancel clears the pending desktop connection flow', () => {
    const {state, actions, navigator} = createStore(createMockClient(), createMockBlockstore())
    const navigate = mock()
    navigator.setNavigate(navigate)

    actions.parseVaultConnectionFromUrl(`https://example.com/vault/connect#token=${encodeURIComponent(connectToken)}`)
    actions.cancelVaultConnection()

    expect(state.vaultConnectionRequest).toBeNull()
    expect(state.error).toBe('')
    expect(navigate).toHaveBeenCalledWith('/')
  })
})
