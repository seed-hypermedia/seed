import {client} from '@/trpc'
import type {NotificationPayload} from '@shm/shared/models/notification-payload'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useQuery} from '@tanstack/react-query'

const NOTIFICATION_INBOX_REFETCH_MS = 5_000

/** Loads the local desktop notification inbox for the active account. */
export function useNotificationInbox(accountUid: string | null | undefined, serviceHost: string | null = null) {
  const enabled = !!accountUid

  return useQuery<NotificationPayload[]>({
    queryKey: [queryKeys.NOTIFICATION_INBOX, accountUid, serviceHost],
    queryFn: () =>
      client.notificationInbox.getLocalInbox.query({
        accountUid: accountUid!,
        serviceHost,
      }),
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: enabled ? 'always' : false,
    refetchOnReconnect: enabled ? 'always' : false,
    refetchInterval: enabled ? NOTIFICATION_INBOX_REFETCH_MS : false,
  })
}

/**
 * Unread notifications per space for an account, keyed by the space's account uid. Drives the bell's dot and the
 * sidebar's dot on each space, so both always agree.
 */
export function useUnreadNotificationsBySpace(accountUid: string | null | undefined): Record<string, number> {
  const enabled = !!accountUid
  const unread = useQuery<Record<string, number>>({
    // Under the inbox key, so every inbox or read-state change of the account refreshes the dots.
    queryKey: [queryKeys.NOTIFICATION_INBOX, accountUid, 'unread-by-space'],
    queryFn: () => client.notificationInbox.getUnreadBySpace.query({accountUid: accountUid!}),
    enabled,
    staleTime: 0,
    refetchInterval: enabled ? NOTIFICATION_INBOX_REFETCH_MS : false,
  })
  return unread.data ?? EMPTY_COUNTS
}

const EMPTY_COUNTS: Record<string, number> = {}
