import z from 'zod'

export const NotificationAuthorSchema = z.object({
  uid: z.string(),
  name: z.string().nullable(),
  icon: z.string().nullable(),
})
export const NotificationTargetSchema = z.object({
  uid: z.string(),
  path: z.array(z.string()).nullable(),
  name: z.string().nullable(),
  version: z.string().nullable().optional(),
  blockRef: z.string().nullable().optional(),
})
export const NotificationReasonSchema = z.enum([
  'mention',
  'reply',
  'discussion',
  'site-doc-update',
  'site-new-discussion',
  'user-comment',
])
export const NotificationPayloadSchema = z.object({
  feedEventId: z.string(),
  eventAtMs: z.number(),
  reason: NotificationReasonSchema,
  eventType: z.string(),
  author: NotificationAuthorSchema,
  target: NotificationTargetSchema,
  commentId: z.string().nullable(),
  // Optional for notifications stored before thread-aware routing was added.
  threadRoot: z.string().nullable().optional(),
  sourceId: z.string().nullable(),
  citationType: z.enum(['d', 'c']).nullable(),
  /**
   * True when the notification is about content only the private members of its space read. The notify service
   * returns such rows only to a request signed by the account's own key (see `notificationVisibleToSigner`).
   */
  private: z.boolean().optional(),
})
export type NotificationPayload = z.infer<typeof NotificationPayloadSchema>

export const NotificationInboxResponseSchema = z.object({
  accountId: z.string(),
  notifications: z.array(NotificationPayloadSchema),
  hasMore: z.boolean(),
  oldestEventAtMs: z.number().nullable(),
})
export type NotificationInboxResponse = z.infer<typeof NotificationInboxResponseSchema>
