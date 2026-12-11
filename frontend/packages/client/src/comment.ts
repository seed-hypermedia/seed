import {decode as cborDecode, encode as cborEncode} from '@ipld/dag-cbor'
import {CID} from 'multiformats'
import {base58btc} from 'multiformats/bases/base58'
import type {
  HMAnnotation,
  HMBlockNode,
  HMPublishBlobsInput,
  HMPublishableAnnotation,
  HMPublishableBlock,
  UnpackedHypermediaId,
} from './hm-types'
import {hmIdPathToEntityQueryPath, packHmId} from './hm-types'
import type {HMVisibility} from './schema-types.generated'
import {signObject, signerPublicKey, toPublishInput} from './signing'
import type {AnySigner} from './signer'
import {validateExclusiveAnnotations} from './unicode'

// ─── Block trimming ─────────────────────────────────────────────────────────

/**
 * Removes trailing empty blocks from comment content before publishing.
 * The editor always keeps a trailing empty paragraph for UX, but we
 * don't want to publish it.
 */
export function trimTrailingEmptyBlocks(blocks: HMBlockNode[]): HMBlockNode[] {
  let end = blocks.length
  while (end > 0) {
    const node = blocks[end - 1]!
    if (!isEmptyBlockNode(node)) break
    end--
  }
  return blocks.slice(0, end)
}

function isEmptyBlockNode(node: HMBlockNode): boolean {
  const {block, children} = node
  if (children && children.length > 0) return false
  if (block.type !== 'Paragraph' && block.type !== 'Heading') return false
  return !block.text || block.text.trim() === ''
}

export type CommentAttachmentBlob = {
  cid: string
  data: Uint8Array
}

type PrepareAttachments = (binaries: Uint8Array[]) => Promise<{
  blobs: CommentAttachmentBlob[]
  resultCIDs: string[]
}>

/**
 * Target of a quoted block fragment in a comment. The optional `range`
 * holds zero-based Unicode codepoint offsets within the block's text.
 * When `range` is omitted, the comment quotes the whole block.
 */
export type QuotingTarget = {
  blockId: string
  range?: {start: number; end: number}
}

type CreateCommentBaseInput = {
  docId: UnpackedHypermediaId
  docVersion: string
  replyCommentVersion?: string | null
  rootReplyCommentVersion?: string | null
  /** Structured quote target (preferred). */
  quoting?: QuotingTarget
  /** Deprecated: pass `quoting: {blockId}` instead. Still honored for back-compat. */
  quotingBlockId?: string
  visibility?: HMVisibility
  /** Stable account authority represented by a delegated signer. */
  account?: string
}

/**
 * Normalizes legacy `quotingBlockId` and the new `quoting` field into a
 * single QuotingTarget shape (or undefined when no quote target is set).
 */
function resolveQuotingTarget(input: {quoting?: QuotingTarget; quotingBlockId?: string}): QuotingTarget | undefined {
  if (input.quoting) {
    if (input.quoting.range && input.quoting.range.start === input.quoting.range.end) {
      return {blockId: input.quoting.blockId}
    }
    return input.quoting
  }
  if (input.quotingBlockId) return {blockId: input.quotingBlockId}
  return undefined
}

export type CreateCommentInput =
  | (CreateCommentBaseInput & {
      content: HMBlockNode[]
      blobs?: CommentAttachmentBlob[]
    })
  | (CreateCommentBaseInput & {
      getContent: (prepareAttachments: PrepareAttachments) => Promise<{
        blockNodes: HMBlockNode[]
        blobs: CommentAttachmentBlob[]
      }>
      prepareAttachments?: PrepareAttachments
    })

type UnsignedComment = {
  type: 'Comment'
  body: HMPublishableBlock[]
  space: Uint8Array
  path: string
  version: string
  replyParent?: string
  threadRoot?: string
  signer: Uint8Array
  account?: Uint8Array
  ts: bigint
  sig: Uint8Array
  visibility?: string
}

