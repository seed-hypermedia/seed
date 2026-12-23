/**
 * Invite links: take a one-time link to a space and sign the grant that makes
 * an account a writer of it.
 *
 * The owner of a space makes an invite key, signs a statement for it, and
 * leaves the statement on the space's server next to the key's secret,
 * encrypted. The link is `<site>/hm/invite/<id>#<link key>`: the link key
 * decrypts the secret and never reaches the server, because browsers don't
 * send fragments. Whoever opens the link first redeems it, which deletes it
 * from the server, and signs an InviteGrant with the invite key and with their
 * own account, or a session key acting for it. Before that, anyone with the
 * link can ask the site which space it is for, as often as they like.
 *
 * This is the invitee's side. It mirrors backend/blob/blob_invite_grant.go and
 * backend/blob/invites.go, and invite.test.ts holds the same test vector as
 * backend/blob/invite_vectors_test.go.
 */

import {ed25519} from '@noble/curves/ed25519.js'
import {sha256} from '@noble/hashes/sha2.js'
import * as base64 from './base64'
import {
  type Blob,
  ED25519_PRINCIPAL_SIZE,
  ED25519_SIGNATURE_SIZE,
  ED25519_VARINT_PREFIX,
  type Encoded,
  encode,
  NobleKeyPair,
  type Principal,
  principalEqual,
  sign,
  type Signature,
  type Timestamp,
} from './blobs'
import * as cbor from './cbor'
import {decrypt} from './encryption'
import {type AnySigner, toPrincipalSigner} from './signer'

/** Where a site serves invite links. */
export const INVITE_PATH = '/hm/invite/'

const INVITE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/
const LINK_KEY_SIZE = 32
const INVITE_SECRET_SIZE = 32
// Nonce, secret and authentication tag.
const SEALED_KEY_SIZE = 24 + INVITE_SECRET_SIZE + 16

/** What a space signs to make an invite: whoever holds the invite key may make one account a writer. */
export type InviteStatement = {
  /** The space the invite is for. */
  readonly space: Principal
  /** The role the invite gives. Only WRITER exists. */
  readonly role: 'WRITER'
  /** Public key of the invite key. */
  readonly inviteKey: Principal
  /** The space's signature over the fields above. */
  readonly spaceSig: Signature
}

/**
 * The blob that makes `delegate` a writer of `space`. It carries three
 * signatures, each over everything before it: the space's, the invite key's,
 * and the blob's own, by the delegate or a key acting for it.
 */
export interface InviteGrant extends Blob {
  readonly type: 'InviteGrant'
  readonly space: Principal
  readonly role: 'WRITER'
  readonly inviteKey: Principal
  readonly spaceSig: Signature
  /** The account that becomes a writer. */
  readonly delegate: Principal
  /** The invite key's signature over the statement, the space's signature and the delegate. */
  readonly inviteSig: Signature
}

/** The parts of an invite link. */
export type InviteLink = {
  /** Origin of the site that holds the invite. */
  siteUrl: string
  /** ID of the invite on that site. */
  id: string
  /** The key from the link's fragment. Never send it anywhere. */
  linkKey: Uint8Array
}

/** What a site tells about an invite that waits, to whoever holds its link. */
export type InviteInfo = {
  /** Account ID of the space the invite is for. */
  space: string
  /** When the link stops working. */
  expireTime: Date
}

/** What the site returns when a link is redeemed. */
export type RedeemedInvite = {
  /** DAG-CBOR of the InviteStatement. */
  statement: Uint8Array
  /** The invite key's secret, encrypted with the link key. */
  encryptedKey: Uint8Array
}

/** A redeemed invite, checked and decrypted, ready to sign a grant with. */
export type OpenedInvite = {
  statement: InviteStatement
  inviteKey: NobleKeyPair
}

/** Thrown when a link can't be used: malformed, used, expired, or not what its key opens. */
export class InviteError extends Error {
  constructor(
    message: string,
    /** `used` also covers expired links: the site doesn't tell them apart. */
    readonly reason: 'malformed' | 'used' | 'invalid' | 'unavailable',
  ) {
    super(message)
    this.name = 'InviteError'
  }
}

