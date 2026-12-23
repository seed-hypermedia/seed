import {grpcClient} from '@/client.server'
import {encodeBase64, INVITE_ID_PATTERN, inviteDaemonError, inviteError} from '@/invites.server'
import type {ActionFunction} from '@remix-run/node'
import {json} from '@remix-run/node'

/**
 * Hands out a stored invite, once, and forgets it.
 *
 * Returns `{statement, encryptedKey}` (bytes as base64), or 404 when nothing
 * waits under the ID: it was redeemed, it expired, or it never existed. The
 * answer is the same in the three cases. POST only, so that a link preview or
 * a prefetch can't use a link up. Nobody signs in: the ID is unguessable, and
 * what comes back is useless without the link's key.
 */
export const action: ActionFunction = async ({request, params}) => {
  if (request.method !== 'POST') return inviteError(405, 'Method not allowed')

  const id = params.id ?? ''
  if (!INVITE_ID_PATTERN.test(id)) return inviteError(404, 'invite not found')

  try {
    const invite = await grpcClient.daemon.redeemInvite({id})
    return json(
      {statement: encodeBase64(invite.statement), encryptedKey: encodeBase64(invite.encryptedKey)},
      {headers: {'Cache-Control': 'no-store'}},
    )
  } catch (e) {
    return inviteDaemonError(e)
  }
}

export const loader = async () => inviteError(405, 'Method not allowed')
