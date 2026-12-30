import {peerIdFromString} from '@libp2p/peer-id'
import * as blobs from '@seed-hypermedia/client/blobs'
import {AuthenticateRequest} from './client/.generated/daemon/v1alpha/daemon_pb'

/** Both browser sessions and hosted agents authenticate their own key to this daemon only. */
export async function daemonAuthRequest(signer: blobs.Signer, peerId: string) {
  const peer = peerIdFromString(peerId)
  if (peer.type !== 'Ed25519') throw new Error(`daemon peer is not Ed25519: ${peer.type}`)
  const timestamp = Date.now() as blobs.Timestamp
  const assertion = await blobs.sign(signer, {
    type: 'Capability',
    signer: signer.principal,
    sig: new Uint8Array(blobs.ED25519_SIGNATURE_SIZE),
    ts: timestamp,
    delegate: signer.principal,
    audience: blobs.principalFromEd25519(peer.publicKey.raw),
  })
  return new Uint8Array(
    new AuthenticateRequest({
      account: new Uint8Array(signer.principal),
      timestamp: BigInt(timestamp),
      signature: new Uint8Array(assertion.sig),
    }).toBinary(),
  )
}
