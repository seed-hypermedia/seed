import {grpcClient} from '@/grpc-client'
import {client} from '@/trpc'
import {toPlainMessage} from '@bufbuild/protobuf'
import {ListAccountsRequest} from '@shm/shared'
import {accountMetadataFromAccount} from '@shm/shared/account-metadata'
import {queryKeys} from '@shm/shared/models/query-keys'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useQuery} from '@tanstack/react-query'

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

export function useDraft(id: string | undefined) {
  return useQuery({
    queryKey: [queryKeys.DRAFT, id],
    queryFn: () => client.drafts.get.query(id),
    enabled: !!id,
    keepPreviousData: false,
  })
}
