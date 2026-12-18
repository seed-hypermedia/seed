import * as api from '@/api'
import {code as cborCodec} from '@ipld/dag-cbor'
import * as base64 from '@seed-hypermedia/client/base64'
import * as encryption from '@seed-hypermedia/client/encryption'
import * as keyfile from '@seed-hypermedia/client/keyfile'
import * as blobs from '@shm/shared/blobs'
import * as areas from '@seed-hypermedia/client/areas'
import * as cbor from '@shm/shared/cbor'
import * as hmauth from '@shm/shared/hmauth'
import {normalizeNotifyServiceUrl, notifyServiceOrigin} from '@shm/shared/notify-url'
import * as joinedSite from '@shm/shared/publish-default-joined-site'
import * as sharedPassword from '@shm/ui/components/password-input'
import * as webauthn from '@simplewebauthn/browser'
import {CID} from 'multiformats/cid'
import {code as rawCodec} from 'multiformats/codecs/raw'
import {sha256} from 'multiformats/hashes/sha2'
import {createContext, useContext} from 'react'
import {proxy, useSnapshot} from 'valtio'
import * as accountMnemonic from './account-mnemonic'
import {APIError} from './api-client'
import type {Blockstore} from './blockstore'
import * as localCrypto from './crypto'
import * as notificationApi from './notification-api'
import type {AccountProfileSummary, ProfileLoadState} from './profile'
import * as vault from './vault'

// The signed request is public protocol data, never vault keys or credentials.
const PENDING_DELEGATION_KEY = 'seed-vault-pending-delegation'

function clearPendingDelegation() {
  try {
    window.sessionStorage.removeItem(PENDING_DELEGATION_KEY)
  } catch {
    // Storage can be unavailable; the in-memory flow still works.
  }
}

// A site request is public protocol data too: an account, a site URL, and where to return.
const PENDING_SITE_REQUEST_KEY = 'seed-vault-pending-site-request'

function clearPendingSiteRequest() {
  try {
    window.sessionStorage.removeItem(PENDING_SITE_REQUEST_KEY)
  } catch {
    // Storage can be unavailable; the in-memory flow still works.
  }
}

export interface SessionInfo {
  authenticated: boolean
  relyingPartyOrigin: string
  userId?: string
  email?: string
  credentials?: {
    password?: true
    passkey?: true
    recoveryWords?: true
  }
}

type VaultConnectionRequest = {
  connectToken: string
  siteName?: string
  hasLocalAccounts?: true
  pendingCredential?: {
    credentialId: string
    secret: string
  }
}

/**
 * Returns the route to continue a pending external flow after auth or profile setup completes.
 */
export function getPendingFlowPath(
  state: Pick<AppState, 'delegationRequest' | 'vaultConnectionRequest'> & {
    returnToPath?: string
    siteRequest?: AppState['siteRequest']
  },
): string {
  if (state.delegationRequest) {
    return '/delegate'
  }
  if (state.siteRequest) {
    return hmauth.SITE_PATH
  }
  if (state.vaultConnectionRequest) {
    return '/connect'
  }
  if (state.returnToPath && state.returnToPath !== '/') {
    return state.returnToPath
  }
  return '/'
}

/**
 * sessionStorage marker set just before an enterprise vault hands a direct
 * visit to the site's sign-in page. The site sends a browser it already knows
 * straight back; the marker tells the vault not to send it out again.
 */
const SITE_SIGN_IN_RETURN_KEY = 'vault:site-sign-in-return'

/** Records that the next load of this tab comes back from the site's sign-in. */
export function markSiteSignInReturn(): void {
  try {
    window.sessionStorage.setItem(SITE_SIGN_IN_RETURN_KEY, '1')
  } catch {
    // Storage unavailable: the vault simply offers its own sign-in next time.
  }
}

/** Reads and clears the marker; true when this page load returns from the site's sign-in. */
export function consumeSiteSignInReturn(): boolean {
  try {
    const marked = window.sessionStorage.getItem(SITE_SIGN_IN_RETURN_KEY) === '1'
    if (marked) window.sessionStorage.removeItem(SITE_SIGN_IN_RETURN_KEY)
    return marked
  } catch {
    return false
  }
}

/**
 * The site's sign-in page with an invitation attached. The site starts the
 * delegation from there and sends the person back to the vault, which creates
 * the account and completes that delegation, so the invitee ends up signed in
 * to the site. `webBaseUrl` is '' when the site is this same origin.
 */
export function siteInviteSignInUrl(inviteCode: string, inviteEmail: string, webBaseUrl = ''): string {
  const site = (webBaseUrl || window.location.origin).replace(/\/$/, '')
  const params = new URLSearchParams({invite: inviteCode})
  if (inviteEmail) params.set('email', inviteEmail)
  return `${site}/hm/sign-in?${params.toString()}`
}

/**
 * Where the invited-user flow stands once `?invite=` is in the URL:
 * `checking` while the code is looked up, `valid`/`invalid` after, `failed`
 * when the lookup itself could not complete (network, server error).
 */
export type InviteStatus = 'none' | 'checking' | 'valid' | 'invalid' | 'failed'

/** Creates the initial state for the store. */
function initialState(
  backendHttpBaseUrl = '',
  notificationServerUrl = '',
  webBaseUrl = '',
  inviteOnly = false,
  relyingPartyName = '',
) {
  return {
    email: '',
    /** Whether the server requires an invitation code to create an account. */
    inviteOnly,
    /** Human-readable relying-party name from the server config ('' = unknown). */
    relyingPartyName,
    /** Invitation code from `?invite=` in the URL or pasted by the user. */
    inviteCode: '',
    /** Email the invitation is scoped to, from `?email=` or the lookup. */
    inviteEmail: '',
    /** Result of looking the invitation up; `none` outside the invited flow. */
    inviteStatus: 'none' as InviteStatus,
    password: '',
    passwordSalt: '',
    confirmPassword: '',
    verificationExpireTime: 0,
    resendAllowedTime: 0,
    error: '',
    loading: false,
    session: null as SessionInfo | null,
    decryptedDEK: null as Uint8Array | null,
    passkeySupported: false,
    platformAuthAvailable: false,
    userHasPassword: false,
    userHasPasskey: false,
    // Route to return to after sign-in/unlock, when the user arrived at a
    // protected page (e.g. /settings opened from the desktop app) while
    // signed out or locked.
    returnToPath: '',
    vaultData: null as vault.State | null,
    vaultVersion: 0,
    vaultLoaded: false,
    selectedAccountIndex: -1,
    creatingAccount: false,
    /** Recovery words shown during password sign-up, until the recovery credential is saved. */
    recoveryWords: [] as string[],
    /** Wrong passwords or recovery words entered since the last successful sign-in. */
    failedSignInAttempts: 0,
    newEmail: '', // For email change flow.
    sessionChecked: false,
    /** Active delegation request parsed from URL params. Null when not in delegation flow. */
    delegationRequest: null as hmauth.DelegationRequest | null,
    /** Whether the user has given consent for the current delegation. */
    delegationConsented: false,
    /** Active request to name the site of an account's space, parsed from URL params. */
    siteRequest: null as hmauth.SiteRequest | null,
    /** Pending Vault Connect request parsed from URL fragment. */
    vaultConnectionRequest: null as VaultConnectionRequest | null,
    /** Prevent duplicate Vault Connect completion calls. */
    vaultConnectionInProgress: false,
    /** Success notice shown after Vault Connect completes. */
    /** Server-configured relying party origin used by WebAuthn verification. */
    relyingPartyOrigin: '',
    /** Daemon base URL used for direct IPFS asset reads. */
    backendHttpBaseUrl,
    /** Public web reader base URL for "open profile" links ('' = same origin). */
    webBaseUrl,
    /** Notification server URL surfaced in the application footer. */
    notificationServerUrl,
    /** Signed email prevalidation from the vault server, used to skip email verification on the notify server. */
    emailPrevalidation: null as api.EmailPrevalidation | null,
    /** Cache of loaded profiles mapped by their principal */
    profiles: {} as Record<string, AccountProfileSummary>,
    /** Tracks degraded profile states so the UI can distinguish not found from temporary failures. */
    profileLoadStates: {} as Record<string, ProfileLoadState>,
  }
}

export type AppState = ReturnType<typeof initialState>

export interface Navigator {
  go(path: string): void
}

/**
 * The account's principal (its public key as a string). Accounts are identified by this, never by
 * name: the name is a label, and a label is neither unique nor equal to the key.
 */
function accountPrincipal(account: Pick<vault.Account, 'seed'>): string {
  return blobs.principalToString(blobs.nobleKeyPairFromSeed(account.seed).principal)
}

function getErrorMessage(error: unknown, fallback: string) {
  return (error instanceof Error ? error.message : '') || fallback
}

function isNetworkError(error: unknown) {
  if (!(error instanceof Error)) return false

  const message = error.message.toLowerCase()
  return (
    error instanceof TypeError ||
    message === 'load failed' ||
    message === 'failed to fetch' ||
    message.includes('networkerror') ||
    message.includes('network request failed')
  )
}

async function derivePasskeyWrapKey(
  registrationOptions: api.AddPasskeyStartResponse,
  registrationResponse: webauthn.RegistrationResponseJSON,
): Promise<Uint8Array | null> {
  const registrationPrfOutput = registrationResponse.clientExtensionResults as {
    prf?: localCrypto.PRFOutput
  }
  const registrationWrapKey = localCrypto.extractPRFKey(registrationPrfOutput.prf)
  if (registrationWrapKey) {
    return registrationWrapKey
  }

  try {
    const authenticationResponse = await webauthn.startAuthentication({
      optionsJSON: {
        challenge: base64.encode(crypto.getRandomValues(new Uint8Array(32))),
        rpId: registrationOptions.rp.id,
        allowCredentials: [
          {
            id: registrationResponse.id,
            type: 'public-key',
          },
        ],
        userVerification: 'required',
        extensions: {
          prf: {
            eval: {
              first: localCrypto.PRF_SALT,
            },
          },
        },
      } as Parameters<typeof webauthn.startAuthentication>[0]['optionsJSON'],
    })

    const authenticationPrfOutput = authenticationResponse.clientExtensionResults as {
      prf?: localCrypto.PRFOutput
    }
    return localCrypto.extractPRFKey(authenticationPrfOutput.prf)
  } catch (e) {
    console.warn('Failed to evaluate passkey PRF after registration:', e)
    return null
  }
}

