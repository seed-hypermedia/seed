import z from 'zod'
import {
  getLocalNotificationInbox,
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
      }),
    )
    .query(async ({input}) => {
      return getLocalNotificationInbox(input.accountUid)
    }),
  getIngestStatus: t.procedure.query(async () => {
    return getNotificationIngestStatus()
  }),
})
