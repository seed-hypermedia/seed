import {grpcClient} from '@/client.server'
import {
  decodeBase64,
  inviteDaemonError,
  inviteError,
  inviteStatementSpace,
  MAX_INVITE_BODY_BYTES,
} from '@/invites.server'
import {parseRequest} from '@/request'
import {getConfig} from '@/site-config.server'
import type {ActionFunction} from '@remix-run/node'
import {json} from '@remix-run/node'

/**
 * Stores an invite link's server half for the space this hostname serves.
 *
 * Takes `{statement, encryptedKey, expireSeconds?}` (bytes as base64) and
 * returns `{id, expireTime}`. Nobody signs in: the statement carries the
 * space's signature, which the daemon checks, and only the registered space's
 * invites are taken. What is stored can't be used without the link's key,
 * which never reaches the server.
 */
export const action: ActionFunction = async ({request}) => {
  if (request.method !== 'POST') return inviteError(405, 'Method not allowed')

  const text = await request.text()
  if (text.length > MAX_INVITE_BODY_BYTES) return inviteError(413, 'The invite is too large')

  let body: {statement?: unknown; encryptedKey?: unknown; expireSeconds?: unknown}
  try {
    body = JSON.parse(text)
  } catch {
    return inviteError(400, 'Expected a JSON body')
  }
  if (!body || typeof body !== 'object') return inviteError(400, 'Expected a JSON object')

  const statement = decodeBase64(body.statement)
  const encryptedKey = decodeBase64(body.encryptedKey)
  if (!statement || !encryptedKey) return inviteError(400, 'statement and encryptedKey must be base64')

  const expireSeconds = body.expireSeconds ?? 0
  if (typeof expireSeconds !== 'number' || !Number.isSafeInteger(expireSeconds) || expireSeconds < 0) {
    return inviteError(400, 'expireSeconds must be a whole number of seconds')
  }

  const space = inviteStatementSpace(statement)
  if (!space) return inviteError(400, 'statement is not an invite statement')

  const {hostname} = parseRequest(request)
  const config = await getConfig(hostname)
  if (!config?.registeredAccountUid || config.registeredAccountUid !== space) {
    return inviteError(403, 'This server only keeps invites for the space it serves')
  }

  try {
    const stored = await grpcClient.daemon.storeInvite({
      statement,
      encryptedKey,
      expireSeconds: BigInt(expireSeconds),
    })
    return json(
      {id: stored.id, expireTime: stored.expireTime?.toDate().toISOString() ?? null},
      {headers: {'Cache-Control': 'no-store'}},
    )
  } catch (e) {
    return inviteDaemonError(e)
  }
}

export const loader = async () => inviteError(405, 'Method not allowed')
