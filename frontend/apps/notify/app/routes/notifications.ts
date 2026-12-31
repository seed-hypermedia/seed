import {createRequestAudience} from '@/request-audience'
import {daemonAuth} from '@/daemon-auth'
import {grpcClient} from '@/notify-request'
import {createSpaceCoverage} from '@/space-coverage'
import {BadRequestError, cborApiAction} from '@/server-api'
import {getEmailSubscribersForAccount} from '@/db'
import {applyNotificationActionsForAccount, getNotificationStateSnapshot} from '@/notification-state'
import {validateSignature} from '@/validate-signature'
import {resolveAccountId} from '@/verify-delegation'
import {encode as cborEncode} from '@ipld/dag-cbor'
import {base58btc} from 'multiformats/bases/base58'
import {z} from 'zod'

const notificationMutationActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mark-event-read'),
    eventId: z.string(),
    eventAtMs: z.number(),
  }),
  z.object({
    type: z.literal('mark-event-unread'),
    eventId: z.string(),
    eventAtMs: z.number(),
    otherLoadedEvents: z.array(
      z.object({
        eventId: z.string(),
        eventAtMs: z.number(),
      }),
    ),
  }),
  z.object({
    type: z.literal('mark-all-read'),
    markAllReadAtMs: z.number(),
  }),
  z.object({
    type: z.literal('mark-site-read'),
    siteUid: z.string(),
  }),
  z.object({
    type: z.literal('set-config'),
    email: z.string(),
    createdAtMs: z.number(),
  }),
  z.object({
    type: z.literal('resend-config-verification'),
    createdAtMs: z.number(),
  }),
  z.object({
    type: z.literal('remove-config'),
  }),
])

const notificationAction = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('get-notification-state'),
    signer: z.instanceof(Uint8Array),
    time: z.number(),
    sig: z.instanceof(Uint8Array),
    accountUid: z.string().optional(),
    beforeMs: z.number().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    siteUid: z.string().optional(),
    privateSpace: z.boolean().optional(),
    siteReadMarks: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('apply-notification-actions'),
    signer: z.instanceof(Uint8Array),
    time: z.number(),
    sig: z.instanceof(Uint8Array),
    accountUid: z.string().optional(),
    beforeMs: z.number().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    siteUid: z.string().optional(),
    privateSpace: z.boolean().optional(),
    siteReadMarks: z.boolean().optional(),
    actions: z.array(notificationMutationActionSchema),
  }),
  z.object({
    action: z.literal('get-email-subscribers'),
    signer: z.instanceof(Uint8Array),
    time: z.number(),
    sig: z.instanceof(Uint8Array),
    accountUid: z.string().optional(),
  }),
])

const spaceCoverage = createSpaceCoverage({
  readsClosedContent: () => daemonAuth.readsClosedContent(),
  checkPrivateAccess: async (account) => (await grpcClient.accessControl.checkPrivateAccess({account})).allowed,
})

const requestAudience = createRequestAudience({ownServiceUrl: process.env.NOTIFY_SERVICE_HOST})

export type NotificationAction = z.infer<typeof notificationAction>

/** Signed CBOR API: POST only. */
export const POST = cborApiAction<NotificationAction, any>(async (signedPayload) => {
  const {sig, ...restPayload} = signedPayload
  const signerUid = base58btc.encode(signedPayload.signer)
  const now = Date.now()

  const isValid = await validateSignature(signedPayload.signer, signedPayload.sig, cborEncode(restPayload))
  if (!isValid) {
    console.warn('[notifications] invalid signature', {
      signerUid,
      action: restPayload.action,
    })
    throw new BadRequestError('Invalid signature')
  }

  const timeDiff = Math.abs(now - restPayload.time)
  if (timeDiff > 20_000) {
    console.warn('[notifications] invalid request time', {
      signerUid,
      action: restPayload.action,
      requestTime: restPayload.time,
      now,
    })
    throw new BadRequestError('Request time invalid')
  }

  // Signed with the rest of the payload, so nobody but the signer chose it.
  const {bound: boundToThisService} = requestAudience.check((restPayload as {audience?: unknown}).audience)

  const accountId = await resolveAccountId(signedPayload.signer, signedPayload.accountUid)

  if (restPayload.action === 'get-email-subscribers') {
    // The resolved accountId scopes the query, so a signer can only list
    // subscribers of the site they own (or are a delegated agent of).
    return {subscribers: getEmailSubscribersForAccount(accountId)}
  }

  // The client says the inbox it asks for is that of a private space. An empty answer from a service that cannot
  // read the space would look like "nothing happened", so such a request fails instead.
  if (restPayload.siteUid && restPayload.privateSpace) {
    await spaceCoverage.requireCoverage(restPayload.siteUid)
  }

  const page = {
    beforeMs: restPayload.beforeMs,
    limit: restPayload.limit,
    siteUid: restPayload.siteUid,
    // Rows about closed content go only to the account's own key: a delegated session key reads no private
    // content, so it is told nothing about it. And only in answer to a request written for this service.
    includePrivate: signerUid === accountId && boundToThisService,
    siteReadMarks: restPayload.siteReadMarks === true,
  }

  if (restPayload.action === 'get-notification-state') {
    return getNotificationStateSnapshot(accountId, page)
  }

  if (restPayload.action === 'apply-notification-actions') {
    return applyNotificationActionsForAccount(accountId, restPayload.actions, page, {signerUid})
  }

  throw new BadRequestError('Invalid action')
})
