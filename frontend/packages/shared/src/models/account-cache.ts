import type {HMMetadataPayload} from '@seed-hypermedia/client/hm-types'
import {QueryObserver} from '@tanstack/react-query'
import {useCallback, useSyncExternalStore} from 'react'
import {getQueryClient} from './query-client'
import {queryKeys} from './query-keys'

/**
 * Reads an account from the account cache without ever requesting it.
 *
 * For views that already receive a name and icon with their data, such as an avatar in a list:
 * they use this to prefer the shared cache when it has a current copy of the account, and get
 * nothing otherwise.
 * It reads the app's query client directly, so it works in any component, with or without a
 * query provider above it. During server rendering it returns nothing.
 */
export function useCachedAccount(uid: string | null | undefined): HMMetadataPayload | null | undefined {
  const client = getQueryClient()
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!uid) return () => {}
      return new QueryObserver(client, {queryKey: [queryKeys.ACCOUNT, uid], enabled: false}).subscribe(onChange)
    },
    [client, uid],
  )
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!uid) return undefined
      const state = client.getQueryState<HMMetadataPayload | null>([queryKeys.ACCOUNT, uid])
      // An invalidated entry is known to be out of date and nothing here will refetch it, so the
      // caller's own data is the better answer until some view requests the account again.
      return state?.isInvalidated ? undefined : state?.data
    },
    () => undefined,
  )
}