type SignedComment = {
  type: 'Comment'
  body: HMPublishableBlock[]
  space: Uint8Array
  path: string
  version: CID[]
  replyParent?: CID
  threadRoot?: CID
  signer: Uint8Array
  account?: Uint8Array
  ts: bigint
  sig: ArrayBuffer | Uint8Array
  visibility?: string
}

function annotationsToPublishable(annotations: HMAnnotation[]): HMPublishableAnnotation[] {
  validateExclusiveAnnotations(annotations)
  return annotations.map((annotation) => {
    const {type, starts, ends} = annotation
    if (type === 'Bold') return {type: 'Bold', starts, ends}
    if (type === 'Italic') return {type: 'Italic', starts, ends}
    if (type === 'Underline') return {type: 'Underline', starts, ends}
    if (type === 'Strike') return {type: 'Strike', starts, ends}
    if (type === 'Code') return {type: 'Code', starts, ends}
    if (type === 'Link') return {type: 'Link', starts, ends, link: annotation.link || ''}
    if (type === 'Embed') {
      const mentionKind = annotation.attributes?.mentionKind
      return {
        type: 'Embed',
        starts,
        ends,
        link: annotation.link || '',
        ...(mentionKind === 'account' || mentionKind === 'document' ? {attributes: {mentionKind}} : {}),
      }
    }
    if (type === 'TextColor')
      return {type: 'TextColor', starts, ends, attributes: {value: (annotation.attributes?.value as string) || ''}}
    if (type === 'BackgroundColor')
      return {
        type: 'BackgroundColor',
        starts,
        ends,
        attributes: {value: (annotation.attributes?.value as string) || ''},
      }
    if (type === 'TextSize')
      return {type: 'TextSize', starts, ends, attributes: {value: (annotation.attributes?.value as string) || ''}}
    if (type === 'TextFamily')
      return {type: 'TextFamily', starts, ends, attributes: {value: (annotation.attributes?.value as string) || ''}}
    throw new Error(`Unsupported annotation type: ${type}`)
  })
}

