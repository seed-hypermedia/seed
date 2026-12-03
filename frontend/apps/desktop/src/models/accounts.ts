import {grpcClient} from '@/grpc-client'
import {useMyAccountIds} from '@/models/daemon'
import {client} from '@/trpc'
import {toPlainMessage} from '@bufbuild/protobuf'
import {Code, ConnectError} from '@connectrpc/connect'
import {HMDraft} from '@seed-hypermedia/client/hm-types'
import {ListAccountsRequest} from '@shm/shared'
import {accountMetadataFromAccount} from '@shm/shared/account-metadata'
import {GRPCClient} from '@shm/shared/grpc-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useQueries, useQuery, UseQueryOptions} from '@tanstack/react-query'

/**
 * The accounts the node knows. Nothing polls it: the main process invalidates `LIST_ACCOUNTS` when a
 * Ref, Comment or Profile arrives (see `app-sync.ts`).
 */
export function useAccountList({queryOptions}: {queryOptions?: Partial<ListAccountsRequest>} = {}) {
  const q = useQuery({
    queryKey: [queryKeys.LIST_ACCOUNTS],
    queryFn: async () => {
      const res = await grpcClient.documents.listAccounts(queryOptions ?? {})

      const accounts = res.accounts.map((account) => ({
        ...toPlainMessage(account),
        metadata: accountMetadataFromAccount(account),
      }))
      const accountsMetadata = Object.fromEntries(
        accounts.map((account) => [
          account.id,
          {
            metadata: account.metadata,
            id: hmId(account.id),
          },
        ]),
      )
      return {
        accounts,
        accountsMetadata,
      }
    },
    // Read again when a page showing it is opened or its window gets the focus after this long, in case the feed
    // did not report a change.
    staleTime: 60_000,
  })
  return q
}

/*
 * @deprecated use useMyAccountIds for multi-account support
 */
export function useMyAccount_deprecated() {
  const accountKeys = useMyAccountIds()
  if (!accountKeys.data) return null
  if (!accountKeys.data.length) return null
  // if (accountKeys.data.length > 1)
  //   throw new Error('Not supporting multiple accounts yet.')
  const accountId = accountKeys.data[0]
  if (!accountId) return null
  return accountId
}

export function useDraft(id: string | undefined) {
  return useQuery({
    queryKey: [queryKeys.DRAFT, id],
    queryFn: () => client.drafts.get.query(id),
    enabled: !!id,
    keepPreviousData: false,
  })
}

export function useDrafts(draftIds: string[]) {
  return useQueries({
    queries: draftIds.map((draftId) => queryDraft({grpcClient, draftId})),
  })
}

export function queryDraft({
  draftId,
  ...options
}: {
  draftId?: string
  grpcClient?: GRPCClient
} & UseQueryOptions<HMDraft | null>): UseQueryOptions<HMDraft | null> {
  return {
    enabled: !!draftId,
    queryKey: [queryKeys.DRAFT, draftId],
    useErrorBoundary: false,
    queryFn: async () => {
      let draft: HMDraft | null = null
      if (!draftId) return null
      try {
        const draftReq = await client.drafts.get.query(draftId)
        draft = draftReq
      } catch (error) {
        const connectErr = ConnectError.from(error)
        if ([Code.Unknown, Code.NotFound].includes(connectErr.code)) {
          // either the entity is unknown (no changes) or 404
        } else {
          console.log('queryProfile draft ERROR', connectErr)
          throw Error(`DRAFT get Error: ${connectErr.code} ${JSON.stringify(connectErr, null)}`)
        }
      }

      return draft
    },
    ...options,
  }
}
