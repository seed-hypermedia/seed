import {client} from '@/trpc'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useMutation, useQuery} from '@tanstack/react-query'
type NotificationReadMutationResult = {
  accountId: string
  readStateChanged?: boolean
  syncStatusChanged?: boolean
}

function invalidateChangedNotificationQueries(result: NotificationReadMutationResult) {
  if (result.readStateChanged ?? true) {
    invalidateQueries([queryKeys.NOTIFICATION_READ_STATE, result.accountId])
  }
  if (result.syncStatusChanged ?? true) {
    invalidateQueries([queryKeys.NOTIFICATION_SYNC_STATUS, result.accountId])
  }
}

export function useLocalNotificationReadState(
  accountUid: string | null | undefined,
  serviceHost: string | null = null,
) {
  return useQuery({
    queryKey: [queryKeys.NOTIFICATION_READ_STATE, accountUid, serviceHost],
    queryFn: () => client.notificationRead.getLocalState.query({accountUid: accountUid!, serviceHost}),
    enabled: !!accountUid,
  })
}

export function useNotificationSyncStatus(accountUid: string | null | undefined, serviceHost: string | null = null) {
  return useQuery({
    queryKey: [queryKeys.NOTIFICATION_SYNC_STATUS, accountUid, serviceHost],
    queryFn: () => client.notificationRead.getSyncStatus.query({accountUid: accountUid!, serviceHost}),
    enabled: !!accountUid,
    refetchInterval: 5_000,
  })
}

export function useMarkNotificationEventRead() {
  return useMutation({
    mutationFn: (input: {accountUid: string; serviceHost?: string | null; eventId: string; eventAtMs: number}) =>
      client.notificationRead.markEventRead.mutate(input),
    onSuccess: (result) => {
      invalidateChangedNotificationQueries(result)
    },
  })
}

export function useMarkNotificationEventUnread() {
  return useMutation({
    mutationFn: (input: {
      accountUid: string
      serviceHost?: string | null
      eventId: string
      eventAtMs: number
      otherLoadedEvents: Array<{eventId: string; eventAtMs: number}>
    }) => client.notificationRead.markEventUnread.mutate(input),
    onSuccess: (result) => {
      invalidateChangedNotificationQueries(result)
    },
  })
}

/** Marks every notification of one space read. */
export function useMarkAllNotificationsRead() {
  return useMutation({
    mutationFn: (input: {accountUid: string; serviceHost?: string | null; siteUid: string}) =>
      client.notificationRead.markAllRead.mutate(input),
    onSuccess: (result) => {
      invalidateChangedNotificationQueries(result)
    },
  })
}

export function useSyncNotificationReadState() {
  return useMutation({
    mutationFn: (input: {accountUid: string; serviceHost?: string | null; notifyServiceHost?: string}) =>
      client.notificationRead.syncNow.mutate(input),
  })
}
