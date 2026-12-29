import {useNotifyServiceHost} from '@/models/gateway-settings'
import {
  useNotificationConfig,
  useRemoveNotificationConfig,
  useResendNotificationConfigVerification,
  useSetNotificationConfig,
} from '@/models/notification-config'
import {useNotificationInbox} from '@/models/notification-inbox'
import {
  useLocalNotificationReadState,
  useMarkAllNotificationsRead,
  useMarkNotificationEventRead,
  useMarkNotificationEventUnread,
  useNotificationSyncStatus,
  useSyncNotificationReadState,
} from '@/models/notification-read-state'
import {useSpaceNotifyService} from '@/models/space-notify-service'
import {useSelectedAccount} from '@/selected-account'
import {client} from '@/trpc'
import {useNavigate} from '@/utils/useNavigate'
import {markNotificationReadAndNavigate} from '@shm/shared/models/notification-helpers'
import {isNotificationEventRead, notificationMatchesSite} from '@shm/shared/models/notification-read-logic'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {spaceWithoutNotificationsMessage} from '@shm/shared/models/space-notify-service'
import {Button} from '@shm/ui/button'
import {
  NotificationEmailSettings,
  NotificationFilter,
  NotificationInbox,
  NotificationPageEmptyState,
} from '@shm/ui/notifications-page'
import {Spinner} from '@shm/ui/spinner'
import {Tooltip} from '@shm/ui/tooltip'
import {useMutation, useQuery} from '@tanstack/react-query'
import {Info} from 'lucide-react'
import {useCallback, useEffect, useMemo} from 'react'

const NOTIFICATIONS_VIEW_KEY = 'notifications-view'

/** Desktop To you tab of the space Activity view: the selected account's notifications within one space. */
export function DesktopNotificationInbox({spaceUid}: {spaceUid: string}) {
  const selectedAccount = useSelectedAccount()
  const accountUid = selectedAccount?.id.uid
  if (!accountUid) {
    return <NotificationPageEmptyState title="Notifications" description="Select an account to view notifications." />
  }
  return <NotificationInboxForAccount accountUid={accountUid} spaceUid={spaceUid} />
}