function blockToPublishable(blockNode: HMBlockNode): HMPublishableBlock | null {
  const block = blockNode.block
  if (block.type === 'Paragraph') {
    // List containers are stored as an empty-text Paragraph with
    // attributes.childrenType set to 'Unordered'/'Ordered' and the list
    // items as children. Dropping such a container would also drop the
    // entire list, so keep any Paragraph that has children or list
    // childrenType regardless of its own text.
    const hasChildren = (blockNode.children || []).length > 0
    const isListContainer = block.attributes?.childrenType !== undefined
    if ((block.text === '' || block.text === undefined) && !hasChildren && !isListContainer) {
      return null
    }
    return {
      id: block.id,
      type: 'Paragraph',
      text: block.text || '',
      annotations: annotationsToPublishable(block.annotations || []),
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Heading') {
    return {
      id: block.id,
      type: 'Heading',
      text: block.text,
      annotations: annotationsToPublishable(block.annotations || []),
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Math') {
    return {
      id: block.id,
      type: 'Math',
      text: block.text,
      annotations: annotationsToPublishable(block.annotations || []),
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Code') {
    return {
      id: block.id,
      type: 'Code',
      text: block.text,
      annotations: annotationsToPublishable(block.annotations || []),
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Image') {
    return {
      id: block.id,
      type: 'Image',
      text: block.text,
      link: block.link,
      annotations: annotationsToPublishable(block.annotations || []),
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Video') {
    return {
      id: block.id,
      type: 'Video',
      text: '',
      link: block.link,
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'File') {
    return {
      id: block.id,
      type: 'File',
      link: block.link,
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Button') {
    return {
      id: block.id,
      type: 'Button',
      text: block.text,
      link: block.link,
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Embed') {
    return {
      id: block.id,
      type: 'Embed',
      link: block.link,
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'WebEmbed') {
    return {
      id: block.id,
      type: 'WebEmbed',
      link: block.link,
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  if (block.type === 'Slot') {
    return {
      id: block.id,
      type: 'Slot',
      ...block.attributes,
      children: blocksToPublishable(blockNode.children || []),
    }
  }
  throw new Error(`Unsupported block type: ${block.type}`)
}

function blocksToPublishable(blockNodes: HMBlockNode[]): HMPublishableBlock[] {
  return blockNodes
    .map((blockNode) => {
      const block = blockToPublishable(blockNode)
      if (!block) return null
      return block
    })
    .filter((blockNode): blockNode is HMPublishableBlock => blockNode !== null)
}

function cleanContentOfUndefined(content: HMBlockNode[]) {
  content.forEach((blockNode) => {
    const {block, children} = blockNode
    // @ts-expect-error - text exists on paragraph/heading blocks
    if (typeof block.text === 'undefined') block.text = ''
    if (children) cleanContentOfUndefined(children)
  })
}

/**
 * Recursively remove undefined properties from plain objects and arrays.
 * `@ipld/dag-cbor` throws on any undefined it encounters during encoding,
 * so we have to scrub them before signing or storing.
 */
function deepStripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepStripUndefined(item)) as unknown as T
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      result[k] = deepStripUndefined(v)
    }
    return result as T
  }
  return value
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function createUnsignedComment({
  content,
  docId,
  docVersion,
  signerKey,
  account,
  replyCommentVersion,
  rootReplyCommentVersion,
  visibility,
}: {
  content: HMBlockNode[]
  docId: UnpackedHypermediaId
  docVersion: string
  signerKey: Uint8Array
  account?: string
  replyCommentVersion?: string | null
  rootReplyCommentVersion?: string | null
  visibility?: HMVisibility
}): UnsignedComment {
  const unsignedComment: UnsignedComment = {
    type: 'Comment',
    body: blocksToPublishable(content),
    space: new Uint8Array(base58btc.decode(docId.uid)),
    version: docVersion,
    signer: new Uint8Array(signerKey),
    ts: BigInt(Date.now()),
    sig: new Uint8Array(64),
    path: hmIdPathToEntityQueryPath(docId.path),
    replyParent: replyCommentVersion || undefined,
    threadRoot: rootReplyCommentVersion || undefined,
  }
  if (account) {
    const accountKey = new Uint8Array(base58btc.decode(account))
    if (!bytesEqual(accountKey, signerKey)) unsignedComment.account = accountKey
  }
  if (!unsignedComment.replyParent) delete unsignedComment.replyParent
  if (!unsignedComment.threadRoot) delete unsignedComment.threadRoot
  if (visibility) unsignedComment.visibility = visibility
  return unsignedComment
}

async function createSignedComment(comment: UnsignedComment, signer: AnySigner): Promise<SignedComment> {
  const commentForSigning = {
    ...comment,
    version: comment.version.split('.').map((v) => CID.parse(v)),
  } as SignedComment
  if (comment.threadRoot) commentForSigning.threadRoot = CID.parse(comment.threadRoot)
  if (comment.replyParent) commentForSigning.replyParent = CID.parse(comment.replyParent)
  commentForSigning.sig = await signObject(signer, commentForSigning)
  return commentForSigning
}

async function createCommentBlob({
  content,
  docId,
  docVersion,
  signer,
  account,
  replyCommentVersion,
  rootReplyCommentVersion,
  visibility,
}: {
  content: HMBlockNode[]
  docId: UnpackedHypermediaId
  docVersion: string
  signer: AnySigner
  account?: string
  replyCommentVersion?: string | null
  rootReplyCommentVersion?: string | null
  visibility?: HMVisibility
}): Promise<Uint8Array> {
  const signerKey = await signerPublicKey(signer)
  cleanContentOfUndefined(content)
  const unsignedComment = createUnsignedComment({
    content,
    docId,
    docVersion,
    signerKey,
    account,
    replyCommentVersion,
    rootReplyCommentVersion,
    visibility,
  })
  const cleanedUnsignedComment = deepStripUndefined(unsignedComment)
  const signedComment = await createSignedComment(cleanedUnsignedComment, signer)
  return cborEncode(signedComment)
}

function generateBlockId(length: number = 8): string {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let result = ''
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length))
  }
  return result
}

function wrapQuotedContent(content: HMBlockNode[], input: CreateCommentBaseInput): HMBlockNode[] {
  const quoting = resolveQuotingTarget(input)
  if (!quoting) return content
  // Pin to the exact captured version (no `latest` flag) so the embed always
  // renders the document state the user actually selected from — otherwise
  // later edits to the source doc would shift the codepoint range and the
  // highlight would land on different text.
  const link = packHmId({
    ...input.docId,
    blockRef: quoting.blockId,
    blockRange: quoting.range ?? null,
    version: input.docVersion,
    latest: false,
  })
  return [
    {
      block: {
        id: generateBlockId(8),
        type: 'Embed',
        text: '',
        attributes: {
          childrenType: 'Group',
          view: 'Content',
        },
        annotations: [],
        link,
      },
      children: content,
    } as HMBlockNode,
  ]
}

async function resolveCommentContentAndBlobs(input: CreateCommentInput): Promise<{
  content: HMBlockNode[]
  blobs: CommentAttachmentBlob[]
}> {
  const defaultPrepareAttachments = async (_binaries: Uint8Array[]) => ({
    blobs: [] as CommentAttachmentBlob[],
    resultCIDs: [] as string[],
  })

  if ('getContent' in input) {
    const {blockNodes: rawBlockNodes, blobs} = await input.getContent(
      input.prepareAttachments || defaultPrepareAttachments,
    )
    return {
      content: wrapQuotedContent(trimTrailingEmptyBlocks(rawBlockNodes), input),
      blobs,
    }
  }

  return {
    content: wrapQuotedContent(trimTrailingEmptyBlocks(input.content), input),
    blobs: input.blobs || [],
  }
}

export async function createComment(input: CreateCommentInput, signer: AnySigner): Promise<HMPublishBlobsInput> {
  const {content, blobs} = await resolveCommentContentAndBlobs(input)
  const comment = await createCommentBlob({
    content,
    docId: input.docId,
    docVersion: input.docVersion,
    signer,
    account: input.account,
    replyCommentVersion: input.replyCommentVersion,
    rootReplyCommentVersion: input.rootReplyCommentVersion,
    visibility: input.visibility,
  })
  return toPublishInput(comment, blobs)
}

export type DeleteCommentInput = {
  commentId: string // record ID: "authority/tsid"
  targetAccount: string // space uid
  targetPath: string // path (e.g., "/doc1")
  targetVersion: string // version string (e.g., "cid1.cid2")
  visibility?: HMVisibility
}

export async function deleteComment(input: DeleteCommentInput, signer: AnySigner): Promise<HMPublishBlobsInput> {
  // Extract TSID from comment ID (format: "authority/tsid")
  const parts = input.commentId.split('/')
  const authority = parts[0]
  const tsid = parts[1]
  if (!authority || !tsid) {
    throw new Error(`Invalid comment ID format: ${input.commentId}`)
  }

  const signerKey = await signerPublicKey(signer)

  // Create the tombstone comment object for signing
  // Empty body signals deletion, zeroed thread/reply refs, same TSID as original
  const tombstone: Record<string, unknown> = {
    type: 'Comment',
    id: tsid,
    body: [],
    space: new Uint8Array(base58btc.decode(input.targetAccount)),
    path: input.targetPath,
    version: input.targetVersion.split('.').map((v) => CID.parse(v)),
    signer: new Uint8Array(signerKey),
    ts: BigInt(Date.now()),
    sig: new Uint8Array(64),
  }
  const authorityKey = new Uint8Array(base58btc.decode(authority))
  if (!bytesEqual(authorityKey, signerKey)) tombstone.account = authorityKey
  if (input.visibility) tombstone.visibility = input.visibility

  // Sign the tombstone (CBOR-encode with zeroed sig, then sign)
  const cleanedTombstone = deepStripUndefined(tombstone)
  cleanedTombstone.sig = await signObject(signer, cleanedTombstone)

  // Encode to CBOR and return as publish input
  const encoded = cborEncode(cleanedTombstone)
  return toPublishInput(encoded, [])
}

/** Input for updating an existing comment. */
export type UpdateCommentInput = {
  commentId: string // record ID: "authority/tsid"
  targetAccount: string // space uid
  targetPath: string // path (e.g., "/doc1")
  targetVersion: string // version string (e.g., "cid1.cid2")
  content: HMBlockNode[]
  replyParentVersion?: string | null
  rootReplyCommentVersion?: string | null
  visibility?: HMVisibility
}

/** Creates a signed update blob for an existing comment. */
export async function updateComment(input: UpdateCommentInput, signer: AnySigner): Promise<HMPublishBlobsInput> {
  // Extract TSID from comment ID (format: "authority/tsid")
  const parts = input.commentId.split('/')
  const authority = parts[0]
  const tsid = parts[1]
  if (!authority || !tsid) {
    throw new Error(`Invalid comment ID format: ${input.commentId}`)
  }

  const signerKey = await signerPublicKey(signer)
  cleanContentOfUndefined(input.content)
  const trimmedContent = trimTrailingEmptyBlocks(input.content)

  const comment: Record<string, unknown> = {
    type: 'Comment',
    id: tsid,
    body: blocksToPublishable(trimmedContent),
    space: new Uint8Array(base58btc.decode(input.targetAccount)),
    path: input.targetPath,
    version: input.targetVersion.split('.').map((v) => CID.parse(v)),
    signer: new Uint8Array(signerKey),
    ts: BigInt(Date.now()),
    sig: new Uint8Array(64),
  }
  const authorityKey = new Uint8Array(base58btc.decode(authority))
  if (!bytesEqual(authorityKey, signerKey)) comment.account = authorityKey
  if (input.replyParentVersion) comment.replyParent = CID.parse(input.replyParentVersion)
  if (input.rootReplyCommentVersion) comment.threadRoot = CID.parse(input.rootReplyCommentVersion)
  if (input.visibility) comment.visibility = input.visibility

  const cleanedComment = deepStripUndefined(comment)
  cleanedComment.sig = await signObject(signer, cleanedComment)

  const encoded = cborEncode(cleanedComment)
  return toPublishInput(encoded, [])
}

/**
 * Compute the record ID ("authority/tsid") from raw CBOR-encoded comment blob bytes.
 * Edits and tombstones carry the original TSID in `id`. A creation derives its
 * 10-byte base58btc TSID from 6 timestamp bytes and a 4-byte SHA256 prefix.
 */
export async function commentRecordIdFromBlob(blobData: Uint8Array): Promise<string> {
  const decoded = cborDecode(blobData) as Record<string, unknown>
  if (decoded.type !== 'Comment') {
    throw new Error(`Expected Comment blob, got "${decoded.type}"`)
  }
  const signerBytes = decoded.signer as Uint8Array
  const accountBytes = decoded.account as Uint8Array | undefined
  const ts = BigInt(decoded.ts as bigint | number)
  const authority = base58btc.encode(new Uint8Array(accountBytes || signerBytes))

  const existingTSID = decoded.id
  if (typeof existingTSID === 'string' && existingTSID) {
    return `${authority}/${existingTSID}`
  }

  // 6 bytes for timestamp (lower 48 bits of ms, big-endian)
  const buf = new ArrayBuffer(8)
  new DataView(buf).setBigUint64(0, ts, false)
  const tsBytes = new Uint8Array(buf, 2, 6)

  // 4 bytes from SHA-256 of blob data
  const hashBuffer = await crypto.subtle.digest('SHA-256', blobData as BufferSource)
  const hashBytes = new Uint8Array(hashBuffer, 0, 4)

  // Combine: 6 + 4 = 10 bytes, encode as base58btc
  const tsidBytes = new Uint8Array(10)
  tsidBytes.set(tsBytes, 0)
  tsidBytes.set(hashBytes, 6)
  const tsid = base58btc.encode(tsidBytes)

  return `${authority}/${tsid}`
}
