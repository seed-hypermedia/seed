import {keyPairStore, type LocalWebIdentity} from '@/auth'
import {deleteAuthState, getAuthState, setAuthState} from '@/local-db'
import type {WebDomainRequest} from '@/models/domain-publishing'
import {safeNextPath} from '@/require-sign-in'
import {webUniversalClient} from '@/universal-client'
import {getVaultAppUrl} from '@/vault-links'
import * as base64 from '@seed-hypermedia/client/base64'
import type {HMDocument, HMMetadata, HMNavigationItem, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {loadProfile, validateSiteUrl} from '@seed-hypermedia/client/profile'
import * as hmauth from '@shm/shared/hmauth'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import type {PublishDocumentInput} from '@shm/shared/universal-client'
import {getDocAttributeChanges} from '@shm/shared/utils/document-changes'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {getNavigationChanges} from '@shm/shared/utils/navigation-changes'
import {useMutation} from '@tanstack/react-query'
import {z} from 'zod'

const siteConfigSchema = z.object({
  registeredAccountUid: z.string().nullish(),
  peerId: z.string().optional(),
  addrs: z.array(z.string()).optional(),
})

function requireSiteOwner(accountUid: string): LocalWebIdentity {
  const identity = keyPairStore.get()
  if (!identity?.capabilityCid || identity.delegatedAccountUid !== accountUid) {
    throw new Error('Sign in as the space owner before changing its publication.')
  }
  return identity
}

function checkIdentity(identity: LocalWebIdentity) {
  if (keyPairStore.get() !== identity) throw new Error('Your account changed. Please try again.')
}

async function loadHome(accountUid: string): Promise<HMDocument> {
  const resource = await webUniversalClient.request('Resource', hmId(accountUid, {latest: true}))
  if (resource.type !== 'document' || !resource.document.version || !resource.document.genesis) {
    throw new Error('Publish the space before setting up its web address.')
  }
  return resource.document
}

async function publishHomeChanges(
  accountUid: string,
  identity: LocalWebIdentity,
  document: HMDocument,
  changes: PublishDocumentInput['changes'],
) {
  checkIdentity(identity)
  if (!webUniversalClient.publishDocument) throw new Error('Publishing is unavailable.')
  if (!changes.length) return
  await webUniversalClient.publishDocument({
    account: accountUid,
    signerAccountUid: accountUid,
    capability: identity.capabilityCid,
    baseVersion: document.version,
    genesis: document.genesis,
    generation: document.generationInfo?.generation,
    changes,
  })
  const id = hmId(accountUid)
  invalidateQueries([queryKeys.ENTITY, id.id])
  invalidateQueries([queryKeys.ACCOUNT, accountUid])
  invalidateQueries([queryKeys.RESOLVED_ENTITY, id.id])
}

function parseSiteUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Use a complete web address starting with https:// or http://.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use a web address starting with https:// or http://, without a username or password.')
  }
  return url
}

function publicSiteOrigin(value: string): string {
  return parseSiteUrl(value).origin
}

async function fetchSite(origin: string, path: string, options?: RequestInit) {
  try {
    return await fetch(`${origin}${path}`, {credentials: 'omit', ...options})
  } catch {
    // Browser network/CORS errors cannot be distinguished reliably. Never echo
    // the setup URL or a fetch error that could contain its registration secret.
    throw new Error(
      `Could not connect to ${origin}. Check that the server is running and allows browser requests from this site (CORS). For HTTPS, also check its certificate, then try again.`,
    )
  }
}

async function siteResponse(response: Response) {
  const data = await response.json().catch(() => {
    throw new Error('The space returned an unreadable response. Please try again.')
  })
  if (!response.ok) throw new Error(data.message || `The space returned status ${response.status}.`)
  return data
}

async function readSiteConfig(origin: string) {
  const response = await fetchSite(origin, '/hm/api/config')
  return siteConfigSchema.parse(await siteResponse(response))
}

/**
 * Connect a hosting setup URL to the owner's space, then ask the vault to name it as the space's site.
 * Leaves the page for the vault unless the space's Profile already names this site.
 */
