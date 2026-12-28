import {unpackHmId} from '@seed-hypermedia/client/hm-types'

/** A successful read could not prove the captured primary action; automatic retries must not authorize it. */
export class DocumentCleanupPrimaryUnconfirmedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DocumentCleanupPrimaryUnconfirmedError'
  }
}

/** Proof captured before a primary operation, used to recover its follow-up without speculative parent writes. */
export type DocumentCleanupPrimaryProof = {
  documentId: string
  expectedVersion?: string
  expectedGenesis?: string
  expectedType: 'document' | 'redirect' | 'tombstone'
  targetDocumentId?: string
}

/** Verifies an interrupted primary operation; incomplete or changed evidence requires manual review. */
export async function verifyDocumentCleanupPrimary(
  client: Pick<import('../universal-client').UniversalClient, 'request'>,
  proof: DocumentCleanupPrimaryProof,
): Promise<void> {
  const id = unpackHmId(proof.documentId)
  if (!id) throw new DocumentCleanupPrimaryUnconfirmedError('Primary operation needs review: invalid document ID')
  const resource = await client.request('Resource', {...id, version: null, latest: true})
  if (resource.type !== proof.expectedType)
    throw new DocumentCleanupPrimaryUnconfirmedError('Primary operation needs review: outcome not confirmed')
  if (resource.type === 'document') {
    if (!proof.expectedVersion && !proof.expectedGenesis)
      throw new DocumentCleanupPrimaryUnconfirmedError(
        'Primary operation needs review: publication identity is unavailable',
      )
    if (proof.expectedVersion && resource.document.version !== proof.expectedVersion)
      throw new DocumentCleanupPrimaryUnconfirmedError('Primary operation needs review: publication version changed')
    if (proof.expectedGenesis && resource.document.genesis !== proof.expectedGenesis)
      throw new DocumentCleanupPrimaryUnconfirmedError('Primary operation needs review: document identity changed')
  }
  if (resource.type === 'redirect') {
    if (!proof.targetDocumentId || resource.redirectTarget.id !== proof.targetDocumentId)
      throw new DocumentCleanupPrimaryUnconfirmedError('Primary operation needs review: redirect destination changed')
    if (!proof.expectedGenesis)
      throw new DocumentCleanupPrimaryUnconfirmedError(
        'Primary operation needs review: original document identity is unavailable',
      )
    const target = unpackHmId(proof.targetDocumentId)!
    const targetResource = await client.request('Resource', {...target, version: null, latest: true})
    if (targetResource.type !== 'document')
      throw new DocumentCleanupPrimaryUnconfirmedError(
        'Primary operation needs review: captured destination moved or is unavailable',
      )
    if (targetResource.document.genesis !== proof.expectedGenesis)
      throw new DocumentCleanupPrimaryUnconfirmedError(
        'Primary operation needs review: moved document identity changed',
      )
  }
}
