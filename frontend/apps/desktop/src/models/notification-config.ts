import {client} from '@/trpc'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useMutation, useQuery} from '@tanstack/react-query'

const UNVERIFIED_NOTIFICATION_CONFIG_REFETCH_MS = 3_000

export type NotificationConfig = {
  accountId: string
  email: string | null
  verifiedTime: string | null
  verificationSendTime: string | null
  verificationExpired: boolean
  isNotifyServerConnected: boolean
  syncError: string | null
  emailEnabled: boolean
  privateContentPeerId: string | null
  lastSyncAtMs: number | null
}

export type SetNotificationConfigInput = {
  email: string
}

export function useNotificationConfig(
  notifyServiceHost: string | undefined,
  accountUid: string | undefined,
  options?: {enabled?: boolean; serviceHost?: string | null},
) {
  const serviceHost = options?.serviceHost ?? null
  const enabled = !!accountUid && (options?.enabled ?? true)
  return useQuery({
    queryKey: [queryKeys.NOTIFICATION_CONFIG, notifyServiceHost, accountUid, serviceHost],
    queryFn: () =>
      client.notificationConfig.getConfig.query({
        accountUid: accountUid!,
        notifyServiceHost,
        serviceHost,
      }),
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: enabled ? 'always' : false,
    refetchOnReconnect: enabled ? 'always' : false,
    refetchInterval: (config) =>
      enabled && config?.email && !config?.verifiedTime ? UNVERIFIED_NOTIFICATION_CONFIG_REFETCH_MS : false,
  })
}

export function useSetNotificationConfig(
  notifyServiceHost: string | undefined,
  accountUid: string | undefined,
  serviceHost: string | null = null,
) {
  return useMutation({
    mutationFn: (input: SetNotificationConfigInput) =>
      client.notificationConfig.setConfig.mutate({
        accountUid: accountUid!,
        notifyServiceHost,
        serviceHost,
        email: input.email,
      }),
    onSuccess: () => {
      invalidateQueries([queryKeys.NOTIFICATION_CONFIG, notifyServiceHost, accountUid])
    },
  })
}

export function useResendNotificationConfigVerification(
  notifyServiceHost: string | undefined,
  accountUid: string | undefined,
  serviceHost: string | null = null,
) {
  return useMutation({
    mutationFn: () =>
      client.notificationConfig.resendVerification.mutate({
        accountUid: accountUid!,
        notifyServiceHost,
        serviceHost,
      }),
    onSuccess: () => {
      invalidateQueries([queryKeys.NOTIFICATION_CONFIG, notifyServiceHost, accountUid])
    },
  })
}

export function useRemoveNotificationConfig(
  notifyServiceHost: string | undefined,
  accountUid: string | undefined,
  serviceHost: string | null = null,
) {
  return useMutation({
    mutationFn: () =>
      client.notificationConfig.removeConfig.mutate({
        accountUid: accountUid!,
        notifyServiceHost,
        serviceHost,
      }),
    onSuccess: () => {
      invalidateQueries([queryKeys.NOTIFICATION_CONFIG, notifyServiceHost, accountUid])
    },
  })
}