function getVaultSaveErrorMessage(error: unknown) {
  if (isNetworkError(error)) {
    return "Couldn't reach the Vault backend to save your changes. Make sure the backend server is running and try again."
  }

  return getErrorMessage(error, 'Failed to save vault')
}

function getProfilePublishErrorMessage(error: unknown) {
  if (isNetworkError(error)) {
    return "Couldn't reach the Vault backend to publish your profile. Make sure the backend server is running and try again."
  }

  return getErrorMessage(error, 'Failed to update profile')
}

function getNotificationRegistrationErrorMessage(error: unknown) {
  if (isNetworkError(error)) {
    return "Your account was created, but the notification server couldn't be reached. You can connect notifications later."
  }

  return getErrorMessage(error, 'Your account was created, but notification registration failed.')
}

/**
 * The notify server as handed to a site on sign-in: its origin only. Every site version can use
 * that (older web builds append `/hm/api/notifications`, which notify still serves on its origin).
 */
function notifyServerUrlForCallback(notificationServerUrl: string): string {
  const normalized = normalizeNotifyServiceUrl(notificationServerUrl)
  if (!normalized) return ''
  try {
    return notifyServiceOrigin(normalized)
  } catch {
    return normalized
  }
}

function normalizeNotificationServerUrl(notificationServerUrl: string) {
  const trimmedNotificationServerUrl = notificationServerUrl.trim()
  if (!trimmedNotificationServerUrl) {
    return ''
  }

  return new URL(trimmedNotificationServerUrl).toString()
}

function normalizeBaseURL(rawURL: string, fieldName: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawURL)
  } catch {
    throw new Error(`Invalid ${fieldName}`)
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid ${fieldName}`)
  }
  if (!parsed.host) {
    throw new Error(`Invalid ${fieldName}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${fieldName}`)
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid ${fieldName}`)
  }

  const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  return `${parsed.protocol}//${parsed.host}${normalizedPath}`
}

/** Path prefix the vault SPA is served under; must match the router basename. */
export const VAULT_BASENAME = '/vault'

function getCurrentVaultBaseURL() {
  // Derived from the origin + fixed basename, NOT the current location path:
  // this runs from different routes (/connect, /profile/create) and the
  // desktop daemon rejects the payload if the URL doesn't match exactly.
  return normalizeBaseURL(new URL(VAULT_BASENAME, window.location.origin).toString(), 'current vault URL')
}

function parseVaultConnectionRequest(urlLike: URL | string): VaultConnectionRequest | null {
  const parsedURL = typeof urlLike === 'string' ? new URL(urlLike) : urlLike
  const fragment = parsedURL.hash.startsWith('#') ? parsedURL.hash.slice(1) : parsedURL.hash
  if (!fragment) {
    return null
  }

  const params = new URLSearchParams(fragment)
  const connectToken = (params.get('token') ?? '').trim()
  const callback = (params.get('callback') ?? '').trim()
  if (!connectToken && !callback) {
    return null
  }
  if (!connectToken) {
    throw new Error('Invalid vault connection fragment')
  }

  const siteName = (params.get('siteName') ?? '').trim().slice(0, 100)
  const hasLocalAccounts = params.get('localAccounts') === '1'

  return {
    connectToken,
    ...(siteName ? {siteName} : {}),
    ...(hasLocalAccounts ? {hasLocalAccounts: true as const} : {}),
  }
}

async function vaultConnectIDFromSecret(connectSecret: string): Promise<string> {
  const decodedSecret = base64.decode(connectSecret)
  if (decodedSecret.length !== 32) {
    throw new Error('Invalid vault connection token')
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(decodedSecret)))
  return base64.encode(digest)
}

async function encryptVaultConnectPayload(
  connectSecret: string,
  payload: {
    vaultUrl: string
    userId: string
    credentialId: string
    secret: string
  },
): Promise<string> {
  const decodedSecret = base64.decode(connectSecret)
  if (decodedSecret.length !== 32) {
    throw new Error('Invalid vault connection token')
  }
  const encodedPayload = new TextEncoder().encode(JSON.stringify(payload))
  return base64.encode(await localCrypto.encrypt(encodedPayload, decodedSecret))
}

/** sessionStorage key for recovery words that were shown but not yet saved as a credential. */
const RECOVERY_WORDS_STORAGE_KEY = 'vault-pending-recovery-words'

function clearStoredRecoveryWords() {
  try {
    sessionStorage.removeItem(RECOVERY_WORDS_STORAGE_KEY)
  } catch {
    // Storage unavailable: nothing was stored.
  }
}

function clearCurrentURLFragment() {
  if (typeof window === 'undefined' || !window.location.hash || typeof window.history?.replaceState !== 'function') {
    return
  }

  const scrubbed = new URL(window.location.href)
  scrubbed.hash = ''
  window.history.replaceState(window.history.state, '', scrubbed.toString())
}

