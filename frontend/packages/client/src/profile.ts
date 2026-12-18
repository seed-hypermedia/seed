/**
 * Loading an account's current Profile, so updates can carry over every field they leave alone.
 */

import {type AnySigner, type Encoded, type Profile, updateProfile} from './blobs'
import type {HMAccountResult, HMGetCIDOutput} from './hm-types'
import {dagJsonToIpld} from './dag-json'

/**
 * Any client that can make the two Seed API requests this needs, such as a SeedClient or the
 * apps' universal client. Kept to these two so either one fits however its types were built.
 */
export type ProfileClient = {
  request(key: 'StrictAccount', input: string): Promise<unknown>
  request(key: 'GetCID', input: {cid: string}): Promise<unknown>
}

/**
 * The newest Profile blob signed by the account's own key, decoded with all its fields,
 * including ones this client does not know. Undefined when the account has no Profile,
 * or when it is an alias of another account.
 */
export async function loadProfile(client: ProfileClient, accountUid: string): Promise<Profile | undefined> {
  const account = (await client.request('StrictAccount', accountUid)) as HMAccountResult
  return profileFromAccount(client, accountUid, account)
}

async function profileFromAccount(client: ProfileClient, accountUid: string, account: HMAccountResult) {
  if (account.type !== 'account' || account.id.uid !== accountUid || !account.profileVersion) return undefined
  const {value} = (await client.request('GetCID', {cid: account.profileVersion})) as HMGetCIDOutput
  const profile = dagJsonToIpld(value) as Profile | undefined
  if (profile?.type !== 'Profile') {
    throw new Error(`Blob ${account.profileVersion} of account ${accountUid} is not a Profile`)
  }
  return profile
}

/** A ProfileClient that can also publish blobs, such as a SeedClient or the apps' universal client. */
export type ProfilePublishClient = ProfileClient & {
  publish(input: {blobs: Array<{cid: string; data: Uint8Array}>}): Promise<unknown>
}

/** A sign-in server address, not a setup link with a registration secret. */
export function validateSiteUrl(siteUrl: string): void {
  let url: URL
  try {
    url = new URL(siteUrl)
  } catch {
    throw new Error('The site address is not a complete URL.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('The site address must start with https:// or http://, without a username or password.')
  }
  if (/[?#]/.test(url.href)) {
    throw new Error('Use the server address without a query or fragment.')
  }
}

/**
 * Names the site that serves the account's space, such as `https://example.com`, in a new Profile that
 * keeps every other field of the current one. Readers outside a private space can't read its home document.
 *
 * Only read the home name for a legacy account without a Profile. Returns the new
 * Profile, or undefined when already current or a pending move no longer applies.
 */
export async function publishSiteUrl(
  client: ProfilePublishClient,
  signer: AnySigner,
  accountUid: string,
  siteUrl: string,
  loadHomeName: () => Promise<string | undefined>,
  expectedSiteUrl?: string,
): Promise<Encoded<Profile> | undefined> {
  validateSiteUrl(siteUrl)
  const account = (await client.request('StrictAccount', accountUid)) as HMAccountResult
  if (expectedSiteUrl !== undefined) {
    if (account.type !== 'account' || account.id.uid !== accountUid)
      throw new Error('Unable to load the space publication. Try again.')
    if (account.metadata?.siteUrl !== expectedSiteUrl) return undefined
  }
  const previous = await profileFromAccount(client, accountUid, account)
  if (previous?.siteUrl === siteUrl) return undefined
  const profile = await updateProfile(
    signer,
    previous,
    {siteUrl, name: previous?.name || (await loadHomeName())},
    Date.now(),
  )
  await client.publish({blobs: [{cid: profile.cid.toString(), data: profile.data}]})
  return profile
}