export async function registerSite(accountUid: string, setupUrl: string): Promise<string> {
  const identity = requireSiteOwner(accountUid)
  const setup = parseSiteUrl(setupUrl)
  const isLoopback =
    setup.hostname === 'localhost' ||
    setup.hostname.endsWith('.localhost') ||
    setup.hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(setup.hostname)
  if (new URL(window.location.origin).protocol === 'https:' && setup.protocol === 'http:' && !isLoopback) {
    throw new Error(
      'This page uses HTTPS, so your browser cannot connect to an HTTP hosting server. Enable HTTPS on that server and use its HTTPS setup URL. Localhost HTTP is allowed for development.',
    )
  }
  // A private space can announce its server before this gateway can read its home.
  const account = await webUniversalClient.request('StrictAccount', accountUid)
  if (account.type !== 'account' || !account.isPrivate) await loadHome(accountUid)
  const siteUrl = setup.origin
  const config = await readSiteConfig(siteUrl)
  if (config.registeredAccountUid && config.registeredAccountUid !== accountUid) {
    throw new Error(`${siteUrl} is already registered to another space.`)
  }
  if (!config.registeredAccountUid) {
    const registrationSecret = setup.searchParams.get('secret')
    if (!registrationSecret) throw new Error('The setup URL is missing its registration secret.')
    // The browser publishes to its current web gateway; it has no local libp2p daemon.
    const source =
      siteUrl === window.location.origin ? {...config, addrs: []} : await readSiteConfig(window.location.origin)
    if (!source.peerId || !source.addrs || (!source.addrs.length && config.peerId !== source.peerId)) {
      throw new Error('The publishing gateway does not expose a reachable peer. Please try again.')
    }
    // Public gateway config includes the peer suffix; registration adds it to
    // each address itself, as it does for addresses from the desktop daemon.
    const peerSuffix = `/p2p/${source.peerId}`
    const addrs = source.addrs.map((address) =>
      address.endsWith(peerSuffix) ? address.slice(0, -peerSuffix.length) : address,
    )
    checkIdentity(identity)
    const response = await fetchSite(siteUrl, '/hm/api/register', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({registrationSecret, accountUid, peerId: source.peerId, addrs}),
    })
    await siteResponse(response)
  }
  // Registration may have succeeded on a previous attempt, which may also have named the site already.
  checkIdentity(identity)
  await requestSiteUrl(accountUid, siteUrl)
  return siteUrl
}

/** Browser counterpart of the desktop site's registration mutation. */
export function useSiteRegistration(accountUid: string) {
  return useMutation({mutationFn: ({url}: {url: string}) => registerSite(accountUid, url)})
}

type HomeDocumentUpdate = {
  metadata?: HMMetadata
  /** Merge edited fields with the latest published metadata to preserve concurrent changes. */
  updateMetadata?: (current: HMMetadata) => HMMetadata
  navigation?: HMNavigationItem[]
}

/** Publish only requested home metadata/navigation edits using its latest version and owner delegation. */
export async function updateHomeDocument(
  accountUid: string,
  {metadata, updateMetadata, navigation}: HomeDocumentUpdate,
) {
  const identity = requireSiteOwner(accountUid)
  const document = await loadHome(accountUid)
  const nextMetadata = updateMetadata ? updateMetadata(document.metadata) : metadata
  await publishHomeChanges(accountUid, identity, document, [
    ...(nextMetadata ? getDocAttributeChanges(nextMetadata, document.metadata) : []),
    ...(navigation ? getNavigationChanges(navigation, document.detachedBlocks?.navigation) : []),
  ])
}

/** Update a space's home metadata or navigation with its current version and delegated owner signature. */
export function useUpdateHomeDocument(accountUid: string) {
  return useMutation({mutationFn: (input: HomeDocumentUpdate) => updateHomeDocument(accountUid, input)})
}

/**
 * Finish a hosting move or activated domain without replacing a custom domain or a newer publication choice.
 * The change leaves the page for the vault, so a `background` caller, which the owner didn't just start,
 * gets an error asking them to confirm it instead.
 */
export async function updateMovedSitePublication(
  id: UnpackedHypermediaId,
  oldUrl: string,
  newUrl: string,
  {background = false}: {background?: boolean} = {},
) {
  if (id.path?.length) throw new Error('Only a space home can have a web address.')
  requireSiteOwner(id.uid)
  if ((await loadSiteUrl(id.uid)) !== oldUrl) return
  if (background) throw new Error('Select Retry to confirm the new address in your vault.')
  await requestSiteUrl(id.uid, publicSiteOrigin(newUrl))
}

