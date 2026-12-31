/**
 * Auto-link child documents to their parent on first publish.
 *
 * When a document is created at a nested path (e.g. /docs/my-article), the
 * parent document at /docs should contain an embed link pointing to the child.
 * This module provides:
 *
 * - Pure decision logic: should a link be added?
 * - Operation builder: what DocumentOperations to emit
 * - Full I/O convenience: fetch parent, check, build the change, sign, publish
 */

import type {HMDocument, UnpackedHypermediaId} from './hm-types'
import type {AnySigner} from './signer'
import {packHmId, unpackHmId} from './hm-types'
import type {SeedClient} from './client'
import type {DocumentOperation} from './change'
import {resolveDocumentState} from './document-state'
import {documentUpdateBlobs} from './prepare-change'
import type {CollectedBlob} from './file-to-ipfs'
import {parentDocumentId} from './apps'
import {
  DocumentPlacementRefusedError,
  parentPlacementStatus,
  TRIGGER_OUTSIDE_HOST_ERROR,
  type ParentPlacementStatus,
} from './document-placement'
import {HM_TRIGGER_TYPE} from './app-types'
import {embedReferenceUrl} from './embed-reference'
export {
  documentContainsLinkToChild,
  documentHasSelfQuery,
  parentPlacementStatus,
  type ParentPlacementStatus,
} from './document-placement'

// ── Layer 1: Pure decision logic (no I/O) ────────────────────────────────────

/**
 * Determine whether a parent auto-link should be added on first publish.
 * Returns true when the parent document should receive an embed link to the child.
 */
export function shouldAutoLinkParent(
  isPrivate: boolean,
  parentDocument: HMDocument | null,
  editableLocation: UnpackedHypermediaId,
  parentId: UnpackedHypermediaId,
): boolean {
  if (isPrivate) return false
  if (!parentDocument) return true
  return parentPlacementStatus(parentDocument, parentId, editableLocation) === 'place'
}

// ── Layer 2: Operation builder (no I/O) ──────────────────────────────────────

/**
 * Generate the DocumentOperations to append an Embed Card block to a parent document.
 *
 * The returned operations include a ReplaceBlock for the new embed block and a
 * MoveBlocks that lists ALL root-level block IDs (existing + new) to ensure
 * correct ordering. The CBOR MoveBlocks format with no `ref` positions blocks
 * from the start, so we must re-specify the full ordering.
 *
 * Sent through `documentUpdateBlobs`, the daemon stores only the new block and
 * its one placement after the last root block; a Change built from these ops
 * directly stores the whole list.
 */
export function createAutoLinkOps(
  parentDocument: HMDocument,
  childHmUrl: string,
  newBlockId: string,
): DocumentOperation[] {
  const existingRootBlockIds = (parentDocument.content || []).map((node) => node.block.id).filter(Boolean)

  const embedBlock = {
    id: newBlockId,
    type: 'Embed',
    link: childHmUrl,
    attributes: {view: 'Card'},
  }

  return [
    {type: 'ReplaceBlock', block: embedBlock},
    {type: 'MoveBlocks', blocks: [...existingRootBlockIds, newBlockId], parent: ''},
  ]
}

// ── Layer 3: Full I/O convenience functions ──────────────────────────────────

/** What {@link planParentPlacement} found: the parent, and whether it needs a Card of the child. */
export type ParentPlacementPlan =
  | {status: 'none'; parentId: null; parentDocument: null}
  | {status: 'missing'; parentId: UnpackedHypermediaId; parentDocument: null}
  | {status: ParentPlacementStatus; parentId: UnpackedHypermediaId; parentDocument: HMDocument}

/**
 * Reads the document that should show `childId` and decides whether it needs a Card of it.
 *
 * `parentId` is the document chosen to show the child; left out, it is the child's path parent
 * (the document one path segment up, which for a top-level document is
 * the space's home). Explicit selection uses the same policy: a Collection never receives
 * a redundant Card, and an unrelated Collection is refused with a compatible-destination message.
 *
 * `status` is `none` for a home document and `missing` when no document is published at the
 * parent's address. Network errors are thrown, never read as a missing parent.
 *
 * `requirePathParent` is for a document that is being created: its address needs the document one
 * path segment up to be published, wherever its Card goes and even when it gets none. A nested
 * path parent that is not published is then refused in every mode. A top-level document is exempt,
 * so a space can be started before its home document exists.
 */
export async function planParentPlacement(opts: {
  client: Pick<SeedClient, 'request'>
  childId: UnpackedHypermediaId
  parentId?: UnpackedHypermediaId | null
  childType?: unknown
  /** Skip placement, while still enforcing structural requirements such as trigger location. */
  unplaced?: boolean
  /** Refuse a new nested document whose path parent is not published, whatever the placement. */
  requirePathParent?: boolean
}): Promise<ParentPlacementPlan> {
  const none = {status: 'none', parentId: null, parentDocument: null} as const
  const isTrigger = opts.childType === HM_TRIGGER_TYPE
  const read = (id: UnpackedHypermediaId) => opts.client.request('Resource', {...id, version: null, latest: true})
  const pathParentId = parentDocumentId(opts.childId)
  // The address is checked apart from the placement: only a nested path parent, never the home.
  const requiredPathParent = opts.requirePathParent && pathParentId?.path?.length ? pathParentId : null
  const refuseMissingPathParent = () => {
    throw new DocumentPlacementRefusedError(missingPathParentError(requiredPathParent!))
  }
  if (opts.unplaced && !isTrigger) {
    if (requiredPathParent && (await read(requiredPathParent)).type !== 'document') refuseMissingPathParent()
    return none
  }
  const chosen = opts.parentId ?? null
  const parentId = (opts.unplaced ? null : chosen) ?? pathParentId
  if (!parentId) {
    if (isTrigger) throw new DocumentPlacementRefusedError(TRIGGER_OUTSIDE_HOST_ERROR)
    return none
  }
  const placedInPathParent = !!pathParentId && sameDocument(parentId, pathParentId)
  if (requiredPathParent && !placedInPathParent && (await read(requiredPathParent)).type !== 'document') {
    refuseMissingPathParent()
  }
  const resource = await read(parentId)
  if (resource.type !== 'document') {
    if (isTrigger) throw new DocumentPlacementRefusedError(TRIGGER_OUTSIDE_HOST_ERROR)
    if (requiredPathParent && placedInPathParent) refuseMissingPathParent()
    return {status: 'missing', parentId, parentDocument: null}
  }
  const parentDocument = resource.document
  const status = parentPlacementStatus(parentDocument, parentId, opts.childId, opts.childType)
  if (opts.unplaced) return none
  return {status, parentId, parentDocument}
}

