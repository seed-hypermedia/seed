export {areaForVisibility, areaOfBlobs, claimArea} from './areas'
export type {HMArea, HMAreaKind} from './areas'
export {createCapability, resolveCapability} from './capability'
export type {CapabilityRole, CreateCapabilityInput} from './capability'
export {
  createChange,
  createChangeOps,
  createDocumentChange,
  createDocumentChangeFromOps,
  createGenesisChange,
  createHomeGenesisChange,
  signDocumentChange,
  signPreparedChange,
} from './change'
export type {
  CreateChangeOpsInput,
  CreateDocumentChangeFromOpsInput,
  CreateDocumentChangeInput,
  DocumentOperation,
  SignDocumentChangeInput,
} from './change'
export {createSeedClient} from './client'
export type {
  PublishDocumentResult,
  PublishDocumentInput,
  SeedClient,
  SeedClientOptions,
  SeedClientRetryOptions,
} from './client'
export {commentRecordIdFromBlob, createComment, deleteComment, updateComment} from './comment'
export type {
  CommentAttachmentBlob,
  CreateCommentInput,
  DeleteCommentInput,
  QuotingTarget,
  UpdateCommentInput,
} from './comment'
export {contactRecordIdFromBlob, createContact, deleteContact, updateContact} from './contact'
export type {CreateContactInput, CreateContactResult, DeleteContactInput, UpdateContactInput} from './contact'
export {
  createInviteGrant,
  decodeInviteStatement,
  INVITE_PATH,
  InviteError,
  inviteId,
  lookupInvite,
  openInvite,
  parseInviteLink,
  redeemInvite,
} from './invite'
export type {InviteGrant, InviteInfo, InviteLink, InviteStatement, OpenedInvite, RedeemedInvite} from './invite'
export {SeedClientError, SeedNetworkError, SeedValidationError} from './errors'
export {createRedirectRef, createTombstoneRef, createVersionRef} from './ref'
export {createDocumentBlobs, type CreateDocumentBlobs, type CreateDocumentBlobsInput} from './create-document'
export type {CreateRedirectRefInput, CreateTombstoneRefInput, CreateVersionRefInput} from './ref'
export {teiToBlocks} from './tei-to-blocks'
export type {TeiToBlocksOptions, TeiToBlocksResult, TeiFigure, FigureCoords} from './tei-to-blocks'
export {pdfToBlocks} from './pdf-to-blocks'
export type {PdfToBlocksOptions, PdfToBlocksResult} from './pdf-to-blocks'
export {isGrobidAvailable, processFulltextDocument, DEFAULT_GROBID_URL} from './grobid'
export type {GrobidOptions} from './grobid'
export {embeddedPdfToBlocks} from './pdf-to-blocks-embedded'
export type {EmbeddedPdfResult} from './pdf-to-blocks-embedded'

export {trimTrailingEmptyBlocks} from './comment'
export {
  codePointLength,
  entityQueryPathToHmIdPath,
  getHMQueryString,
  hmIdPathToEntityQueryPath,
  HYPERMEDIA_SCHEME,
  isSurrogate,
  packBaseId,
  packHmId,
  parseCustomURL,
  parseFragment,
  serializeBlockRange,
  unpackHmId,
} from './hm-types'
export type {HMRequest, HMSigner, UnpackedHypermediaId} from './hm-types'
export {toHMSigner, toPrincipalSigner} from './signer'
export type {AnySigner, PrincipalSigner} from './signer'

export {resolveHypermediaUrl, resolveId, hmDomainUrlToWebUrl, extractCommentIdFromUrl} from './hm-resolver'
export type {DomainResolverFn, DomainIdChangedCallback, ResolveOptions, ResolvedUrl} from './hm-resolver'
export {resolveIdWithClient} from './resource-read'
export type {ResolveIdWithClientOptions, ResolvedIdWithClient} from './resource-read'

export {
  fileToIpfsBlobs,
  filesToIpfsBlobs,
  directoryToIpfsBlobs,
  normalizeDirectoryFilePath,
  resolveFileLinksInBlocks,
  hasFileLinks,
} from './file-to-ipfs'
export type {CollectedBlob, IpfsDirectoryFile} from './file-to-ipfs'