/** Creates actions bound to a specific state proxy and client. */
function createActions(state: AppState, client: api.ClientInterface, navigator: Navigator, blockstore: Blockstore) {
  let pendingVaultLoad: Promise<void> | null = null
  let registrationVerificationPending = false
  let registrationVerified = false

  /** Registration request field carrying the invitation code, when one is set. */
  function inviteField(): {invite?: string} {
    const invite = state.inviteCode.trim()
    return invite ? {invite} : {}
  }

  async function ensurePasswordSalt() {
    if (state.passwordSalt) {
      return state.passwordSalt
    }

    const data = await client.preLogin({email: state.email})
    if (!data.exists || !data.salt) {
      throw new Error('Password login is not available for this account.')
    }

    state.passwordSalt = data.salt
    return data.salt
  }

  async function derivePasswordMaterial(password: string, salt: string) {
    const rootKey = await encryption.deriveKeyFromPassword(password, base64.decode(salt))
    const encryptionKey = await localCrypto.deriveEncryptionKey(rootKey)
    const authKey = await localCrypto.deriveAuthKey(rootKey)
    return {encryptionKey, authKey}
  }

  function getEffectiveNotificationServerUrl() {
    return state.vaultData?.notificationServerUrl?.trim() || state.notificationServerUrl
  }

  function setVaultNotificationServerUrl(notificationServerUrl: string | undefined) {
    if (!state.vaultData) {
      return
    }

    if (notificationServerUrl) {
      state.vaultData.notificationServerUrl = notificationServerUrl
    } else {
      delete state.vaultData.notificationServerUrl
    }
  }

  function isVaultDataResponse(vaultData: api.GetVaultResponse): vaultData is api.GetVaultDataResponse {
    return 'version' in vaultData
  }

  function getPasswordCredential(vaultData: api.GetVaultDataResponse): api.PasswordVaultCredential | null {
    const credential = vaultData.credentials.find((item) => item.kind === 'password')
    return credential?.kind === 'password' ? credential : null
  }

  function getPasskeyCredential(
    vaultData: api.GetVaultDataResponse,
    credentialId: string,
  ): api.PasskeyVaultCredential | null {
    const credential = vaultData.credentials.find(
      (item) => item.kind === 'passkey' && item.credentialId === credentialId,
    )
    return credential?.kind === 'passkey' ? credential : null
  }

  function cacheProfile(
    principal: string,
    profile: {
      name: string
      avatar?: string
      description?: string
    },
  ) {
    state.profiles[principal] = {
      name: profile.name,
      avatar: profile.avatar,
      description: profile.description,
    }
    delete state.profileLoadStates[principal]
  }

  /** Count a wrong password or recovery phrase. 5 failed
   * attempts sends the user to the no-recovery options. */
  function recordFailedSignIn() {
    state.failedSignInAttempts++
    if (state.failedSignInAttempts >= 5) {
      navigator.go('/login/no-recovery')
    }
  }

  // A Profile is always public, so its avatar goes into the account's public area with it.
  async function uploadAvatar(principal: blobs.Principal, avatarFile: File): Promise<string> {
    const data = new Uint8Array(await avatarFile.arrayBuffer())
    const cid = CID.createV1(rawCodec, await sha256.digest(data))
    await blockstore.put(cid, data, {space: blobs.principalToString(principal), area: 'public'})
    return `ipfs://${cid}`
  }

  /**
   * Publish a Profile that replaces `previous`, the account's current one, with `changes` applied.
   * Every field of `previous` the changes leave alone is carried over, including unknown ones.
   */
  async function publishProfile(
    signer: blobs.NobleKeyPair,
    changes: blobs.ProfileChanges,
    previous?: blobs.Profile,
    ts = Date.now(),
  ) {
    const encoded = await blobs.updateProfile(signer, previous, changes, ts)
    const principal = blobs.principalToString(signer.principal)
    await blockstore.put(encoded.cid, encoded.data, {space: principal, area: 'public'})
    cacheProfile(principal, {
      name: encoded.decoded.name!,
      avatar: encoded.decoded.avatar,
      description: encoded.decoded.description,
    })
    return {encoded, principal}
  }

  /**
   * Get an account from the server. On first load it may still be syncing in
   * from the remote vault, so retry a few times when it's not found.
   */
  async function fetchAccount(principal: string): Promise<api.GetAccountResponse> {
    const maxAttempts = 4
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.getAccount({id: principal})
      } catch (err) {
        const notFound = err instanceof APIError && err.statusCode === 404
        if (!notFound || attempt >= maxAttempts) throw err
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
      }
    }
  }

  /**
   * Load the account's current Profile blob, exactly as it was signed.
   *
   * This asks the server instead of using `state.profiles`, which may be out of date and
   * only has the fields we display. The server reads only Profiles signed by the account's
   * own key, which is what sites require. Returns undefined when the blob can't be loaded,
   * and the site then gets the Profile when it syncs the account.
   */
  async function loadSignedProfile(principal: blobs.Principal): Promise<blobs.Encoded<blobs.Profile> | undefined> {
    let account: api.GetAccountResponse
    try {
      account = await fetchAccount(blobs.principalToString(principal))
    } catch (err) {
      console.error('Failed to fetch profile', err)
      throw new Error('Selected account profile is unavailable')
    }
    if (!account.profile?.name) {
      throw new Error('Selected account profile is unavailable')
    }

    // Older servers don't return the version.
    if (!account.profile.version) return undefined

    try {
      const cid = CID.parse(account.profile.version)
      return blobs.decodeBlob<blobs.Profile>(await blockstore.get(cid), cid)
    } catch (err) {
      // Sites accept a sign-in without a Profile, so a missing blob shouldn't block it.
      console.error(`Failed to load profile blob ${account.profile.version}`, err)
      return undefined
    }
  }

  async function registerAccountOnNotificationServer(
    signer: blobs.NobleKeyPair,
    options: {includeEmail: boolean},
  ): Promise<void> {
    const notifyServiceHost = getEffectiveNotificationServerUrl().trim()
    if (!notifyServiceHost) {
      return
    }

    const notificationEmail = options.includeEmail ? state.session?.email?.trim() || state.email.trim() : ''
    await notificationApi.registerNotificationInbox(notifyServiceHost, signer)

    if (notificationEmail) {
      await notificationApi.setNotificationConfig(
        notifyServiceHost,
        signer,
        notificationEmail,
        state.emailPrevalidation,
      )
    }
  }

  type CreateAccountOptions = {
    notificationRegistration?: {
      includeEmail: boolean
    }
  }

  /**
   * Best-effort report of the vault's public account IDs to the server, so
   * the admin API can answer membership checks. Never blocks the UI.
   */
  async function syncVaultAccounts() {
    const userId = state.session?.userId
    const rpOrigin = state.relyingPartyOrigin
    if (!state.vaultData || !userId || !rpOrigin) {
      return
    }
    try {
      // Each claim is signed by the account key so the server can verify possession.
      const accounts = await Promise.all(
        state.vaultData.accounts.map(async (account) => {
          const kp = blobs.nobleKeyPairFromSeed(account.seed)
          const uid = blobs.principalToString(kp.principal)
          const message = new TextEncoder().encode(api.vaultAccountClaimMessage(rpOrigin, userId, uid))
          return {uid, createTime: account.createTime, signature: base64.encode(await kp.sign(message))}
        }),
      )
      await client.syncVaultAccounts({accounts})
    } catch (error) {
      console.warn('Failed to sync vault accounts:', error)
    }
  }

  async function hydrateVaultData(serverData?: api.GetVaultResponse) {
    if (!state.decryptedDEK) {
      return
    }

    const vaultResponse = serverData ?? (await client.getVault({}))
    if (!isVaultDataResponse(vaultResponse)) {
      return
    }

    const passwordCredential = getPasswordCredential(vaultResponse)
    if (passwordCredential) {
      state.passwordSalt = passwordCredential.salt
    }

    state.emailPrevalidation = vaultResponse.emailPrevalidation ?? null

    if (vaultResponse.encryptedData) {
      const encryptedData = base64.decode(vaultResponse.encryptedData)
      const decryptedData = await localCrypto.decrypt(encryptedData, state.decryptedDEK)
      state.vaultData = await vault.deserialize(decryptedData)

      if (state.vaultData.accounts.length === 1) {
        state.selectedAccountIndex = 0
      }
      if (state.vaultData.accounts.length === 0) {
        state.creatingAccount = true
      }
    } else {
      state.vaultData = vault.createEmpty()
      state.creatingAccount = true
    }

    state.vaultVersion = vaultResponse.version ?? 0
    state.vaultLoaded = true
    void syncVaultAccounts()
  }

  async function ensureVaultLoaded(serverData?: api.GetVaultResponse) {
    if (!state.decryptedDEK) {
      return
    }

    if (serverData) {
      const loadPromise = hydrateVaultData(serverData)
      pendingVaultLoad = loadPromise
      try {
        await loadPromise
      } finally {
        if (pendingVaultLoad === loadPromise) {
          pendingVaultLoad = null
        }
      }
      return
    }

    if (state.vaultLoaded) {
      return
    }

    if (pendingVaultLoad) {
      await pendingVaultLoad
      return
    }

    const loadPromise = hydrateVaultData()
    pendingVaultLoad = loadPromise
    try {
      await loadPromise
    } finally {
      if (pendingVaultLoad === loadPromise) {
        pendingVaultLoad = null
      }
    }
  }

  async function reloadVaultAfterConflict() {
    const freshVaultResponse = await client.getVault({})
    await ensureVaultLoaded(freshVaultResponse)
  }

  async function importAccount(loadKey: () => Promise<{publicKey: string; seed: Uint8Array}>) {
    if (!state.decryptedDEK) {
      state.error = 'Vault must be unlocked first'
      throw new Error(state.error)
    }

    state.loading = true
    state.error = ''

    if (!state.vaultLoaded) {
      try {
        await ensureVaultLoaded()
      } catch (e) {
        state.error = state.error || getErrorMessage(e, 'Failed to load vault')
        state.loading = false
        throw e
      }
    }

    const vaultData = state.vaultData ?? (state.vaultData = vault.createEmpty())
    const previousSelectedAccountIndex = state.selectedAccountIndex
    let insertedAccount = false

    try {
      const loaded = await loadKey()
      const alreadyExists = vaultData.accounts.some((candidate) => {
        return accountPrincipal(candidate) === loaded.publicKey
      })

      if (alreadyExists) {
        throw new Error(`Account ${loaded.publicKey} already exists in vault`)
      }

      const importedAccount: vault.Account = {
        name: loaded.publicKey,
        seed: loaded.seed,
        createTime: Date.now(),
        delegations: [],
      }

      vaultData.accounts.push(importedAccount)
      insertedAccount = true
      state.selectedAccountIndex = vaultData.accounts.length - 1

      try {
        await actions.saveVaultData()
      } catch (error) {
        if (!(error instanceof APIError) || error.statusCode !== 409) {
          throw error
        }

        // Discard our optimistic insertion before loading the remote accounts.
        vaultData.accounts.pop()
        insertedAccount = false
        state.selectedAccountIndex = previousSelectedAccountIndex
        await reloadVaultAfterConflict()
        const refreshedVaultData = state.vaultData ?? (state.vaultData = vault.createEmpty())
        const existingAccountIndex = refreshedVaultData.accounts.findIndex((candidate) => {
          return accountPrincipal(candidate) === loaded.publicKey
        })

        if (existingAccountIndex !== -1) {
          throw new Error(`Account ${loaded.publicKey} already exists in vault`)
        }

        refreshedVaultData.accounts.push(importedAccount)
        insertedAccount = true
        state.selectedAccountIndex = refreshedVaultData.accounts.length - 1
        await actions.saveVaultData()
      }
      return loaded.publicKey
    } catch (e) {
      if (insertedAccount) {
        state.vaultData.accounts.pop()
        state.selectedAccountIndex = previousSelectedAccountIndex
      }

      // Error is surfaced to the user via state.error; no console.error
      // to avoid noisy output in tests that intentionally trigger failures.
      state.error = state.error || getErrorMessage(e, 'Failed to import account')
      throw e
    } finally {
      state.loading = false
    }
  }

  const actions = {
    resetState() {
      Object.assign(
        state,
        initialState(
          state.backendHttpBaseUrl,
          state.notificationServerUrl,
          state.webBaseUrl,
          state.inviteOnly,
          state.relyingPartyName,
        ),
      )
    },

    /** Set the email being signed in with. Anything typed or shown for the previous email is cleared. */
    setEmail(email: string) {
      state.email = email
      state.password = ''
      state.error = ''
      state.failedSignInAttempts = 0
    },

    setInviteCode(inviteCode: string) {
      state.inviteCode = inviteCode
    },

    /**
     * Read the invitation code and email from `?invite=&email=` in the URL
     * (the link the admin API hands out). Returns whether a code was found;
     * the caller then runs `checkInvitation`. No-op when the parameter is absent.
     */
    parseInviteFromUrl(url: URL | string): boolean {
      const parsedURL = typeof url === 'string' ? new URL(url) : url
      const invite = (parsedURL.searchParams.get('invite') ?? '').trim()
      if (!invite) {
        return false
      }
      state.inviteCode = invite
      state.inviteStatus = 'checking'
      const email = (parsedURL.searchParams.get('email') ?? '').trim()
      if (email) {
        state.inviteEmail = email
        state.email = email
      }
      return true
    },

    /**
     * Look the invitation up on the server. The email it is scoped to wins
     * over whatever the link carried; an unknown or used code makes the
     * invited screen show a message instead of a form.
     */
    async checkInvitation() {
      const code = state.inviteCode.trim()
      if (!code) {
        state.inviteStatus = 'none'
        return
      }
      state.inviteStatus = 'checking'
      try {
        const invitation = await client.getInvitation({code})
        state.inviteEmail = invitation.email
        state.email = invitation.email
        state.inviteStatus = 'valid'
      } catch (e) {
        state.inviteStatus = e instanceof APIError && e.statusCode === 404 ? 'invalid' : 'failed'
      }
    },

    /** Invited user accepted: start registration for the invitation's email. */
    // The invitation link reached the person's inbox, so it already proves
    // the address: create the account at once, no second emailed code.
    async handleInvitedContinue() {
      if (state.inviteStatus !== 'valid' || !state.inviteEmail) {
        return
      }
      state.email = state.inviteEmail
      state.error = ''
      state.loading = true
      try {
        await client.registerInvited({email: state.email, invite: state.inviteCode.trim()})
        registrationVerified = true
        await actions.checkSession()
        navigator.go('/auth/choose')
      } catch (e) {
        state.error = (e as Error).message || 'Registration failed'
      } finally {
        state.loading = false
      }
    },

    setReturnToPath(path: string) {
      state.returnToPath = path
    },

    setPassword(password: string) {
      state.password = password
    },

    setConfirmPassword(confirmPassword: string) {
      state.confirmPassword = confirmPassword
    },

    setError(error: string) {
      state.error = error
    },

    async ensureProfileLoaded(principal: string) {
      if (state.profiles[principal]) return
      // Skip if a load is already in flight for this account.
      if (state.profileLoadStates[principal] === 'loading') return
      state.profileLoadStates[principal] = 'loading'

      try {
        const account = await fetchAccount(principal)
        const profile = account.profile

        delete state.profileLoadStates[principal]

        if (profile) {
          state.profiles[principal] = {
            name: profile.name || undefined,
            avatar: profile.icon || undefined,
            description: profile.description || undefined,
          }
        }
      } catch (err) {
        const notFound = err instanceof APIError && err.statusCode === 404
        state.profileLoadStates[principal] = notFound ? 'not_found' : 'unavailable'
        console.error('Failed to fetch profile', err)
      }
    },

    async checkSession() {
      try {
        const data = await client.getSession()
        state.relyingPartyOrigin = data.relyingPartyOrigin
        if (data.authenticated && data.email) {
          state.session = data
          state.email = data.email

          // Keep the pre-login credential flags in sync with the session, so
          // views like /login render the right auth options even when the user
          // arrives with a remembered session and never went through preLogin.
          state.userHasPassword = data.credentials?.password ?? false
          state.userHasPasskey = data.credentials?.passkey ?? false

          if (!data.credentials?.password && !data.credentials?.passkey) {
            navigator.go('/auth/choose')
          }
        }
      } catch (e) {
        console.error('Session check failed:', e)
      } finally {
        state.sessionChecked = true
        try {
          state.passkeySupported = localCrypto.isWebAuthnSupported()
          state.platformAuthAvailable = await localCrypto.isPlatformAuthenticatorAvailable()
        } catch (e) {
          console.warn('Passkey capability check failed:', e)
          state.passkeySupported = false
          state.platformAuthAvailable = false
        }
      }
    },

    async handlePreLogin({
      signInOnly = false,
      checkRegistration = false,
    }: {signInOnly?: boolean; checkRegistration?: boolean} = {}) {
      state.error = ''
      state.loading = true

      const email = state.inviteOnly ? state.email.trim().toLowerCase() : state.email
      state.email = email
      try {
        const data = await client.preLogin({email})
        // Ignore an answer for an address the user changed while the lookup was pending.
        if (state.email !== email) return false
        const hasPassword = data.credentials?.password ?? false
        const hasPasskey = data.credentials?.passkey ?? false

        // Signing in must never send registration email or create an account.
        if (signInOnly && (!data.exists || (!hasPassword && !hasPasskey))) {
          state.error = 'No sign-in method found for this email. Check the address or choose Create account.'
          return false
        }

        if (checkRegistration && (!data.exists || (!hasPassword && !hasPasskey))) return true

        if (data.exists) {
          state.userHasPassword = hasPassword
          state.userHasPasskey = hasPasskey
          state.passwordSalt = data.salt ?? ''

          if (!hasPassword && !hasPasskey) {
            await actions.handleStartRegistration()
            return
          }

          navigator.go('/login')
        } else {
          await actions.handleStartRegistration()
        }
      } catch (e) {
        if (state.email === email) {
          state.error = state.inviteOnly && e instanceof APIError ? e.message : 'Connection failed. Please try again.'
        }
      } finally {
        state.loading = false
      }
    },

    async handleStartRegistration() {
      state.error = ''
      state.loading = true

      try {
        const data = await client.registerStart({email: state.email, ...inviteField()})
        registrationVerified = false
        state.verificationExpireTime = data.expireTime
        state.resendAllowedTime = data.resendAllowedTime
        navigator.go('/verify/pending')
      } catch (e) {
        state.error = (e as Error).message || 'Registration failed'
      } finally {
        state.loading = false
      }
    },

    async handleRegisterVerify(code: string) {
      // Code completion and form submission may fire before the view rerenders.
      // Keep a consumed challenge closed until registration starts a new one.
      if (registrationVerificationPending || registrationVerified) return
      registrationVerificationPending = true
      state.loading = true
      state.error = ''

      try {
        await client.registerVerify({code, ...inviteField()})
        registrationVerified = true
        await actions.checkSession()
        navigator.go('/auth/choose')
      } catch (e) {
        state.error = (e as Error).message || 'Verification failed'
      } finally {
        registrationVerificationPending = false
        state.loading = false
      }
    },

    async handleSetPassword() {
      state.error = ''

      if (state.password !== state.confirmPassword) {
        state.error = 'Passwords do not match'
        return
      }

      if (localCrypto.getPasswordRules(state.password).some((rule) => !rule.met)) {
        state.error =
          'Password is too weak. Use at least 8 characters, one uppercase letter, and one number or special character.'
        return
      }
      if (sharedPassword.checkPasswordStrength(state.password) === 0) {
        state.error = 'Password is too weak. Add a lowercase letter, or make it at least 12 characters.'
        return
      }

      state.loading = true

      try {
        const salt = base64.encode(localCrypto.generatePasswordSalt())
        const {encryptionKey, authKey} = await derivePasswordMaterial(state.password, salt)
        const dek = localCrypto.generateDEK()
        const wrappedDEK = await localCrypto.encrypt(dek, encryptionKey)

        await client.addPassword({
          wrappedDEK: base64.encode(wrappedDEK),
          authKey: base64.encode(authKey),
          salt,
        })

        state.passwordSalt = salt
        state.decryptedDEK = dek
        await actions.loadVaultData()
        navigator.go('/recovery')
        await actions.checkSession()
      } catch (e) {
        console.error('Registration error:', e)
        state.error = (e as Error).message || 'Registration failed. Please try again.'
      } finally {
        state.loading = false
      }
    },

    /**
     * Load the current user's recovery words, generating them on first visit. They stay in
     * sessionStorage until the recovery credential is saved, so a refresh shows the same words.
     */
    prepareRecoveryWords() {
      if (state.recoveryWords.length > 0) return
      const userId = state.session?.userId ?? ''
      try {
        const stored = JSON.parse(sessionStorage.getItem(RECOVERY_WORDS_STORAGE_KEY) ?? 'null') as {
          userId: string
          words: string[]
        } | null
        if (stored?.userId === userId && localCrypto.isValidRecoveryPhrase(stored.words)) {
          state.recoveryWords = stored.words
          return
        }
      } catch {
        // Storage unavailable or corrupt: fall through and generate fresh words.
      }
      const words = localCrypto.generateRecoveryWords()
      try {
        sessionStorage.setItem(RECOVERY_WORDS_STORAGE_KEY, JSON.stringify({userId, words}))
      } catch {
        // Without storage a refresh shows new words, which is still safe as none are saved yet.
      }
      state.recoveryWords = words
    },

    /**
     * Seal the vault with the recovery words by registering the secret credential they derive, so
     * the words can unlock the vault later. Runs when the user downloads the words, or when they
     * confirm they saved them.
     */
    async saveRecoveryCredential(nextPath?: string) {
      if (!state.decryptedDEK) {
        state.error = 'Your vault is locked. Unlock it and try again.'
        return
      }
      state.error = ''
      state.loading = true
      try {
        const secret = await localCrypto.deriveRecoverySecret(state.recoveryWords)
        const [authKey, wrappedDEK] = await Promise.all([
          localCrypto.deriveSecretCredentialAuthKey(secret),
          localCrypto.encrypt(state.decryptedDEK, secret),
        ])
        await client.addSecretCredential({
          authKey: base64.encode(authKey),
          wrappedDEK: base64.encode(wrappedDEK),
          purpose: 'recovery',
        })
        // Keep the session in step, so the reminder to save recovery words goes away.
        if (state.session?.credentials) state.session.credentials.recoveryWords = true
        // While the user stays on the step, keep the recovery words.
        if (nextPath) {
          navigator.go(nextPath)
          clearStoredRecoveryWords()
          state.recoveryWords = []
        }
      } catch (e) {
        console.error('Failed to save recovery credential:', e)
        state.error = "We couldn't save your recovery words. Check your connection and try again."
      } finally {
        state.loading = false
      }
    },

    /**
     * Dialog-driven password set/change (no navigation). Derives the
     * credential from the unlocked DEK and adds or changes it depending on
     * whether one already exists. Throws on failure so the shared
     * SetPasswordDialog can surface the error.
     */
    async setPasswordFromDialog(password: string): Promise<void> {
      if (!state.decryptedDEK) {
        throw new Error('Vault must be unlocked first')
      }

      const salt = base64.encode(localCrypto.generatePasswordSalt())
      const {encryptionKey, authKey} = await derivePasswordMaterial(password, salt)
      const wrappedDEK = await localCrypto.encrypt(state.decryptedDEK, encryptionKey)
      const payload = {wrappedDEK: base64.encode(wrappedDEK), authKey: base64.encode(authKey), salt}

      if (state.session?.credentials?.password) {
        await client.changePassword(payload)
      } else {
        await client.addPassword(payload)
      }

      state.passwordSalt = salt
      await actions.checkSession()
    },

    async handleSetPasskey() {
      state.error = ''
      state.loading = true

      try {
        // Step 0: Ensure we are authenticated (should be handled by email verification).
        const sessionData = await client.getSession()
        if (!sessionData.authenticated) {
          throw new Error('Session expired. Please verify your email again.')
        }

        // Step 1: Start registration and perform the WebAuthn create() ceremony with PRF enabled.
        const regOptions = await client.addPasskeyStart()

        const regOptionsWithPrf = {
          ...regOptions,
          extensions: {
            ...regOptions.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const regResponse = await webauthn.startRegistration({
          optionsJSON: regOptionsWithPrf,
        })

        // PRF may surface during create() or only on an immediate get() retry for this credential.
        const wrapKey = await derivePasskeyWrapKey(regOptions, regResponse)
        let dek = state.decryptedDEK ?? localCrypto.generateDEK()

        if (!wrapKey) {
          state.error = "Your authenticator doesn't support encryption. Please set up a password instead."
          state.loading = false
          return
        }

        const wrappedDEK = await localCrypto.encrypt(dek, wrapKey)
        await client.addPasskeyFinish({
          response: regResponse,
          wrappedDEK: base64.encode(wrappedDEK),
        })

        state.decryptedDEK = dek
        await actions.loadVaultData()
        await actions.continueAfterSecuring()
        await actions.checkSession()
      } catch (e) {
        console.error('Passkey registration error:', e)
        state.error = "Passkey wasn't created. You can try again or use a password instead."
      } finally {
        state.loading = false
      }
    },

    async handleLogin() {
      state.error = ''
      state.loading = true

      try {
        const salt = await ensurePasswordSalt()
        const {encryptionKey, authKey} = await derivePasswordMaterial(state.password, salt)

        await client.login({
          email: state.email,
          authKey: base64.encode(authKey),
        })

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }

        const passwordCredential = getPasswordCredential(vaultData)
        if (!passwordCredential) {
          throw new Error('No password credential found for this account.')
        }

        const dek = await localCrypto.decrypt(base64.decode(passwordCredential.wrappedDEK), encryptionKey)
        state.passwordSalt = passwordCredential.salt
        state.failedSignInAttempts = 0
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)

        await actions.checkSession()
      } catch (e) {
        console.error('Login error:', e)
        if (e instanceof APIError && e.statusCode === 401) {
          state.error = 'Incorrect password, please try again.'
          recordFailedSignIn()
        } else {
          state.error = (e as Error).message || 'Sign in failed. Check your password and try again.'
        }
      } finally {
        state.loading = false
      }
    },

    /**
     * Sign in with recovery words after forgetting the password.
     */
    async handleRecoveryLogin(words: string[]) {
      state.error = ''
      if (!localCrypto.isValidRecoveryPhrase(words)) {
        state.error = "These words don't form a recovery phrase. Check each word and their order."
        recordFailedSignIn()
        return
      }

      state.loading = true
      try {
        const secret = await localCrypto.deriveRecoverySecret(words)
        const authKey = await localCrypto.deriveSecretCredentialAuthKey(secret)
        const {credentialId} = await client.loginRecovery({email: state.email, authKey: base64.encode(authKey)})

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }
        const credential = vaultData.credentials.find(
          (candidate) => candidate.kind === 'secret' && candidate.credentialId === credentialId,
        )
        if (!credential) {
          throw new Error('No recovery credential found for this account.')
        }

        const dek = await localCrypto.decrypt(base64.decode(credential.wrappedDEK), secret)
        state.failedSignInAttempts = 0
        // Once unlocked, show the account picker next, unless another flow is pending, which
        // takes priority. The picker continues to where the user was headed before signing in.
        const next = state.returnToPath
        state.returnToPath =
          next && next !== '/' ? `/login/recovered?next=${encodeURIComponent(next)}` : '/login/recovered'
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)

        await actions.checkSession()
      } catch (e) {
        console.error('Recovery login error:', e)
        if (e instanceof APIError && e.statusCode === 401) {
          state.error = "These recovery words don't match this account. Check each word and their order."
          recordFailedSignIn()
        } else {
          state.error = (e as Error).message || 'Recovery failed. Please try again.'
        }
      } finally {
        state.loading = false
      }
    },

    async handlePasskeyLogin() {
      state.error = ''
      state.loading = true

      try {
        const options = await client.loginPasskeyStart({
          email: state.email,
        })

        // Add PRF extension with our fixed salt.
        const optionsWithPrf = {
          ...options,
          extensions: {
            ...options.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const authResponse = await webauthn.startAuthentication({
          optionsJSON: optionsWithPrf,
        })

        await client.loginPasskeyFinish({
          response: authResponse,
        })

        // Extract PRF output for wrapKey.
        const prfOutput = authResponse.clientExtensionResults as {
          prf?: localCrypto.PRFOutput
        }
        const wrapKey = localCrypto.extractPRFKey(prfOutput.prf)

        if (!wrapKey) {
          state.error =
            'This passkey does not support the encryption needed to protect your vault. Please sign in with your password instead.'
          state.loading = false
          return
        }

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }

        const passkeyCredential = getPasskeyCredential(vaultData, authResponse.id)
        if (!passkeyCredential) {
          state.error =
            'This passkey is not linked to any account. Try a different passkey or sign in with your password.'
          state.loading = false
          return
        }

        const dek = await localCrypto.decrypt(base64.decode(passkeyCredential.wrappedDEK), wrapKey)
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)

        await actions.checkSession()
      } catch (e) {
        console.error('Passkey login error:', e)
        state.error = (e as Error).message || 'Passkey sign-in failed. Please try again or sign in with your password.'
      } finally {
        state.loading = false
      }
    },

    async handleQuickUnlock() {
      state.error = ''
      state.loading = true

      try {
        let options: api.LoginPasskeyStartResponse
        try {
          options = await client.loginPasskeyStart({email: state.email})
        } catch (e) {
          if ((e as Error).message === 'No passkeys registered') {
            navigator.go('/login')
            return
          }
          throw e
        }

        // Add PRF extension with our fixed salt.
        const optionsWithPrf = {
          ...options,
          extensions: {
            ...options.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const authResponse = await webauthn.startAuthentication({
          optionsJSON: optionsWithPrf,
        })

        await client.loginPasskeyFinish({
          response: authResponse,
        })

        const prfOutput = authResponse.clientExtensionResults as {
          prf?: localCrypto.PRFOutput
        }
        const wrapKey = localCrypto.extractPRFKey(prfOutput.prf)

        if (!wrapKey) {
          state.error =
            'This passkey does not support the encryption needed to protect your vault. Please sign in with your password instead.'
          state.loading = false
          return
        }

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }

        const passkeyCredential = getPasskeyCredential(vaultData, authResponse.id)
        if (!passkeyCredential) {
          state.error =
            'This passkey is not linked to any account. Try a different passkey or sign in with your password.'
          return
        }

        const dek = await localCrypto.decrypt(base64.decode(passkeyCredential.wrappedDEK), wrapKey)
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)
      } catch (e) {
        console.error('Quick unlock error:', e)
        state.error =
          (e as Error).message || 'Could not unlock your vault. Please try again or sign in with your password.'
      } finally {
        state.loading = false
      }
    },

    /**
     * Attempts passkey sign-in via conditional mediation (browser autofill).
     * Should be called on mount of the pre-login page. The browser will show
     * available passkeys in the autofill dropdown of the email input. If the
     * user selects one, we complete authentication and navigate to the vault.
     */
    async handleConditionalLogin() {
      if (!localCrypto.isWebAuthnSupported()) {
        return
      }

      try {
        const available = await webauthn.browserSupportsWebAuthnAutofill()
        if (!available) {
          return
        }
      } catch (err) {
        return
      }

      try {
        // Request an anonymous challenge (no email).
        const options = await client.loginPasskeyStart({})

        const optionsWithPrf = {
          ...options,
          extensions: {
            ...options.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const authResponse = await webauthn.startAuthentication({
          optionsJSON: optionsWithPrf,
          useBrowserAutofill: true,
          verifyBrowserAutofillInput: true,
        })

        // User selected a passkey from autofill.
        await client.loginPasskeyFinish({
          response: authResponse,
        })

        const prfOutput = authResponse.clientExtensionResults as {
          prf?: localCrypto.PRFOutput
        }
        const wrapKey = localCrypto.extractPRFKey(prfOutput.prf)

        if (!wrapKey) {
          state.error =
            'This passkey does not support the encryption needed to protect your vault. Please sign in with your password instead.'
          return
        }

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }

        const passkeyCredential = getPasskeyCredential(vaultData, authResponse.id)
        if (!passkeyCredential) {
          state.error =
            'This passkey is not linked to any account. Try a different passkey or sign in with your password.'
          return
        }

        const dek = await localCrypto.decrypt(base64.decode(passkeyCredential.wrappedDEK), wrapKey)
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)

        await actions.checkSession()
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        console.error('Conditional mediation error:', e)
      }
    },

    /**
     * Manual passkey login without email. Triggered by the "Sign in with a
     * passkey" link on the pre-login page. Forces the browser modal.
     */
    async handleModalPasskeyLogin() {
      state.error = ''
      state.loading = true

      try {
        const options = await client.loginPasskeyStart({})

        const optionsWithPrf = {
          ...options,
          extensions: {
            ...options.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const authResponse = await webauthn.startAuthentication({
          optionsJSON: optionsWithPrf,
        })

        await client.loginPasskeyFinish({
          response: authResponse,
        })

        const prfOutput = authResponse.clientExtensionResults as {
          prf?: localCrypto.PRFOutput
        }
        const wrapKey = localCrypto.extractPRFKey(prfOutput.prf)

        if (!wrapKey) {
          state.error =
            'This passkey does not support the encryption needed to protect your vault. Please sign in with your password instead.'
          return
        }

        const vaultData = await client.getVault({})
        if (!isVaultDataResponse(vaultData)) {
          throw new Error('Vault data was not returned.')
        }

        const passkeyCredential = getPasskeyCredential(vaultData, authResponse.id)
        if (!passkeyCredential) {
          state.error =
            'This passkey is not linked to any account. Try a different passkey or sign in with your password.'
          return
        }

        const dek = await localCrypto.decrypt(base64.decode(passkeyCredential.wrappedDEK), wrapKey)
        state.decryptedDEK = dek
        await actions.loadVaultData(vaultData)

        await actions.checkSession()
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        console.error('Modal passkey login error:', e)
        state.error = (e as Error).message || 'Passkey sign-in failed. Please try again or sign in with your password.'
      } finally {
        state.loading = false
      }
    },

    async handleRegisterPasskey() {
      const session = state.session
      if (!session) {
        state.error = 'Not authenticated'
        return
      }

      const isNewUser = !session.credentials?.password && !session.credentials?.passkey

      if (!isNewUser && !state.decryptedDEK) {
        state.error = 'Vault not unlocked'
        return
      }

      state.error = ''
      state.loading = true

      try {
        // Step 1: Start registration and perform the WebAuthn create() ceremony with PRF enabled.
        const regOptions = await client.addPasskeyStart()

        const regOptionsWithPrf = {
          ...regOptions,
          extensions: {
            ...regOptions.extensions,
            prf: {
              eval: {
                first: localCrypto.PRF_SALT,
              },
            },
          },
        }

        const regResponse = await webauthn.startRegistration({
          optionsJSON: regOptionsWithPrf,
        })

        const wrapKey = await derivePasskeyWrapKey(regOptions, regResponse)

        let dek = state.decryptedDEK
        if (!dek) {
          if (isNewUser) {
            dek = localCrypto.generateDEK()
          } else {
            throw new Error('Vault locked')
          }
        }

        if (!wrapKey) {
          state.error = "Your authenticator doesn't support encryption. Please set up a password instead."
          state.loading = false
          return
        }

        const wrappedDEK = await localCrypto.encrypt(dek, wrapKey)
        await client.addPasskeyFinish({
          response: regResponse,
          wrappedDEK: base64.encode(wrappedDEK),
        })

        state.decryptedDEK = dek
        await actions.loadVaultData()
        navigator.go('/')
        await actions.checkSession()
      } catch (e) {
        console.error('Passkey registration error:', e)
        state.error = (e as Error).message || 'Could not set up your passkey. Please try again.'
      } finally {
        state.loading = false
      }
    },

    async loadVaultData(serverData?: api.GetVaultResponse) {
      try {
        await ensureVaultLoaded(serverData)
      } catch (e) {
        state.vaultLoaded = false
        console.error('Failed to load vault data:', e)
      }
    },

    /**
     * Best-effort poll for vault changes made elsewhere (e.g. on the desktop
     * app). Uses knownVersion so the server replies "unchanged" when nothing
     * changed; otherwise re-hydrates the vault from the fresh server data.
     * Skipped while another load/save is in flight to avoid clobbering.
     */
    async refreshVaultData() {
      if (!state.decryptedDEK || !state.vaultLoaded || pendingVaultLoad || state.loading) {
        return
      }
      try {
        const response = await client.getVault({knownVersion: state.vaultVersion})
        if (!isVaultDataResponse(response)) {
          return
        }
        if ((response.version ?? 0) === state.vaultVersion) {
          return
        }
        await ensureVaultLoaded(response)
      } catch (error) {
        console.error('Vault refresh poll failed:', error)
      }
    },

    async saveVaultData() {
      if (!state.decryptedDEK || !state.vaultData) {
        state.error = 'Vault must be unlocked first'
        return
      }

      state.error = ''

      try {
        const dataBytes = await vault.serialize(state.vaultData)
        const encryptedData = await localCrypto.encrypt(dataBytes, state.decryptedDEK)

        await client.saveVault({
          encryptedData: base64.encode(encryptedData),
          version: state.vaultVersion,
        })

        state.vaultVersion++
        void syncVaultAccounts()
      } catch (e) {
        console.error('Failed to save vault:', e)
        state.error = getVaultSaveErrorMessage(e)
        throw e
      }
    },

    async saveNotificationServerUrl(notificationServerUrl: string) {
      if (!state.decryptedDEK || !state.vaultData) {
        state.error = 'Vault must be unlocked first'
        return false
      }

      let normalizedNotificationServerUrl = ''
      let normalizedDefaultNotificationServerUrl = ''

      try {
        normalizedNotificationServerUrl = normalizeNotificationServerUrl(notificationServerUrl)
        normalizedDefaultNotificationServerUrl = normalizeNotificationServerUrl(state.notificationServerUrl)
      } catch {
        state.error = `Invalid notification server URL: ${notificationServerUrl.trim()}`
        return false
      }

      const nextStoredNotificationServerUrl =
        normalizedNotificationServerUrl && normalizedNotificationServerUrl !== normalizedDefaultNotificationServerUrl
          ? normalizedNotificationServerUrl
          : undefined
      const previousNotificationServerUrl = state.vaultData.notificationServerUrl

      if ((previousNotificationServerUrl ?? '') === (nextStoredNotificationServerUrl ?? '')) {
        state.error = ''
        return true
      }

      state.loading = true
      state.error = ''
      setVaultNotificationServerUrl(nextStoredNotificationServerUrl)

      try {
        await actions.saveVaultData()
        return true
      } catch {
        setVaultNotificationServerUrl(previousNotificationServerUrl)
        return false
      } finally {
        state.loading = false
      }
    },

    async createAccount(name: string, description?: string, avatarFile?: File, options?: CreateAccountOptions) {
      if (!state.decryptedDEK) {
        state.error = 'Vault must be unlocked first'
        return false
      }

      state.loading = true
      state.error = ''

      if (!state.vaultLoaded && !state.vaultData) {
        try {
          await ensureVaultLoaded()
        } catch (e) {
          state.error = state.error || getErrorMessage(e, 'Failed to load vault')
          state.loading = false
          return false
        }
      }

      const vaultData = state.vaultData ?? (state.vaultData = vault.createEmpty())
      const previousSelectedAccountIndex = state.selectedAccountIndex
      const previousCreatingAccount = state.creatingAccount
      let didSaveAccount = false
      let insertedAccount = false
      let postSaveStage: 'profile' | 'notifications' = 'profile'

      try {
        const kp = blobs.generateNobleKeyPair()
        const accountUid = blobs.principalToString(kp.principal)
        const ts = Date.now()
        const profileOptions: {name: string; avatar?: string; description?: string} = {name}
        if (description) {
          profileOptions.description = description
        }

        const account: vault.Account = {
          name: accountUid,
          seed: kp.seed,
          createTime: ts,
          delegations: [],
        }

        vaultData.accounts.push(account)
        insertedAccount = true
        state.selectedAccountIndex = vaultData.accounts.length - 1

        try {
          await actions.saveVaultData()
        } catch (error) {
          if (!(error instanceof APIError) || error.statusCode !== 409) {
            throw error
          }

          await reloadVaultAfterConflict()
          const refreshedVaultData = state.vaultData ?? (state.vaultData = vault.createEmpty())
          const existingAccountIndex = refreshedVaultData.accounts.findIndex((candidate) => {
            return accountPrincipal(candidate) === accountUid
          })

          if (existingAccountIndex === -1) {
            refreshedVaultData.accounts.push(account)
            state.selectedAccountIndex = refreshedVaultData.accounts.length - 1
          } else {
            state.selectedAccountIndex = existingAccountIndex
          }

          await actions.saveVaultData()
        }
        didSaveAccount = true
        state.creatingAccount = false

        if (avatarFile) {
          profileOptions.avatar = await uploadAvatar(kp.principal, avatarFile)
        }

        await publishProfile(kp, profileOptions, undefined, ts)
        // Vault runs in the browser but does not use the web app's query cache.
        // Import the pure shared publisher directly so account creation keeps the
        // auto-join behavior without pulling React Query and other broader shared
        // side effects into the client bundle.
        await joinedSite.publishDefaultJoinedSite(
          {
            accountUid,
          },
          {
            getSigner: (signerAccountUid) => {
              if (signerAccountUid !== accountUid) {
                throw new Error(`Unexpected signer account ${signerAccountUid}`)
              }
              return {
                getPublicKey: async () => kp.principal,
                sign: kp.sign.bind(kp),
              }
            },
            publish: async (input) => {
              const area =
                input.space && input.area ? {space: input.space, area: input.area} : areas.areaOfBlobs(input.blobs)
              if (!area) throw new Error('Publishing needs an area for blobs that name none')
              const cids = await Promise.all(
                input.blobs.map(async (blob) => {
                  const cid = blob.cid ? CID.parse(blob.cid) : CID.createV1(cborCodec, await sha256.digest(blob.data))
                  await blockstore.put(cid, blob.data, area)
                  return cid.toString()
                }),
              )
              return {cids}
            },
          },
        )

        const includeNotificationEmail = Boolean(options?.notificationRegistration?.includeEmail)
        postSaveStage = 'notifications'
        await registerAccountOnNotificationServer(kp, {
          includeEmail: includeNotificationEmail,
        })

        return true
      } catch (e) {
        if (!didSaveAccount && insertedAccount && state.vaultData) {
          // The seed never made it into the vault, so discard the in-memory account.
          state.vaultData.accounts.pop()
        }
        if (!didSaveAccount) {
          state.selectedAccountIndex = previousSelectedAccountIndex
          state.creatingAccount = previousCreatingAccount
        }

        console.error('Failed to create account:', e)
        state.error =
          state.error ||
          (didSaveAccount
            ? postSaveStage === 'notifications'
              ? getNotificationRegistrationErrorMessage(e)
              : getProfilePublishErrorMessage(e)
            : getErrorMessage(e, 'Failed to create account'))
        return didSaveAccount
      } finally {
        state.loading = false
      }
    },

    /** Import an exported account key file into the unlocked vault. */
    async importAccount(keyFileJSON: string, password?: string) {
      return importAccount(() => keyfile.load(keyFileJSON, password))
    },

    /** Restore an account from its original mnemonic and optional passphrase. */
    async importAccountFromMnemonic(phrase: string, passphrase = '') {
      return importAccount(async () => {
        const seed = await accountMnemonic.deriveAccountSeed(phrase, passphrase)
        const publicKey = blobs.principalToString(blobs.nobleKeyPairFromSeed(seed).principal)
        return {seed, publicKey}
      })
    },

    selectAccount(index: number) {
      state.selectedAccountIndex = index
    },

    async updateAccountProfile(
      principal: string,
      nextProfile: {name: string; description?: string; avatarFile?: File},
    ) {
      if (!state.vaultData || !state.decryptedDEK) {
        state.error = 'Vault must be unlocked first'
        return false
      }

      const account = state.vaultData.accounts.find((candidate) => {
        const kp = blobs.nobleKeyPairFromSeed(candidate.seed)
        return blobs.principalToString(kp.principal) === principal
      })

      if (!account) {
        state.error = 'Account not found'
        return false
      }

      if (state.profileLoadStates[principal] === 'unavailable' && !state.profiles[principal]) {
        state.error = 'Current profile data is temporarily unavailable. Retry once it finishes loading.'
        return false
      }

      state.loading = true
      state.error = ''

      try {
        const kp = blobs.nobleKeyPairFromSeed(account.seed)
        // The new Profile replaces the current one, so start from it as signed, with every field.
        // A Profile the server doesn't have is repaired with a fresh one.
        const previous =
          state.profileLoadStates[principal] === 'not_found'
            ? undefined
            : (await loadSignedProfile(kp.principal))?.decoded
        const avatar = nextProfile.avatarFile
          ? await uploadAvatar(kp.principal, nextProfile.avatarFile)
          : // Servers too old to give the signed Profile only let us keep the avatar we display.
            previous
            ? undefined
            : state.profiles[principal]?.avatar
        await publishProfile(
          kp,
          {
            name: nextProfile.name,
            description: nextProfile.description || null,
            ...(avatar ? {avatar} : {}),
          },
          previous,
        )
        return true
      } catch (e) {
        console.error('Failed to update profile:', e)
        state.error = state.error || getProfilePublishErrorMessage(e)
        return false
      } finally {
        state.loading = false
      }
    },

    setCreatingAccount(open: boolean) {
      state.creatingAccount = open
      if (open) {
        state.error = ''
      }
    },

    getSelectedAccount(): vault.Account | null {
      if (
        !state.vaultData ||
        state.selectedAccountIndex < 0 ||
        state.selectedAccountIndex >= state.vaultData.accounts.length
      ) {
        return null
      }
      return state.vaultData.accounts[state.selectedAccountIndex] ?? null
    },

    async deleteAccount(principal: string) {
      if (!state.vaultData || !state.decryptedDEK) {
        state.error = 'Vault must be unlocked first'
        return
      }

      const index = state.vaultData.accounts.findIndex((a) => {
        const kp = blobs.nobleKeyPairFromSeed(a.seed)
        return blobs.principalToString(kp.principal) === principal
      })

      if (index === -1) {
        state.error = 'Account not found'
        return
      }

      state.loading = true
      state.error = ''

      try {
        // 1. Record the deletion as a tombstone before removing
        if (!state.vaultData.deletedAccounts) {
          state.vaultData.deletedAccounts = {}
        }
        const account = state.vaultData.accounts[index]
        if (!account) {
          state.error = 'Account not found'
          return
        }
        // Tombstones are keyed by principal: that is what every device's merge looks up.
        state.vaultData.deletedAccounts[accountPrincipal(account)] = Date.now()

        // 2. Remove the account
        state.vaultData.accounts.splice(index, 1)

        // 3. Adjust selectedAccountIndex
        if (state.vaultData.accounts.length === 0) {
          state.selectedAccountIndex = -1
        } else if (state.selectedAccountIndex === index) {
          state.selectedAccountIndex = Math.max(0, index - 1)
        } else if (state.selectedAccountIndex > index) {
          state.selectedAccountIndex--
        }

        await actions.saveVaultData()
      } catch (e) {
        console.error('Failed to delete account:', e)
        state.error = state.error || getErrorMessage(e, 'Failed to delete account')
      } finally {
        state.loading = false
      }
    },

    async reorderAccount(activePrincipal: string, overPrincipal: string) {
      if (!state.vaultData || !state.decryptedDEK) {
        state.error = 'Vault must be unlocked first'
        return
      }

      if (activePrincipal === overPrincipal) return

      const oldIndex = state.vaultData.accounts.findIndex((a) => {
        const kp = blobs.nobleKeyPairFromSeed(a.seed)
        return blobs.principalToString(kp.principal) === activePrincipal
      })
      const newIndex = state.vaultData.accounts.findIndex((a) => {
        const kp = blobs.nobleKeyPairFromSeed(a.seed)
        return blobs.principalToString(kp.principal) === overPrincipal
      })

      if (oldIndex === -1 || newIndex === -1) {
        return
      }

      state.loading = true
      state.error = ''

      try {
        const [moved] = state.vaultData.accounts.splice(oldIndex, 1)
        if (!moved) throw new Error('Account not found during splice')
        state.vaultData.accounts.splice(newIndex, 0, moved)

        if (state.selectedAccountIndex === oldIndex) {
          state.selectedAccountIndex = newIndex
        } else if (state.selectedAccountIndex > oldIndex && state.selectedAccountIndex <= newIndex) {
          state.selectedAccountIndex--
        } else if (state.selectedAccountIndex < oldIndex && state.selectedAccountIndex >= newIndex) {
          state.selectedAccountIndex++
        }

        await actions.saveVaultData()
      } catch (e) {
        console.error('Failed to reorder accounts:', e)
        state.error = state.error || getErrorMessage(e, 'Failed to reorder accounts')
      } finally {
        state.loading = false
      }
    },

    // Email Change Actions.

    /**
     * Dialog-driven email change start (no navigation). Throws on failure so the
     * shared ChangeEmailDialog can surface the error. Returns the code expiry.
     */
    async changeEmailDialogStart(newEmail: string): Promise<{expireTimeMs: number}> {
      if (!state.session?.authenticated) {
        throw new Error('You must be signed in to change your email')
      }
      const data = await client.changeEmailStart({newEmail})
      return {expireTimeMs: data.expireTime}
    },

    /**
     * Dialog-driven email change verify (no navigation). Updates the active
     * session email on success. Throws on failure.
     */
    async changeEmailDialogVerify(code: string): Promise<void> {
      const data = await client.changeEmailVerify({code})
      if (state.session) {
        state.session.email = data.newEmail
        state.email = data.newEmail
      }
    },

    /**
     * Parse delegation parameters from a URL and store the request.
     * On authentication routes without params, resumes this tab’s pending request.
     * If params are present but invalid, sets state.error.
     */
    parseDelegationFromUrl(url: URL | string) {
      try {
        const current = new URL(url)
        // Site requests also have redirect_uri and state, but are not delegations.
        if (current.pathname === `${VAULT_BASENAME}${hmauth.SITE_PATH}`) return
        let request = hmauth.parseDelegationRequest(url)
        // Only resume on authentication routes, never when explicitly opening settings.
        if (
          !request &&
          /^\/vault(?:\/?$|\/login(?:\/|$)|\/delegate$|\/auth\/|\/verify\/|\/password\/)/.test(current.pathname)
        ) {
          let saved: string | null = null
          try {
            saved = window.sessionStorage.getItem(PENDING_DELEGATION_KEY)
          } catch {
            // No persisted request is available in this browser.
          }
          if (saved) {
            request = hmauth.parseDelegationRequest(saved)
            if (request?.vaultOrigin !== current.origin) throw new Error('Delegation request vault origin mismatch')
          }
        }
        if (request) {
          clearPendingSiteRequest()
          try {
            window.sessionStorage.setItem(PENDING_DELEGATION_KEY, request.originalUrl)
          } catch {
            // Continue this login in memory if browser storage is unavailable.
          }
          state.delegationRequest = request
          if (request.email) {
            state.email = request.email
          }
        }
      } catch (e) {
        clearPendingDelegation()
        state.error = (e as Error).message || 'Invalid delegation request'
      }
    },

    /**
     * Parse a site request from the site route's URL params and keep it for this tab, so signing in
     * on the way doesn't lose it. On authentication routes without params, resumes this tab's pending
     * request. If params are present but invalid, sets state.error.
     */
    parseSiteRequestFromUrl(url: URL | string) {
      try {
        const current = new URL(url)
        let request =
          current.pathname === `${VAULT_BASENAME}${hmauth.SITE_PATH}` ? hmauth.parseSiteRequest(current) : null
        let requestUrl = current.toString()
        // Only resume on authentication routes, never when explicitly opening settings.
        if (
          !request &&
          /^\/vault(?:\/?$|\/site$|\/login(?:\/|$)|\/auth\/|\/verify\/|\/password\/)/.test(current.pathname)
        ) {
          try {
            requestUrl = window.sessionStorage.getItem(PENDING_SITE_REQUEST_KEY) ?? ''
          } catch {
            // No persisted request is available in this browser.
          }
          if (requestUrl) request = hmauth.parseSiteRequest(requestUrl)
        }
        if (request) {
          clearPendingDelegation()
          try {
            window.sessionStorage.setItem(PENDING_SITE_REQUEST_KEY, requestUrl)
          } catch {
            // Continue in memory if browser storage is unavailable.
          }
          state.siteRequest = request
        }
      } catch (e) {
        clearPendingSiteRequest()
        state.error = getErrorMessage(e, 'Invalid site address request')
      }
    },

    /**
     * Sign a Profile that names the requested site with the account's own key, keep it in the vault's
     * backend, and send it back to the requesting site. Every other field of the current Profile is kept.
     */
    async completeSiteRequest() {
      state.error = ''
      state.loading = true
      try {
        const request = state.siteRequest
        if (!request) throw new Error('No active site address request')
        if (!state.decryptedDEK) throw new Error('Vault is not unlocked')
        if (!state.vaultData) throw new Error('Vault data not loaded')
        const account = state.vaultData.accounts.find((candidate) => accountPrincipal(candidate) === request.account)
        if (!account) throw new Error('This account is not in your vault.')

        const kp = blobs.nobleKeyPairFromSeed(account.seed)
        // A Profile needs a name, and the new one replaces the current one, so it starts from it as signed.
        const previous = await loadSignedProfile(kp.principal).catch(() => undefined)
        if (!previous) {
          throw new Error(
            'The profile of this account could not be loaded. If it has none yet, create it in your vault first, then try again.',
          )
        }
        const profile =
          previous.decoded.siteUrl === request.siteUrl
            ? previous
            : (await publishProfile(kp, {siteUrl: request.siteUrl}, previous.decoded)).encoded

        const callbackUrl = hmauth.buildSiteCallbackUrl(request, profile)
        clearPendingSiteRequest()
        state.siteRequest = null
        window.location.href = callbackUrl
        return true
      } catch (e) {
        state.error = state.error || getErrorMessage(e, 'Could not update the web address')
        return false
      } finally {
        state.loading = false
      }
    },

    /** Cancel the site request and tell the requesting site it was declined. */
    cancelSiteRequest() {
      const request = state.siteRequest
      clearPendingSiteRequest()
      state.siteRequest = null
      if (request) window.location.href = hmauth.buildSiteErrorUrl(request)
    },

    /**
     * Parse Vault Connect data from URL fragment and store it for post-login completion.
     * The fragment must include a connect token.
     */
    parseVaultConnectionFromUrl(url: URL | string) {
      try {
        const request = parseVaultConnectionRequest(url)
        if (!request) {
          return
        }

        state.vaultConnectionRequest = request
        clearCurrentURLFragment()
      } catch (e) {
        state.error = getErrorMessage(e, 'Invalid vault connection request')
        state.vaultConnectionRequest = null
      }
    },

    /**
     * Continue sign-up once the new identity is secured: create a profile, or, when the desktop
     * app connecting brings its own identities, connect it right away.
     */
    async continueAfterSecuring() {
      if (state.vaultConnectionRequest?.hasLocalAccounts && !state.delegationRequest) {
        const didConnect = await actions.completeVaultConnection()
        if (!didConnect) {
          navigator.go('/connect')
        }
        return
      }
      navigator.go('/profile/create')
    },

    /** Complete Vault Connect by reusing or registering a daemon credential. Returns true on success. */
    async completeVaultConnection(): Promise<boolean> {
      if (state.vaultConnectionInProgress) {
        return false
      }
      if (!state.vaultConnectionRequest) {
        state.error = 'No desktop connection request is active.'
        return false
      }
      if (!state.session?.authenticated) {
        state.error = 'Your session expired. Sign in again and retry connecting desktop.'
        return false
      }
      if (!state.decryptedDEK) {
        state.error = 'Vault must be unlocked before connecting desktop.'
        return false
      }

      state.vaultConnectionInProgress = true
      state.error = ''

      const {connectToken} = state.vaultConnectionRequest
      try {
        const expectedVaultBaseURL = getCurrentVaultBaseURL()
        const userId = state.session.userId?.trim()
        if (!userId) {
          throw new Error('Session is missing the authenticated user ID')
        }

        const connectId = await vaultConnectIDFromSecret(connectToken)
        let pendingCredential = state.vaultConnectionRequest.pendingCredential
        if (!pendingCredential) {
          const daemonSecret = crypto.getRandomValues(new Uint8Array(32))
          const encodedSecret = base64.encode(daemonSecret)
          const authKey = await localCrypto.deriveSecretCredentialAuthKey(daemonSecret)
          const wrappedDEK = await localCrypto.encrypt(state.decryptedDEK, daemonSecret)
          const credential = await client.addSecretCredential({
            authKey: base64.encode(authKey),
            wrappedDEK: base64.encode(wrappedDEK),
          })
          pendingCredential = {
            credentialId: credential.credentialId,
            secret: encodedSecret,
          }
          state.vaultConnectionRequest.pendingCredential = pendingCredential
        }

        const payload = await encryptVaultConnectPayload(connectToken, {
          vaultUrl: expectedVaultBaseURL,
          userId,
          credentialId: pendingCredential.credentialId,
          secret: pendingCredential.secret,
        })

        await client.putVaultConnect({
          connectId,
          payload,
        })

        state.vaultConnectionRequest = null
        navigator.go('/connect/success')
        return true
      } catch (e) {
        state.error = getErrorMessage(e, 'Failed to complete vault connection')
        return false
      } finally {
        state.vaultConnectionInProgress = false
      }
    },

    /** Cancel the current desktop vault connection flow. */
    cancelVaultConnection() {
      state.error = ''
      state.vaultConnectionRequest = null
      navigator.go('/')
    },

    /** Set whether the user has consented to the current delegation. */
    setDelegationConsent(consented: boolean) {
      state.delegationConsented = consented
    },

    /**
     * Complete the delegation flow: sign a capability for the session key,
     * record the delegation, save the vault, and redirect back to the client.
     */
    async completeDelegation() {
      state.error = ''
      state.loading = true

      try {
        if (!state.delegationRequest) {
          throw new Error('No active delegation request')
        }
        if (!state.decryptedDEK) {
          throw new Error('Vault is not unlocked')
        }
        if (!state.vaultData) {
          throw new Error('Vault data not loaded')
        }

        const account = state.vaultData.accounts[state.selectedAccountIndex]
        if (!account) {
          throw new Error('No account selected')
        }
        if (!state.relyingPartyOrigin) {
          throw new Error('Missing relying party origin')
        }
        const configuredVaultOrigin = new URL(state.relyingPartyOrigin).origin
        if (configuredVaultOrigin !== state.delegationRequest.vaultOrigin) {
          throw new Error('Delegation request vault origin mismatch')
        }
        await hmauth.verifyDelegationRequestProof(state.delegationRequest, configuredVaultOrigin)

        const issuerKeyPair = blobs.nobleKeyPairFromSeed(account.seed)
        const signedProfile = await loadSignedProfile(issuerKeyPair.principal)

        const sessionKeyPrincipal = blobs.principalFromString(state.delegationRequest.sessionKeyPrincipal)
        const encoded = await hmauth.createDelegation(
          issuerKeyPair,
          sessionKeyPrincipal,
          state.delegationRequest.clientId,
        )

        // The delegation is an agent Capability, which is always public.
        await blockstore.put(encoded.cid, encoded.data, {
          space: blobs.principalToString(issuerKeyPair.principal),
          area: 'public',
        })

        const delegatedSession: vault.DelegatedSession = {
          clientId: state.delegationRequest.clientId,
          deviceType: getDeviceType(),
          capability: {
            cid: encoded.cid,
            delegate: blobs.principalFromString(state.delegationRequest.sessionKeyPrincipal),
          },
          createTime: Date.now(),
        }
        account.delegations.push(delegatedSession)

        await actions.saveVaultData()

        const callbackUrl = new URL(state.delegationRequest.redirectUri)
        const callbackData = {
          account: issuerKeyPair.principal,
          capability: encoded.decoded,
          capabilityCid: encoded.cid,
          ...(signedProfile ? {profile: signedProfile.decoded, profileCid: signedProfile.cid} : {}),
          notifyServerUrl: notifyServerUrlForCallback(getEffectiveNotificationServerUrl()),
        }
        const compressedCallbackData = await (async () => {
          const stream = new CompressionStream('gzip')
          const writer = stream.writable.getWriter()
          writer.write(new Uint8Array(cbor.encode(callbackData)) as Uint8Array<ArrayBuffer>)
          writer.close()

          const reader = stream.readable.getReader()
          const chunks: Uint8Array[] = []
          let totalLength = 0
          for (;;) {
            const {done, value} = await reader.read()
            if (done) {
              break
            }
            chunks.push(value)
            totalLength += value.length
          }

          const result = new Uint8Array(totalLength)
          let offset = 0
          for (const chunk of chunks) {
            result.set(chunk, offset)
            offset += chunk.length
          }
          return result
        })()
        callbackUrl.searchParams.set(hmauth.PARAM_DATA, base64.encode(compressedCallbackData))
        callbackUrl.searchParams.set(hmauth.PARAM_STATE, state.delegationRequest.state)
        // This reusable proof must never reach HTTP requests, server logs, or referrers.
        // Only clients signing the opt-in can consume and immediately clear the fragment.
        if (state.delegationRequest.emailPrevalidation) {
          const emailProof = hmauth.parseEmailPrevalidation(state.emailPrevalidation, configuredVaultOrigin)
          if (emailProof) {
            callbackUrl.hash = new URLSearchParams({
              [hmauth.PARAM_EMAIL_PREVALIDATION]: base64.encode(new Uint8Array(cbor.encode(emailProof))),
            }).toString()
          }
        }

        clearPendingDelegation()
        state.delegationRequest = null
        state.delegationConsented = false

        window.location.href = callbackUrl.toString()
        return true
      } catch (e) {
        // Error is surfaced to the user via state.error; no console.error
        // to avoid noisy output in tests that intentionally trigger failures.
        state.error = state.error || getErrorMessage(e, 'Delegation failed')
        return false
      } finally {
        state.loading = false
      }
    },

    /** Cancel the delegation flow and redirect back with an error. */
    cancelDelegation() {
      if (state.delegationRequest) {
        const url = new URL(state.delegationRequest.redirectUri)
        url.searchParams.set('error', 'access_denied')
        url.searchParams.set('state', state.delegationRequest.state)
        clearPendingDelegation()
        state.delegationRequest = null
        state.delegationConsented = false
        window.location.href = url.toString()
      } else {
        clearPendingDelegation()
        state.delegationRequest = null
        state.delegationConsented = false
      }
    },

    async handleLogout() {
      clearPendingDelegation()
      clearPendingSiteRequest()
      await client.logout()
      state.session = null
      state.decryptedDEK = null
      state.password = ''
      state.vaultData = null
      state.vaultVersion = 0
      state.vaultLoaded = false
      state.selectedAccountIndex = -1
      state.email = ''
      state.recoveryWords = []
      state.failedSignInAttempts = 0
      clearStoredRecoveryWords()
      navigator.go('/')
    },
  }

  return actions
}

