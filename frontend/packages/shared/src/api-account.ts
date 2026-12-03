import {HMRequestImplementation, HMRequestParams} from './api-types'
import {accountMetadataFromAccount} from './account-metadata'
import {GRPCClient} from './grpc-client'
import {
  HMAccountNotFound,
  HMAccountPayload,
  HMAccountRequest,
  HMAccountResult,
  HMMetadataPayload,
} from '@seed-hypermedia/client/hm-types'
import {getErrorMessage, HMNotFoundError} from './models/entity'
import {hmId} from './utils'

export const AccountParams: HMRequestParams<HMAccountRequest> = {
  inputToParams: (input: string) => ({id: input}),
  paramsToInput: (params: Record<string, string>) => params.id!,
}

/** How many alias hops are followed before an account is treated as unresolvable. */
export const MAX_ALIAS_DEPTH = 10

type GRPCAccount = Parameters<typeof accountMetadataFromAccount>[0] & {aliasAccount?: string}

/**
 * Follows alias chains for a set of accounts, asking `fetch` once per hop for every account still
 * unresolved. `fetch` leaves out accounts it cannot find.
 *
 * The result is keyed by the uid that was asked for. The payload's `id.uid` is the account that
 * owns the profile: the same uid, or the end of the alias chain when the asked uid is an alias.
 * Accounts that are unknown, fail to load, or sit in an alias cycle are left out.
 */
async function resolveAccounts(
  uids: string[],
  fetch: (uids: string[]) => Promise<Record<string, GRPCAccount | undefined>>,
): Promise<Record<string, HMMetadataPayload>> {
  const accounts: Record<string, HMMetadataPayload> = {}
  // Account to look up next -> the uids that were originally asked for and lead to it.
  let pending = new Map<string, string[]>()
  for (const uid of uids) {
    if (uid && !pending.has(uid)) pending.set(uid, [uid])
  }

  for (let hop = 0; hop <= MAX_ALIAS_DEPTH && pending.size > 0; hop++) {
    const found = await fetch(Array.from(pending.keys()))
    const next = new Map<string, string[]>()
    pending.forEach((requestedUids, uid) => {
      const account = found[uid]
      if (!account) return
      if (account.aliasAccount) {
        next.set(account.aliasAccount, [...(next.get(account.aliasAccount) ?? []), ...requestedUids])
        return
      }
      const payload = {id: hmId(uid), metadata: accountMetadataFromAccount(account)}
      requestedUids.forEach((requestedUid) => {
        accounts[requestedUid] = payload
      })
    })
    pending = next
  }

  return accounts
}

/**
 * Loads many accounts with one batched request per alias hop. See `resolveAccounts` for the shape
 * of the result. Never throws: accounts that cannot be loaded are left out.
 */
export async function loadAccounts(client: GRPCClient, uids: string[]): Promise<Record<string, HMMetadataPayload>> {
  return resolveAccounts(uids, async (ids) => {
    try {
      const batch = await client.documents.batchGetAccounts({ids})
      // A failed lookup still leaves an empty account in the map, so the error decides.
      return Object.fromEntries(ids.map((id) => [id, batch.errors[id] ? undefined : batch.accounts[id]]))
    } catch (e) {
      console.error(`Error loading accounts ${ids.join(', ')}:`, e)
      return {}
    }
  })
}

/** Loads one account, following aliases. Its `id.uid` is the account that owns the profile. */
export async function loadAccount(client: GRPCClient, uid: string): Promise<HMAccountResult> {
  const accounts = await resolveAccounts([uid], async ([id]) => {
    try {
      return {[id!]: await client.documents.getAccount({id: id!})}
    } catch (e) {
      if (!(getErrorMessage(e) instanceof HMNotFoundError)) console.error(`Error loading account ${id}:`, e)
      return {}
    }
  })
  const account = accounts[uid]
  if (!account) return {type: 'account-not-found', uid} satisfies HMAccountNotFound
  return {type: 'account', ...account} satisfies HMAccountPayload
}

export const Account: HMRequestImplementation<HMAccountRequest> = {
  async getData(grpcClient: GRPCClient, input: string): Promise<HMAccountResult> {
    return await loadAccount(grpcClient, input)
  },
}
