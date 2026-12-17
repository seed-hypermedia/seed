/**
 * Loading an account's current Profile, so updates can carry over every field they leave alone.
 */

import type {Profile} from './blobs'
import type {HMAccountResult, HMGetCIDOutput} from './hm-types'
import {dagJsonToIpld} from './dag-json'

/**
 * Any client that can make the two Seed API requests this needs, such as a SeedClient or the
 * apps' universal client. Kept to these two so either one fits however its types were built.
 */
export type ProfileClient = {
  request(key: 'Account', input: string): Promise<unknown>
  request(key: 'GetCID', input: {cid: string}): Promise<unknown>
}

/**
 * The newest Profile blob signed by the account's own key, decoded with all its fields,
 * including ones this client does not know. Undefined when the account has no Profile,
 * or when it is an alias of another account.
 */
export async function loadProfile(client: ProfileClient, accountUid: string): Promise<Profile | undefined> {
  const account = (await client.request('Account', accountUid)) as HMAccountResult
  if (account.type !== 'account' || account.id.uid !== accountUid || !account.profileVersion) return undefined
  const {value} = (await client.request('GetCID', {cid: account.profileVersion})) as HMGetCIDOutput
  const profile = dagJsonToIpld(value) as Profile | undefined
  if (profile?.type !== 'Profile') {
    throw new Error(`Blob ${account.profileVersion} of account ${accountUid} is not a Profile`)
  }
  return profile
}