/**
 * Splits an invite link into the site, the invite's ID and the link key.
 * Pass the whole link with its fragment, such as `window.location.href`.
 */
export function parseInviteLink(link: string): InviteLink {
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    throw new InviteError('Not an invite link', 'malformed')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new InviteError('Not an invite link', 'malformed')
  if (url.username || url.password || url.search) throw new InviteError('Not an invite link', 'malformed')
  if (!url.pathname.startsWith(INVITE_PATH)) throw new InviteError('Not an invite link', 'malformed')

  const id = url.pathname.slice(INVITE_PATH.length)
  if (!INVITE_ID_PATTERN.test(id)) throw new InviteError('Not an invite link', 'malformed')

  let linkKey: Uint8Array
  try {
    linkKey = base64.decode(url.hash.slice(1))
  } catch {
    linkKey = new Uint8Array()
  }
  if (linkKey.length !== LINK_KEY_SIZE) {
    throw new InviteError('The invite link is incomplete: its key is missing or cut short', 'malformed')
  }

  return {siteUrl: url.origin, id, linkKey}
}

/** The ID of the invite made with an invite key. A grant's `inviteKey` tells which link it came from. */
export function inviteId(inviteKey: Principal): string {
  const prefix = new TextEncoder().encode('seed-invite-id:')
  const input = new Uint8Array(prefix.length + inviteKey.length)
  input.set(prefix)
  input.set(inviteKey, prefix.length)
  return base64.encode(sha256(input).subarray(0, 16))
}

/**
 * Asks the site which space an invite is for. The link keeps working, so call
 * this when the page loads, to show the person what they join, or that the
 * link was used or expired, before `redeemInvite` uses it up.
 */
export async function lookupInvite(
  link: Pick<InviteLink, 'siteUrl' | 'id'>,
  fetchFn: typeof fetch = fetch,
): Promise<InviteInfo> {
  let response: Response
  try {
    response = await fetchFn(`${link.siteUrl}/hm/api/invites/${link.id}`, {cache: 'no-store'})
  } catch (e) {
    throw new InviteError(`Can't reach the site: ${e instanceof Error ? e.message : String(e)}`, 'unavailable')
  }
  if (response.status === 404) throw new InviteError('This invite link was already used, or it expired', 'used')
  if (!response.ok) throw new InviteError(`The site answered ${response.status}`, 'unavailable')

  let body: {space?: unknown; expireTime?: unknown}
  try {
    body = await response.json()
  } catch {
    throw new InviteError('The site returned a bad invite', 'invalid')
  }
  const expireTime = new Date(typeof body?.expireTime === 'string' ? body.expireTime : NaN)
  if (typeof body?.space !== 'string' || !body.space || Number.isNaN(expireTime.getTime())) {
    throw new InviteError('The site returned a bad invite', 'invalid')
  }
  return {space: body.space, expireTime}
}

/**
 * Takes the invite off the site. This uses the link up, for everybody: call it
 * when the person has decided to join, not when the page loads, and keep the
 * result until the grant is published.
 */
export async function redeemInvite(
  link: Pick<InviteLink, 'siteUrl' | 'id'>,
  fetchFn: typeof fetch = fetch,
): Promise<RedeemedInvite> {
  let response: Response
  try {
    response = await fetchFn(`${link.siteUrl}/hm/api/invites/${link.id}/redeem`, {method: 'POST', cache: 'no-store'})
  } catch (e) {
    throw new InviteError(`Can't reach the site: ${e instanceof Error ? e.message : String(e)}`, 'unavailable')
  }
  if (response.status === 404) throw new InviteError('This invite link was already used, or it expired', 'used')
  if (!response.ok) throw new InviteError(`The site answered ${response.status}`, 'unavailable')

  try {
    const body = (await response.json()) as {statement?: unknown; encryptedKey?: unknown}
    if (typeof body.statement !== 'string' || typeof body.encryptedKey !== 'string') throw new Error('missing fields')
    return {
      statement: Uint8Array.fromBase64(body.statement),
      encryptedKey: Uint8Array.fromBase64(body.encryptedKey),
    }
  } catch {
    throw new InviteError('The site returned a bad invite', 'invalid')
  }
}