/** Where the vault sends the signed Profile back to this site. */
export const SITE_CALLBACK_PATH = '/hm/site/callback'

// Auth state is shared across tabs. Each Vault round trip owns its return path.
const siteRequestKey = (state: string) => `site_url_request:${state}`

const pendingSiteRequestSchema = z.object({
  account: z.string(),
  siteUrl: z.string().min(1),
  state: z.string(),
  returnUrl: z.string(),
})

/** Effective site, including legacy public home addresses. */
async function loadSiteUrl(accountUid: string): Promise<string | undefined> {
  const account = await webUniversalClient.request('StrictAccount', accountUid)
  if (account.type !== 'account') throw new Error('Unable to load the space publication. Try again.')
  return account.metadata?.siteUrl || undefined
}

/**
 * The only way this app changes the site of a space: only the account's own key can sign the Profile that
 * names it, and in the browser that key lives in the vault. So this remembers the request and what to
 * resume, then leaves the page for the vault, which returns to `SITE_CALLBACK_PATH`. The returned
 * promise only settles when there is nothing to change.
 */
export async function requestSiteUrl(accountUid: string, siteUrl: string): Promise<void> {
  const identity = requireSiteOwner(accountUid)
  validateSiteUrl(siteUrl)
  // A matching legacy home address doesn't mean the owner signed a Profile for it.
  if ((await loadProfile(webUniversalClient, accountUid))?.siteUrl === siteUrl) return
  const vaultUrl = getVaultAppUrl(identity.vaultUrl)
  if (!vaultUrl) throw new Error('Sign in again with your vault before changing the web address of this space.')
  const state = base64.encode(crypto.getRandomValues(new Uint8Array(16)))
  const url = hmauth.buildSiteRequestUrl(vaultUrl, {
    account: accountUid,
    siteUrl,
    redirectUri: `${window.location.origin}${SITE_CALLBACK_PATH}`,
    state,
  })
  checkIdentity(identity)
  // Never persist or revisit a setup link containing the registration secret.
  const {pathname, search, hash} = window.location
  const returnUrl = pathname === '/hm/register' ? '/' : `${pathname}${search}${hash}`
  await setAuthState(siteRequestKey(state), JSON.stringify({account: accountUid, siteUrl, state, returnUrl}))
  window.location.assign(url)
  // The page is leaving; keep callers busy until it does.
  return new Promise<void>(() => {})
}

/** What the vault answered, and where to resume after it. */
export type SiteRequestResult = {
  /** The page that asked for the change. */
  returnUrl: string
  /** The hosting dialog to reopen there. */
  hosting: WebDomainRequest
  /** The site the space now has, or null when the owner declined in the vault. */
  siteUrl: string | null
}

/**
 * Finish the request `requestSiteUrl` sent to the vault, from the URL it came back to. Accepts only a
 * Profile signed by the space's own key that names the requested site, and publishes it to this site.
 */
export async function completeSiteRequest(href: string): Promise<SiteRequestResult> {
  const callback = hmauth.parseSiteCallback(href)
  if (!callback) throw new Error('Your vault returned no answer.')
  const key = siteRequestKey(callback.state)
  const saved = await getAuthState(key)
  let parsed: ReturnType<typeof pendingSiteRequestSchema.safeParse> | undefined
  try {
    parsed = pendingSiteRequestSchema.safeParse(saved ? JSON.parse(saved) : null)
  } catch {
    // An unreadable request is treated as none.
  }
  if (!parsed?.success) throw new Error('No web address change was started in this browser.')
  const pending = parsed.data
  if (callback.state !== pending.state) throw new Error('This answer from your vault is for another request.')
  const id = hmId(pending.account)
  if (callback.error === undefined) {
    hmauth.verifySiteProfile(callback.profile.decoded, pending.account, pending.siteUrl)
    await webUniversalClient.publish({blobs: [{cid: callback.profile.cid.toString(), data: callback.profile.data}]})
    invalidateQueries([queryKeys.ACCOUNT, pending.account])
    invalidateQueries([queryKeys.ENTITY, id.id])
    invalidateQueries([queryKeys.RESOLVED_ENTITY, id.id])
  }
  await deleteAuthState(key)
  return {
    returnUrl: safeNextPath(pending.returnUrl),
    hosting: {id, requesterUid: pending.account, view: 'settings'},
    siteUrl: callback.error === undefined ? pending.siteUrl : null,
  }
}