export {
  parseMarkdown,
  flattenToOperations,
  parseInlineFormatting,
  parseFrontmatter,
  markdownBlockNodesToHMBlockNodes,
  hmAccountMentionUid,
  MarkdownFrontmatterError,
  MarkdownResolvedRangeError,
  stripResolvedRanges,
} from './markdown-to-blocks'
export type {BlockNode, SeedBlock, Annotation, ParseMarkdownOptions} from './markdown-to-blocks'
export {
  collectMermaidBlocks,
  validateMermaidBlocks,
  assertValidMermaid,
  InvalidMermaidError,
} from './mermaid-validation'
export type {MermaidParser, MermaidDiagramError, MermaidBlockLike} from './mermaid-validation'
export {
  blocksToMarkdown,
  emitFrontmatter,
  slugify,
  draftFilename,
  parseDraftFilename,
  documentToResolvedMarkdown,
  commentToResolvedMarkdown,
  contentToResolvedMarkdown,
} from './blocks-to-markdown'
export type {ResolvedMarkdownOptions} from './blocks-to-markdown'
export type {BlocksToMarkdownOptions} from './blocks-to-markdown'

export {
  createBlocksMap,
  matchBlockIds,
  computeReplaceOps,
  hmBlockNodeToBlockNode,
  rebindTableIdentities,
  toAPIBlockNode,
  markdownUpdateTree,
  describeContentChange,
} from './block-diff'
export type {APIBlockNode, APIBlock, ContentChange} from './block-diff'
export {applyBlockEdits, BlockEditError} from './block-edits'
export type {BlockEditResult} from './block-edits'

export {
  autoLinkChildToParent,
  createAutoLinkOps,
  documentContainsLinkToChild,
  documentHasSelfQuery,
  parentPlacementBlobs,
  parentPlacementStatus,
  planParentPlacement,
  shouldAutoLinkParent,
} from './auto-link'
export type {AutoLinkChildToParentOptions, ParentPlacementPlan, ParentPlacementStatus} from './auto-link'
export {
  clientBuiltDocumentUpdateBlobs,
  DEFAULT_MAX_PREPARED_CHANGE_BYTES,
  DEFAULT_PREPARE_TIMEOUT_MS,
  documentOperationsToChanges,
  documentUpdateBlobs,
  implausiblePreparedChange,
  isEmptyPreparedChange,
  nativeBlockToProtoBlock,
  preparableDocumentChanges,
  prepareDocumentUpdateBlobs,
  UnpreparableDocumentUpdateError,
} from './prepare-change'
export type {
  ClientBuiltDocumentUpdateInput,
  DocumentContent,
  DocumentChangeInput,
  DocumentChanges,
  DocumentUpdateBlobsInput,
  DocumentUpdateBlobsResult,
  PrepareDocumentUpdateInput,
  PrepareDocumentUpdateResult,
  ProtoAnnotationJson,
  ProtoBlockJson,
} from './prepare-change'
export {
  describeRedirect,
  followRedirects,
  followToDocument,
  editRefGeneration,
  resolveDocumentState,
  resolveEditableDocument,
  sameDocumentVersion,
} from './document-state'
export type {
  DocumentState,
  EditableDocumentBase,
  FollowedDocument,
  FollowedResource,
  RedirectHop,
} from './document-state'

export {editorBlockToHMBlock, editorBlocksToHMBlockNodes} from './editorblock-to-hmblock'
export {hmBlocksToEditorContent, hmBlockToEditorBlock, annotationContains} from './hmblock-to-editorblock'
export {AnnotationSet, addSpanToAnnotation, pushSpanToAnnotation} from './unicode'
export type {MutableAnnotation, SpanAnnotation} from './unicode'

export * as keyfile from './keyfile'
export * as keyEncryption from './encryption'
export type {
  EditorBlock,
  EditorBaseBlock,
  EditorBlockProps,
  EditorBlockType,
  EditorParagraphBlock,
  EditorHeadingBlock,
  EditorCodeBlock,
  EditorImageBlock,
  EditorVideoBlock,
  EditorFileBlock,
  EditorButtonBlock,
  EditorEmbedBlock,
  EditorWebEmbedBlock,
  EditorMathBlock,
  EditorNostrBlock,
  EditorQueryBlock,
  EditorUnknownBlock,
  EditorText,
  EditorLink,
  EditorInlineEmbed,
  EditorInlineStyles,
  EditorAnnotationType,
  HMInlineContent,
  MediaBlockProps,
  DraftMediaRef,
  SearchResult,
} from './editor-types'