/** The refusal for a new document whose path parent is not published. */
export function missingPathParentError(pathParentId: UnpackedHypermediaId): string {
  return (
    `No document is published at ${packHmId(pathParentId)}, the path parent of the new document. ` +
    'Create the parent document first: the address needs it wherever the Card goes, and with no Card too.'
  )
}

function sameDocument(a: UnpackedHypermediaId, b: UnpackedHypermediaId) {
  return a.uid === b.uid && (a.path ?? []).join('/') === (b.path ?? []).join('/')
}

/**
 * Signed blobs that append a Card of `childId` to `parentDocument`, to publish in the same call as
 * the child in the strict submission profile. This is not a guarantee of transaction atomicity.
 * Null when the daemon finds nothing
 * to change. `capability` is the writer capability when the signer writes into another account's
 * space.
 */
export async function parentPlacementBlobs(opts: {
  client: SeedClient
  signer: AnySigner
  parentId: UnpackedHypermediaId
  parentDocument: HMDocument
  childId: UnpackedHypermediaId
  /** The child's prepared or already-published version; it need not be readable yet. */
  childVersion: string
  capability?: string
}): Promise<CollectedBlob[] | null> {
  const {client, signer, parentId, parentDocument, childId, childVersion, capability} = opts
  const parentPath = parentId.path?.length ? `/${parentId.path.join('/')}` : ''
  // The heads to build on. When they are not the version just read, the helper builds the
  // Change itself rather than ask the daemon to place blocks against content that has moved on.
  const state = await resolveDocumentState(client, `hm://${parentId.uid}${parentPath}`)
  const update = await documentUpdateBlobs({
    client,
    signer,
    account: parentId.uid,
    path: parentPath,
    state,
    ops: createAutoLinkOps(
      parentDocument,
      embedReferenceUrl({...childId, version: null, latest: true, blockRef: null, blockRange: null}, childVersion),
      generateBlockId(),
    ),
    content: parentDocument.content ?? [],
    documentVersion: parentDocument.version,
    capability,
    currentGeneration: parentDocument.generationInfo?.generation,
  })
  return update.changed ? update.blobs : null
}

/** Options for the auto-link convenience function. */
export type AutoLinkChildToParentOptions = {
  /** Seed API client. */
  client: SeedClient
  /** Account UID of the document owner. */
  account: string
  /** Full path of the child document (e.g. "/tests/benefits-of-cli"). */
  path: string
  /** hm:// URL of the published child document (without version). */
  childHmUrl: string
  /** Signer for the parent document change. */
  signer: AnySigner
  /** Writer capability CID, when the signer writes into another account's space. */
  capability?: string
}

/**
 * Place an already published child document in its path parent.
 *
 * Fetches the parent document, decides whether a Card is needed
 * ({@link parentPlacementStatus}), and if so publishes an Embed Card block to the parent. A
 * top-level document is not placed in its space's home by this function. New code that creates
 * a document should publish {@link parentPlacementBlobs} together with the child instead, so the
 * placement is prepared before submitting the child.
 *
 * Returns true if a link was added, false otherwise. Throws on network errors.
 */
export async function autoLinkChildToParent(opts: AutoLinkChildToParentOptions): Promise<boolean> {
  const {client, account, path, childHmUrl, signer, capability} = opts

  // Skip a document at root level
  const segments = path.replace(/^\//, '').split('/')
  if (segments.length <= 1) return false

  const childId = unpackHmId(childHmUrl)
  if (!childId || childId.uid !== account) return false

  let plan: ParentPlacementPlan
  try {
    plan = await planParentPlacement({client, childId: {...childId, path: segments}})
  } catch {
    // Parent doesn't exist or network error — nothing to link to
    return false
  }
  if (plan.status !== 'place') return false

  const child = await client.request('Resource', {...childId, version: null, latest: true})
  if (child.type !== 'document') return false

  const blobs = await parentPlacementBlobs({
    client,
    signer,
    parentId: plan.parentId,
    parentDocument: plan.parentDocument,
    childId,
    childVersion: child.document.version,
    capability,
  })
  if (!blobs) return false
  await client.publish({blobs})
  return true
}

/**
 * Generate a random 10-character block ID (alphanumeric).
 * Equivalent to nanoid(10) but without the dependency.
 */
function generateBlockId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let id = ''
  const bytes = new Uint8Array(10)
  crypto.getRandomValues(bytes)
  for (let i = 0; i < 10; i++) {
    id += chars[bytes[i]! % chars.length]
  }
  return id
}
