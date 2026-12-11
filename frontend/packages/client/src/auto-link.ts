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

import type {HMBlockNode, HMDocument, UnpackedHypermediaId} from './hm-types'
import type {AnySigner} from './signer'
import {entityQueryPathToHmIdPath, packHmId, unpackHmId} from './hm-types'
import type {SeedClient} from './client'
import type {DocumentOperation} from './change'
import {resolveDocumentState} from './document-state'
import {documentUpdateBlobs} from './prepare-change'
import type {CollectedBlob} from './file-to-ipfs'
import {isToolHostType, parentDocumentId} from './apps'

// ── Layer 1: Pure decision logic (no I/O) ────────────────────────────────────

/**
 * Check if a document contains a link/embed to a specific child document.
 * Compares URLs ignoring version and latest flags.
 */
export function documentContainsLinkToChild(document: HMDocument, childId: UnpackedHypermediaId): boolean {
  const childUrlNormalized = packHmId({...childId, version: null, latest: null})

  function searchBlocks(nodes: HMBlockNode[]): boolean {
    for (const node of nodes) {
      if (node.block.type === 'Embed') {
        const linkId = unpackHmId(node.block.link)
        if (linkId) {
          const linkUrl = packHmId({...linkId, version: null, latest: null})
          if (linkUrl === childUrlNormalized) return true
        }
      }
      const annotations = 'annotations' in node.block ? node.block.annotations : undefined
      if (annotations) {
        for (const ann of annotations) {
          if (ann.type === 'Link' || ann.type === 'Embed') {
            const linkId = unpackHmId(ann.link)
            if (linkId) {
              const linkUrl = packHmId({...linkId, version: null, latest: null})
              if (linkUrl === childUrlNormalized) return true
            }
          }
        }
      }
      if (node.children && searchBlocks(node.children)) return true
    }
    return false
  }
  return searchBlocks(document.content || [])
}

/**
 * Check if a document has a self-referential Query block
 * (a query to itself that would automatically include children).
 *
 * A query block is self-referential when its target is implicit/empty or one
 * of its `query.includes` entries targets the document. New Collections use
 * the implicit empty target until it is resolved against their published ID.
 */
export function documentHasSelfQuery(document: HMDocument, documentId: UnpackedHypermediaId): boolean {
  const parentPathStr = (documentId.path || []).join('/')

  function isSelfMatch(include: {space?: string; path?: string} | undefined): boolean {
    if (!include) return false
    if (!include.space && !include.path) return true
    if (include.space !== documentId.uid) return false
    const includePath = entityQueryPathToHmIdPath(include.path)
    return (includePath || []).join('/') === parentPathStr
  }

  function searchBlocks(nodes: HMBlockNode[]): boolean {
    for (const node of nodes) {
      if (node.block.type === 'Query') {
        const includes = node.block.attributes?.query?.includes
        if (!includes || includes.length === 0) return true
        if (includes?.some(isSelfMatch)) return true
      }
      if (node.children && searchBlocks(node.children)) return true
    }
    return false
  }
  return searchBlocks(document.content || [])
}

/**
 * Whether a parent has to receive a Card of a new child, or why it does not:
 *
 * - `place`: the parent does not show the child yet, so a Card is added.
 * - `listed`: the parent already links or embeds the child.
 * - `query`: the parent lists its own children with a Query block.
 * - `collection`: the parent is a typed collection (`childAttributesSchema`), which lists its
 *   records itself; a Card for each record would bury it.
 * - `host`: the parent is an app or an agent. It is shown as tabs, not as a text document, and
 *   lists only its tools, pages, triggers and apps.
 */
export type ParentPlacementStatus = 'place' | 'listed' | 'query' | 'collection' | 'host'

/** Decides whether `parentDocument` needs a Card of `childId` (see {@link ParentPlacementStatus}). */
export function parentPlacementStatus(
  parentDocument: HMDocument,
  parentId: UnpackedHypermediaId,
  childId: UnpackedHypermediaId,
): ParentPlacementStatus {
  if (documentContainsLinkToChild(parentDocument, childId)) return 'listed'
  if (isToolHostType(parentDocument.metadata?.type)) return 'host'
  if (documentHasSelfQuery(parentDocument, parentId)) return 'query'
  if (parentDocument.metadata?.childAttributesSchema) return 'collection'
  return 'place'
}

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
 * the space's home). A parent that was chosen always gets the Card unless it already shows
 * the child: the checks that spare a path parent (its own Query, a typed collection, an app or
 * agent) are about a parent nobody chose.
 *
 * `status` is `none` for a home document and `missing` when no document is published at the
 * parent's address. Network errors are thrown, never read as a missing parent.
 */
export async function planParentPlacement(opts: {
  client: Pick<SeedClient, 'request'>
  childId: UnpackedHypermediaId
  parentId?: UnpackedHypermediaId | null
}): Promise<ParentPlacementPlan> {
  const chosen = opts.parentId ?? null
  const parentId = chosen ?? parentDocumentId(opts.childId)
  if (!parentId) return {status: 'none', parentId: null, parentDocument: null}
  const resource = await opts.client.request('Resource', {...parentId, version: null, latest: true})
  if (resource.type !== 'document') return {status: 'missing', parentId, parentDocument: null}
  const parentDocument = resource.document
  const status = chosen
    ? documentContainsLinkToChild(parentDocument, opts.childId)
      ? 'listed'
      : 'place'
    : parentPlacementStatus(parentDocument, parentId, opts.childId)
  return {status, parentId, parentDocument}
}

/**
 * Signed blobs that append a Card of `childId` to `parentDocument`, to publish in the same call as
 * the child so that the child never exists without its place. Null when the daemon finds nothing
 * to change. `capability` is the writer capability when the signer writes into another account's
 * space.
 */
export async function parentPlacementBlobs(opts: {
  client: SeedClient
  signer: AnySigner
  parentId: UnpackedHypermediaId
  parentDocument: HMDocument
  childId: UnpackedHypermediaId
  capability?: string
}): Promise<CollectedBlob[] | null> {
  const {client, signer, parentId, parentDocument, childId, capability} = opts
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
      packHmId({...childId, version: null, latest: null, blockRef: null, blockRange: null}),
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
 * child cannot exist unplaced.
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

  const blobs = await parentPlacementBlobs({
    client,
    signer,
    parentId: plan.parentId,
    parentDocument: plan.parentDocument,
    childId,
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