/**
 * Checks a redeemed invite and decrypts its key: the space signed the
 * statement, the link key opens the secret, and the secret is the invite key
 * the statement names.
 */
export async function openInvite(redeemed: RedeemedInvite, linkKey: Uint8Array): Promise<OpenedInvite> {
  const statement = decodeInviteStatement(redeemed.statement)

  if (redeemed.encryptedKey.length !== SEALED_KEY_SIZE || linkKey.length !== LINK_KEY_SIZE) {
    throw new InviteError("The link's key doesn't open this invite", 'invalid')
  }
  let secret: Uint8Array
  try {
    secret = await decrypt(redeemed.encryptedKey, linkKey)
  } catch {
    throw new InviteError("The link's key doesn't open this invite", 'invalid')
  }

  const inviteKey = new NobleKeyPair(secret)
  if (!principalEqual(inviteKey.principal, statement.inviteKey)) {
    throw new InviteError("The link's key doesn't open this invite", 'invalid')
  }
  return {statement, inviteKey}
}

/** Reads an encoded statement and checks the space's signature on it. */
export function decodeInviteStatement(data: Uint8Array): InviteStatement {
  let decoded: Partial<InviteStatement>
  try {
    decoded = cbor.decode(data)
  } catch {
    throw new InviteError('The invite is not readable', 'invalid')
  }
  const {space, role, inviteKey, spaceSig} = decoded ?? {}
  if (
    !isEd25519Principal(space) ||
    !isEd25519Principal(inviteKey) ||
    role !== 'WRITER' ||
    !(spaceSig instanceof Uint8Array) ||
    spaceSig.length !== ED25519_SIGNATURE_SIZE
  ) {
    throw new InviteError('The invite is not readable', 'invalid')
  }

  const statement: InviteStatement = {space, role, inviteKey, spaceSig}
  const payload = cbor.encode({type: 'InviteGrant', space, role, inviteKey})
  let valid = false
  try {
    valid = ed25519.verify(spaceSig, payload, space.subarray(ED25519_VARINT_PREFIX.length))
  } catch {
    valid = false
  }
  if (!valid) throw new InviteError('The space did not sign this invite', 'invalid')
  return statement
}

/**
 * Signs the grant that makes `delegate` a writer of the invite's space.
 *
 * The signer is the delegate's own key, or a key the delegate made its agent,
 * such as a web session key. Publish the result: it belongs in the default
 * area of the space, which `areaOfBlobs` reads from it.
 */
export async function createInviteGrant(
  anySigner: AnySigner,
  invite: OpenedInvite,
  delegate: Principal,
  ts: Timestamp,
): Promise<Encoded<InviteGrant>> {
  const signer = await toPrincipalSigner(anySigner)
  const {space, role, inviteKey, spaceSig} = invite.statement
  if (!principalEqual(invite.inviteKey.principal, inviteKey)) {
    throw new InviteError("The invite key doesn't match the statement", 'invalid')
  }

  const inviteSig = await invite.inviteKey.sign(
    cbor.encode({type: 'InviteGrant', space, role, inviteKey, spaceSig, delegate}),
  )

  const blob: InviteGrant = {
    type: 'InviteGrant',
    signer: signer.principal,
    sig: new Uint8Array(ED25519_SIGNATURE_SIZE),
    ts,
    space,
    role,
    inviteKey,
    spaceSig,
    delegate,
    inviteSig,
  }

  return encode(await sign(signer, blob))
}

function isEd25519Principal(value: unknown): value is Principal {
  return (
    value instanceof Uint8Array &&
    value.length === ED25519_PRINCIPAL_SIZE &&
    value[0] === ED25519_VARINT_PREFIX[0] &&
    value[1] === ED25519_VARINT_PREFIX[1]
  )
}