function NotificationInboxForAccount({accountUid, spaceUid}: {accountUid: string; spaceUid: string}) {
  const navigate = useNavigate()
  const notifyServiceHost = useNotifyServiceHost()
  // The space's own notify service when its site runs one; the only service that knows its private content.
  const {serviceHost, hasNoService, isResolved, isPrivate, siteUrl} = useSpaceNotifyService(spaceUid)
  // The app keeps one inbox per account and service, so an empty list here says nothing about this space. For a
  // private space it asks the service for the inbox of the space itself, which a service that cannot read the
  // space refuses. Asked again every minute, so the notice goes away once the server's operator turns it on.
  const covered = useQuery({
    queryKey: [queryKeys.NOTIFICATION_INBOX, accountUid, 'private-space-covered', spaceUid, serviceHost],
    // Only the space's own server is asked. A private space without a site has no server, and asking the default
    // service about it would tell that service who looks at which private space.
    enabled: isResolved && isPrivate && !hasNoService && Boolean(siteUrl) && Boolean(serviceHost || notifyServiceHost),
    refetchInterval: 60_000,
    useErrorBoundary: false,
    queryFn: () =>
      client.notificationRead.privateSpaceInboxIsCovered
        .query({accountUid, serviceHost, notifyServiceHost, spaceUid})
        // Not knowing is not a reason to show anything, least of all an error screen.
        .catch(() => null),
  })
  const notCovered = isResolved && isPrivate && covered.data === false
  const privateWithoutServer = isResolved && isPrivate && !siteUrl
  const readState = useLocalNotificationReadState(accountUid, serviceHost)
  const syncStatus = useNotificationSyncStatus(accountUid, serviceHost)
  const markEventRead = useMarkNotificationEventRead()
  const markEventUnread = useMarkNotificationEventUnread()
  const markAllRead = useMarkAllNotificationsRead()
  const syncNow = useSyncNotificationReadState()
  const inbox = useNotificationInbox(accountUid, serviceHost)
  const notifications = useMemo(
    () => (inbox.data || []).filter((notification) => notificationMatchesSite(notification, spaceUid)),
    [inbox.data, spaceUid],
  )

  const persistedView = useQuery({
    queryKey: [queryKeys.SETTINGS, NOTIFICATIONS_VIEW_KEY],
    queryFn: () => client.appSettings.getSetting.query(NOTIFICATIONS_VIEW_KEY),
  })
  const setPersistedView = useMutation({
    mutationFn: (view: string) => client.appSettings.setSetting.mutate({key: NOTIFICATIONS_VIEW_KEY, value: view}),
    onSuccess: () => invalidateQueries([queryKeys.SETTINGS, NOTIFICATIONS_VIEW_KEY]),
  })
  const filter: NotificationFilter = persistedView.data === 'unread' ? 'unread' : 'all'

  const isRead = useCallback(
    (item: (typeof notifications)[number]) =>
      isNotificationEventRead({
        readState: readState.data,
        eventId: item.feedEventId,
        eventAtMs: item.eventAtMs,
        siteUid: item.target.uid,
      }),
    [readState.data],
  )

  useEffect(() => {
    if (!isResolved) return
    if (!serviceHost && !notifyServiceHost) return
    if (syncNow.isLoading) return
    syncNow.mutate({accountUid, serviceHost, notifyServiceHost})
  }, [accountUid, notifyServiceHost, serviceHost, isResolved])

  return (
    <NotificationInbox
      filter={filter}
      onFilterChange={(view) => setPersistedView.mutate(view)}
      notifications={notifications}
      isNotificationRead={isRead}
      isLoading={inbox.isLoading}
      notice={
        hasNoService || notCovered || privateWithoutServer
          ? spaceWithoutNotificationsMessage({siteUrl, isPrivate})
          : null
      }
      headerActions={
        <>
          {syncNow.isLoading ? <Spinner size="small" /> : null}
          {syncStatus.data?.lastSyncError ? (
            <Tooltip content={syncStatus.data.lastSyncError}>
              <Info size={16} className="text-muted-foreground" />
            </Tooltip>
          ) : null}
          <DesktopNotificationEmailSettings accountUid={accountUid} serviceHost={serviceHost} />
          <Button
            size="sm"
            variant="outline"
            disabled={!notifications.length || markAllRead.isLoading}
            onClick={() => markAllRead.mutate({accountUid, serviceHost, siteUid: spaceUid})}
          >
            {markAllRead.isLoading ? 'Marking…' : 'Mark all as read'}
          </Button>
        </>
      }
      onOpenNotification={(item) =>
        markNotificationReadAndNavigate({
          accountUid,
          item,
          markEventRead: (params) => markEventRead.mutateAsync({...params, serviceHost}).then(() => undefined),
          navigate,
        })
      }
      onToggleNotificationRead={(item, itemIsRead) => {
        if (itemIsRead) {
          markEventUnread.mutate({
            accountUid,
            serviceHost,
            eventId: item.feedEventId,
            eventAtMs: item.eventAtMs,
            otherLoadedEvents: (inbox.data || []).map((notification) => ({
              eventId: notification.feedEventId,
              eventAtMs: notification.eventAtMs,
            })),
          })
        } else {
          markEventRead.mutate({
            accountUid,
            serviceHost,
            eventId: item.feedEventId,
            eventAtMs: item.eventAtMs,
          })
        }
      }}
    />
  )
}

function DesktopNotificationEmailSettings({accountUid, serviceHost}: {accountUid: string; serviceHost: string | null}) {
  const notifyServiceHost = useNotifyServiceHost()
  const config = useNotificationConfig(notifyServiceHost, accountUid, {
    enabled: Boolean(serviceHost || notifyServiceHost),
    serviceHost,
  })
  const setConfig = useSetNotificationConfig(notifyServiceHost, accountUid, serviceHost)
  const removeConfig = useRemoveNotificationConfig(notifyServiceHost, accountUid, serviceHost)
  const resendVerification = useResendNotificationConfigVerification(notifyServiceHost, accountUid, serviceHost)
  // A server that sends no email has no email settings to show.
  if (config.data && config.data.emailEnabled === false) return null
  return (
    <NotificationEmailSettings
      config={config.data}
      isLoading={config.isLoading}
      onSave={async (email) => {
        const result = await setConfig.mutateAsync({email})
        return {verified: Boolean(result?.verifiedTime)}
      }}
      onRemove={() => removeConfig.mutateAsync(undefined)}
      onResendVerification={() => resendVerification.mutateAsync(undefined)}
    />
  )
}