/** Return type of createStore for typing purposes. */
export type StoreActions = ReturnType<typeof createActions>

/**
 * Creates a new store instance with its own state and actions.
 * The client and blockstore are immutable dependencies — pass them at construction time.
 *
 * @param client - The API client to use.
 * @param blockstore - The IPFS blockstore used for blob storage.
 * @param backendHttpBaseUrl - Daemon base URL used for IPFS-backed assets.
 * @param notificationServerUrl - Notification server URL shown in the footer.
 * @param webBaseUrl - Public web reader base URL ('' = same origin).
 * @param inviteOnly - Whether the server requires an invitation code to create an account.
 * @param relyingPartyName - Human-readable relying-party name shown on the invited-user screen.
 */
export function createStore(
  client: api.ClientInterface,
  blockstore: Blockstore,
  backendHttpBaseUrl = '',
  notificationServerUrl = '',
  webBaseUrl = '',
  inviteOnly = false,
  relyingPartyName = '',
) {
  const state = proxy<AppState>(
    initialState(backendHttpBaseUrl, notificationServerUrl, webBaseUrl, inviteOnly, relyingPartyName),
  )

  // Default navigator prevents crashes before router is connected
  let navigate = (path: string) => {
    console.warn('Navigator not connected, attempted to go to:', path)
  }

  const navigator: Navigator = {
    go: (path: string) => navigate(path),
  }

  const actions = createActions(state, client, navigator, blockstore)

  return {
    state,
    actions,
    client,
    navigator: {
      ...navigator,
      setNavigate: (fn: (path: string) => void) => {
        navigate = fn
      },
    },
  }
}

