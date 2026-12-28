import type {
  DiscoveryState,
  HMDraft,
  HMListedDraft,
  HMPrepareDocumentChangeInput,
  HMRequest,
  HMSigner,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import type {DocumentChange} from './client/.generated/documents/v3alpha/documents_pb'
import type {RecentsResult} from './models/recents'
import type {StateStream} from './utils/stream'
import type {
  ListAccountsRequest,
  ListAccountsResponse,
  ListDocumentAttributeNamesRequest,
  ListDocumentAttributeNamesResponse,
  ListDocumentAttributeValuesRequest,
  ListDocumentAttributeValuesResponse,
  QueryDocumentsRequest,
  QueryDocumentsResponse,
} from './client/grpc-types'

export type PublishDocumentInput = {
  account: string
  signerAccountUid: string
  changes: (HMPrepareDocumentChangeInput['changes'][number] | DocumentChange)[]
  path?: string
  baseVersion?: string
  genesis?: string
  generation?: number | bigint
  capability?: string
  visibility?: number
}

/** Options that control an individual universal client request. */
export type UniversalClientRequestOptions = {
  signal?: AbortSignal
}

export type {RecentsResult}

// Drafts service for querying drafts (desktop only)
export type DraftsService = {
  listAccountDrafts: (accountUid: string | undefined) => Promise<HMListedDraft[]>
  /** One draft in full (its content, metadata and working schemas), or null. */
  getDraft?: (draftId: string) => Promise<HMDraft | null>
}

// Discovery service for tracking entity discovery state
export type DiscoveryService = {
  getDiscoveryStream: (entityId: string) => StateStream<DiscoveryState | null>
}

// Platform-agnostic client interface for universal data operations
export type UniversalClient = {
  /** Writable roots delegated to this identity, including path-scoped grants. */
  listWritableLocations?: (accountUid: string) => Promise<UnpackedHypermediaId[]>
  /** Queries document metadata using the daemon's recursive attribute filter API. */
  queryDocuments?: (
    request: QueryDocumentsRequest,
    options?: UniversalClientRequestOptions,
  ) => Promise<QueryDocumentsResponse>
  /** Lists spaces/accounts available to the current user. */
  listAccounts?: (
    request: ListAccountsRequest,
    options?: UniversalClientRequestOptions,
  ) => Promise<ListAccountsResponse>
  /**
   * Every space the node knows, most recently active first. Offered where the host keeps the
   * `LIST_ACCOUNTS` queries fresh by itself (the desktop), so the caller need not poll; without
   * it, page through `listAccounts`.
   */
  listAccountActivityOrder?: () => Promise<string[]>
  /** Lists document attribute names for autocomplete. */
  listDocumentAttributeNames?: (
    request: ListDocumentAttributeNamesRequest,
    options?: UniversalClientRequestOptions,
  ) => Promise<ListDocumentAttributeNamesResponse>
  /** Lists known values for one document attribute. */
  listDocumentAttributeValues?: (
    request: ListDocumentAttributeValuesRequest,
    options?: UniversalClientRequestOptions,
  ) => Promise<ListDocumentAttributeValuesResponse>
  // Comment editor component (platform-specific)
  CommentEditor?: React.ComponentType<{docId: UnpackedHypermediaId}>

  fetchRecents?: () => Promise<RecentsResult[]>

  deleteRecent?: (id: string) => Promise<void>

  request<K extends HMRequest['key']>(
    key: K,
    input: Extract<HMRequest, {key: K}>['input'],
    options?: UniversalClientRequestOptions,
  ): Promise<Extract<HMRequest, {key: K}>['output']>
  publish: (
    input: Extract<HMRequest, {key: 'PublishBlobs'}>['input'],
  ) => Promise<Extract<HMRequest, {key: 'PublishBlobs'}>['output']>

  // Discovery subscription (desktop only - no-op on web)
  subscribeEntity?: (opts: {
    id: UnpackedHypermediaId
    recursive?: boolean
    /** Discovery scope. `'profile'` only fetches profile blobs (name + icon). */
    scope?: 'all' | 'profile'
  }) => () => void

  /**
   * Keep the queries that show a resource (with `recursive`, its directory) fresh where the app
   * has no feed of its own invalidating them: on the web, over the server's change stream.
   * `onLive` is told when the signal starts and stops covering the resource (it starts out not
   * live), so a caller polls only meanwhile. Returns how to stop. Call it from the browser, for
   * data actually kept on screen: each tab holds one open connection while anything is watched.
   */
  watchChanges?: (opts: {id: UnpackedHypermediaId; recursive?: boolean}, onLive: (live: boolean) => void) => () => void

  /**
   * Fetch a resource from the network now and refresh the queries that show it, for a reader who
   * asked to retry something missing from the local index. Resolves true when the resource was found.
   * Desktop only: on the web the server's index is the source.
   */
  rediscover?: (id: UnpackedHypermediaId) => Promise<boolean>

  // Discovery state tracking (desktop only - undefined on web)
  discovery?: DiscoveryService

  // Drafts service (desktop only - undefined on web)
  drafts?: DraftsService

  // Platform-specific signing
  getSigner?: (accountUid: string) => HMSigner

  // Combined prepare + sign + publish in one call
  publishDocument?: (
    input: PublishDocumentInput,
  ) => Promise<void | import('@seed-hypermedia/client').PublishDocumentResult>
}
