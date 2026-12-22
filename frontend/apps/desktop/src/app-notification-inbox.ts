import z from 'zod'
import {
  getLocalNotificationInbox,
  getLocalUnreadNotificationsBySpace,
  getNotificationIngestStatus,
  startNotificationInboxBackgroundIngestor,
} from './app-notifications'
import {t} from './app-trpc'

export {startNotificationInboxBackgroundIngestor}

export const notificationInboxApi = t.router({
  getLocalInbox: t.procedure
    .input(
      z.object({
        accountUid: z.string(),
        /** The notify service of a space's own site. Absent means the account's default service. */
        serviceHost: z.string().nullish(),
      }),
    )
    .query(async ({input}) => {
      return getLocalNotificationInbox(input.accountUid, input.serviceHost)
    }),
  getUnreadBySpace: t.procedure.input(z.object({accountUid: z.string()})).query(async ({input}) => {
    return getLocalUnreadNotificationsBySpace(input.accountUid)
  }),
  getIngestStatus: t.procedure.query(async () => {
    return getNotificationIngestStatus()
  }),
})
