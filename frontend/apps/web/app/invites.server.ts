import {Code, ConnectError} from '@connectrpc/connect'
import * as cbor from '@ipld/dag-cbor'
import {json} from '@remix-run/node'
import {base58btc} from 'multiformats/bases/base58'

/**
 * Invite links for private spaces, as the site serves them.
 *
 * The site's daemon keeps the invites. These helpers are what the routes
 * share: `POST /hm/api/invites` (the space's owner stores an invite),
 * `GET /hm/api/invites/<id>` (whoever opens the link sees which space it's
 * for) and `POST /hm/api/invites/<id>/redeem` (and then takes it). Desktop
 * daemons call them without a browser, so they carry no cookie and need no
 * CORS.
 */

/** Largest body the invite routes read. A real one is under 1 kB. */
export const MAX_INVITE_BODY_BYTES = 4096

/** The ID of an invite: 16 bytes in unpadded URL-safe base64. */
export const INVITE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** Decodes standard base64, as Go's encoding/json writes bytes. Null when it isn't. */
export function decodeBase64(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    return null
  }
  return new Uint8Array(Buffer.from(value, 'base64'))
}

/** Encodes bytes as standard base64. */
export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/**
 * The account ID of the space an invite statement is for, or null when the
 * bytes are no statement. The signature isn't checked here: the daemon does.
 */
export function inviteStatementSpace(statement: Uint8Array): string | null {
  try {
    const decoded = cbor.decode(statement) as {space?: unknown}
    if (!(decoded?.space instanceof Uint8Array) || decoded.space.length === 0) return null
    return base58btc.encode(decoded.space)
  } catch {
    return null
  }
}

/** An error answer. The body is `{error}`, which the daemon's client reads. */
export function inviteError(status: number, error: string) {
  return json({error}, {status, headers: {'Cache-Control': 'no-store'}})
}

/** Turns what the daemon refused into the HTTP answer that says the same. */
export function inviteDaemonError(e: unknown) {
  const err = ConnectError.from(e)
  switch (err.code) {
    case Code.InvalidArgument:
      return inviteError(400, err.rawMessage)
    case Code.NotFound:
      return inviteError(404, err.rawMessage)
    case Code.AlreadyExists:
      return inviteError(409, err.rawMessage)
    case Code.ResourceExhausted:
      return inviteError(429, err.rawMessage)
    default:
      console.error('invite request failed', err)
      return inviteError(502, 'The invite could not be handled. Try again.')
  }
}