/** Store type for convenience. */
export type Store = ReturnType<typeof createStore>

/** Context for providing a store to the component tree. */
export const StoreContext = createContext<Store | null>(null)

/**
 * Hook to access the store from the context.
 * Must be used within a StoreContext.Provider.
 */
function useStore(): Store {
  const store = useContext(StoreContext)
  if (!store) {
    throw new Error('useStore must be used within a StoreContext.Provider')
  }
  return store
}

/**
 * Hook to access the state with a snapshot for reactive updates.
 * This is the recommended way to read state in components.
 */
export function useAppState() {
  const {state} = useStore()
  return useSnapshot(state)
}

/**
 * Hook to access just the actions from the store.
 * Actions can be called directly to mutate state.
 */
export function useActions(): StoreActions {
  return useStore().actions
}

function getDeviceType(): vault.DelegatedSession['deviceType'] {
  if (typeof navigator === 'undefined') return undefined

  if ('userAgentData' in navigator) {
    const uaData = navigator.userAgentData as {mobile: boolean}
    return uaData.mobile ? 'mobile' : 'desktop'
  }

  // Fallback for Safari/Firefox
  const ua = navigator.userAgent
  if (/Tablet|iPad|PlayBook|Silk/i.test(ua)) {
    return 'tablet'
  }
  if (/Mobi|Android|iPhone/i.test(ua)) {
    return 'mobile'
  }
  return 'desktop'
}
