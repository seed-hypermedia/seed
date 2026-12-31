import {HMAction, HMGetRequest} from '@seed-hypermedia/client/hm-types'
import {Account, AccountParams, StrictAccount} from './api-account'
import {AccountContacts} from './api-account-contacts'
import {SubjectContacts} from './api-subject-contacts'
import {ListEvents} from './api-activity'
import {ListCapabilities, ListCapabilitiesParams} from './api-capabilities'
import {ListChanges, ListChangesParams} from './api-changes'
import {ListRefs, ListRefsParams} from './api-refs'
import {ListCitations, ListCitationsParams} from './api-citations'
import {Comment} from './api-comment'
import {
  GetCommentReplyCount,
  ListComments,
  ListCommentsByReference,
  ListCommentVersions,
  ListDiscussions,
} from './api-comments'
import {DiscoveryStatus, DiscoveryStatusParams} from './api-discovery-status'
import {ListDocumentCollaborators, ListDocumentCollaboratorsParams} from './api-document-collaborators'
import {GetDomain, ListDomains} from './api-domains'
import {FetchPublicHTML} from './api-fetch-public-html'
import {GetCID} from './api-get-cid'
import {InteractionSummary} from './api-interaction-summary'
import {ListAccounts} from './api-list-accounts'
import {ListCommentsByAuthor} from './api-list-comments-by-author'
import {PrepareDocumentChange} from './api-prepare-document-change'
import {PublishBlobs} from './api-publish-blobs'
import {ListDocumentAttributeNames, ListDocumentAttributeValues, QueryDocuments} from './api-query-documents'
import {Query} from './api-query'
import {QueryBlock} from './api-query-block'
import {Resource, ResourceParams} from './api-resource'
import {ResourceMetadata, ResourceMetadataParams} from './api-resource-metadata'
import {BatchDocumentInfo, DocumentInfo, DocumentInfoParams} from './api-document-info'
import {Search} from './api-search'
import {MentionCandidates} from './api-mention-candidates'
import {HMRequestImplementation, HMRequestParams} from './api-types'

export const APIQueries = {
  Resource,
  ResourceMetadata,
  DocumentInfo,
  Account,
  StrictAccount,
  Comment,
  AccountContacts,
  SubjectContacts,
  Search,
  MentionCandidates,
  Query,
  QueryBlock,
  ListComments,
  ListDiscussions,
  ListCommentsByReference,
  GetCommentReplyCount,
  ListEvents,
  ListAccounts,
  GetCID,
  GetDomain,
  ListDomains,
  ListCommentsByAuthor,
  ListCommentVersions,
  ListCitations,
  ListChanges,
  ListCapabilities,
  ListRefs,
  ListDocumentCollaborators,
  InteractionSummary,
  DiscoveryStatus,
} as const satisfies {
  [K in HMGetRequest['key']]: HMRequestImplementation<Extract<HMGetRequest, {key: K}>>
}

export const APIActions = {
  BatchDocumentInfo,
  PublishBlobs,
  FetchPublicHTML,
  PrepareDocumentChange,
  QueryDocuments,
  ListDocumentAttributeNames,
  ListDocumentAttributeValues,
} as const satisfies {
  [K in HMAction['key']]: HMRequestImplementation<Extract<HMAction, {key: K}>>
}

// Combined router — kept for backward compatibility (desktop uses this directly)
export const APIRouter = {
  ...APIQueries,
  ...APIActions,
} as const

export const APIParams: {
  [K in HMGetRequest['key']]?: HMRequestParams<Extract<HMGetRequest, {key: K}>>
} = {
  Account: AccountParams,
  StrictAccount: AccountParams,
  Resource: ResourceParams,
  ResourceMetadata: ResourceMetadataParams,
  DocumentInfo: DocumentInfoParams,
  ListCitations: ListCitationsParams,
  ListChanges: ListChangesParams,
  ListCapabilities: ListCapabilitiesParams,
  ListRefs: ListRefsParams,
  ListDocumentCollaborators: ListDocumentCollaboratorsParams,
  DiscoveryStatus: DiscoveryStatusParams,
}
