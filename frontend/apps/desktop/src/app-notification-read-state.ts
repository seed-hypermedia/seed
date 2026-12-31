import z from 'zod'
import {
  getLocalNotificationReadState,
  getLocalNotificationSyncStatus,
  handleNotifyServiceHostChanged,
  markSiteNotificationsRead,
  markNotificationEventRead,
  markNotificationEventUnread,
  startNotificationReadBackgroundSync,
  privateSpaceInboxIsCovered,
  syncNotificationsNow,
} from './app-notifications'
import {t} from './app-trpc'

export {handleNotifyServiceHostChanged, startNotificationReadBackgroundSync}

/** An account uid alone means the account's default service; `serviceHost` names a space's own service. */
const scopeInput = z.union([z.string(), z.object({accountUid: z.string(), serviceHost: z.string().nullish()})])

function parseScope(input: z.infer<typeof scopeInput>) {
  return typeof input === 'string' ? {accountUid: input, serviceHost: null} : input
}

export const notificationReadApi = t.router({
  getLocalState: t.procedure.input(scopeInput).query(async ({input}) => {
    const scope = parseScope(input)
    return getLocalNotificationReadState(scope.accountUid, scope.serviceHost)
  }),
  markEventRead: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        serviceHost: z.string().nullish(),
        eventId: z.string(),
        eventAtMs: z.number(),
      }),
    )
    .mutation(async ({input}) => {
      return markNotificationEventRead(input)
    }),
  markEventUnread: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        serviceHost: z.string().nullish(),
        eventId: z.string(),
        eventAtMs: z.number(),
        otherLoadedEvents: z.array(
          z.object({
            eventId: z.string(),
            eventAtMs: z.number(),
          }),
        ),
      }),
    )
    .mutation(async ({input}) => {
      return markNotificationEventUnread(input)
    }),
  markAllRead: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        serviceHost: z.string().nullish(),
        siteUid: z.string(),
      }),
    )
    .mutation(async ({input}) => {
      return markSiteNotificationsRead(input)
    }),
  privateSpaceInboxIsCovered: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        serviceHost: z.string().nullish(),
        notifyServiceHost: z.string().optional(),
        spaceUid: z.string(),
      }),
    )
    .query(async ({input}) => {
      return privateSpaceInboxIsCovered(input)
    }),
  syncNow: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        serviceHost: z.string().nullish(),
        notifyServiceHost: z.string().optional(),
      }),
    )
    .mutation(async ({input}) => {
      return syncNotificationsNow(input)
    }),
  getSyncStatus: t.procedure.input(scopeInput).query(async ({input}) => {
    const scope = parseScope(input)
    return getLocalNotificationSyncStatus(scope.accountUid, scope.serviceHost)
  }),
})
