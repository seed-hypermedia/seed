import {HMRequestImplementation} from './api-types'
import {accountMetadataFromAccount} from './account-metadata'
import {GRPCClient} from './grpc-client'
import {
  HMAccountNotFound,
  HMAccountPayload,
  HMAccountRequest,
  HMAccountResult,
  HMMetadataPayload,
  HMStrictAccountRequest,
} from '@seed-hypermedia/client/hm-types'
import {Code, ConnectError} from '@connectrpc/connect'
import {hmId} from './utils'

export const AccountParams = {
  inputToParams: (input: string) => ({id: input}),
  paramsToInput: (params: Record<string, string>) => params.id!,
}

/**
 * Display callers can render without account metadata. Profile writers need a definitive lookup.
 */
export async function loadAccount(client: GRPCClient, uid: string): Promise<HMAccountResult> {
  try {
    return await loadStrictAccount(client, uid)
  } catch (error) {
    console.error(`Error loading account ${uid}:`, error)
    return {type: 'account-not-found', uid}
  }
}

async function loadStrictAccount(client: GRPCClient, uid: string): Promise<HMAccountResult> {
  try {
    const grpcAccount = await client.documents.getAccount({id: uid})
    if (grpcAccount.aliasAccount) {
      return await loadStrictAccount(client, grpcAccount.aliasAccount)
    }
    return {
      type: 'account',
      id: hmId(uid, {version: grpcAccount.homeDocumentInfo?.version}),
      metadata: accountMetadataFromAccount(grpcAccount),
      ...(grpcAccount.isPrivate ? {isPrivate: true} : {}),
      ...(grpcAccount.profile?.version ? {profileVersion: grpcAccount.profile.version} : {}),
    } satisfies HMAccountPayload
  } catch (e) {
    if (ConnectError.from(e).code !== Code.NotFound) throw e
    return {
      type: 'account-not-found',
      uid,
    } satisfies HMAccountNotFound
  }
}

/**
 * Comments and collaborator lists can still show the accounts that loaded.
 */
export async function loadAccounts(client: GRPCClient, uids: string[]): Promise<Record<string, HMMetadataPayload>> {
  const results = await Promise.all(uids.map((uid) => loadAccount(client, uid)))
  const accounts: Record<string, HMMetadataPayload> = {}
  results.forEach((result, index) => {
    const uid = uids[index]
    if (uid && result.type === 'account') {
      const {type, ...payload} = result
      accounts[uid] = payload
    }
  })
  return accounts
}

export const Account: HMRequestImplementation<HMAccountRequest> = {getData: loadAccount}
export const StrictAccount: HMRequestImplementation<HMStrictAccountRequest> = {getData: loadStrictAccount}
