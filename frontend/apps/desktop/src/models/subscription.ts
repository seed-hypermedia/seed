import {grpcClient} from '@/grpc-client'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
// @ts-expect-error
import {hmId, UnpackedHypermediaId} from '@shm/shared/utils/entity-id-url'
import {hmIdPathToEntityQueryPath} from '@shm/shared/utils/path-api'
import {useMutation} from '@tanstack/react-query'

export function useSetSubscription() {
  return useMutation({
    mutationFn: async (input: {subscribed: boolean; id: UnpackedHypermediaId; recursive?: boolean}) => {
      if (input.subscribed) {
        await grpcClient.subscriptions.subscribe({
          account: input.id.uid,
          path: hmIdPathToEntityQueryPath(input.id.path),
          recursive: !!input.recursive,
        })
      } else {
        await grpcClient.subscriptions.unsubscribe({
          account: input.id.uid,
          path: hmIdPathToEntityQueryPath(input.id.path),
        })
      }
    },
    onSuccess: () => {
      invalidateQueries([queryKeys.SUBSCRIPTIONS])
    },
  })
}
