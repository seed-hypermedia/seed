import {grpcClient} from '@/client.server'
import {INVITE_ID_PATTERN, inviteDaemonError, inviteError} from '@/invites.server'
import type {LoaderFunction} from '@remix-run/node'
import {json} from '@remix-run/node'

/**
 * Tells what an invite link is for, and leaves the link working.
 *
 * Returns `{space, expireTime}`: the account ID of the space, and when the
 * link stops working. Answers 404 when nothing waits under the ID: it was
 * redeemed, it expired, or it never existed, the same as redeeming does. The
 * page a link opens asks this first, so a person sees which space they join
 * before they use the link up. Nobody signs in: the ID is unguessable, and
 * the answer holds neither the statement nor the key.
 */
export const loader: LoaderFunction = async ({request, params}) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return inviteError(405, 'Method not allowed')

  const id = params.id ?? ''
  if (!INVITE_ID_PATTERN.test(id)) return inviteError(404, 'invite not found')

  try {
    const invite = await grpcClient.daemon.getInvite({id})
    return json(
      {space: invite.space, expireTime: invite.expireTime?.toDate().toISOString() ?? null},
      {headers: {'Cache-Control': 'no-store'}},
    )
  } catch (e) {
    return inviteDaemonError(e)
  }
}

export const action = async () => inviteError(405, 'Method not allowed')
