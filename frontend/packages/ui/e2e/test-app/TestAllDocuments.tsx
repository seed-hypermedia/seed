import {Struct, Timestamp} from '@bufbuild/protobuf'
import type {HMQuery} from '@seed-hypermedia/client/hm-types'
import {DocumentInfo, ResourceVisibility} from '@shm/shared/client/.generated/documents/v3alpha/documents_pb'
import type {GRPCClient} from '@shm/shared/grpc-client'
import {createQueryResolver} from '@shm/shared/models/directory'
import {UniversalAppProvider} from '@shm/shared/routing'
import type {UniversalClient} from '@shm/shared/universal-client'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import {AllDocumentsPage, type AllDocumentsPageState} from '../../src/all-documents-page'
import '../../../../apps/web/app/tailwind.css'

const siteId = hmId('large-site')
const duplicateGenerations = new URLSearchParams(window.location.search).has('duplicateGenerations')
const documents = Array.from({length: duplicateGenerations ? 2400 : 10000}, (_, index) => {
  const label = String(index).padStart(5, '0')
  const path = index % 100 === 0 ? [label] : [String(index - (index % 100)).padStart(5, '0'), label]
  return new DocumentInfo({
    account: siteId.uid,
    path: `/${path.join('/')}`,
    metadata: Struct.fromJson({name: `Page ${label}`}),
    authors: [`author-${index % 100}`],
    createTime: Timestamp.fromDate(new Date('2024-01-01T00:00:00Z')),
    updateTime: Timestamp.fromDate(new Date('2024-01-01T00:00:00Z')),
    genesis: 'fixture-genesis',
    version: 'fixture-version',
    breadcrumbs: [],
    generationInfo: {genesis: 'fixture-genesis', generation: 1n},
    activitySummary: {
      latestChangeTime: Timestamp.fromDate(new Date('2024-01-01T00:00:00Z')),
      latestCommentId: '',
      commentCount: 0,
      isUnread: false,
    },
    visibility: ResourceVisibility.DEFAULT,
    isCollection: index % 100 === 0,
  })
})
if (duplicateGenerations) {
  const olderGenerations = [20, 1001, 2399].map(
    (index) =>
      new DocumentInfo({
        ...documents[index]!,
        metadata: Struct.fromJson({name: `Outdated Page ${index}`}),
        generationInfo: {genesis: 'fixture-genesis', generation: 0n},
      }),
  )
  documents.splice(500, 0, olderGenerations[1]!)
  documents.push(olderGenerations[0]!, olderGenerations[2]!)
}
const resolveQuery = createQueryResolver({
  documents: {
    async listDirectory({pageToken = '', pageSize = 500}: {pageToken?: string; pageSize?: number}) {
      const start = Number(pageToken)
      const end = start + pageSize
      return {
        documents: documents.slice(start, end),
        nextPageToken: end < documents.length ? String(end) : '',
      }
    },
  },
} as GRPCClient)
const accountRequests: string[] = []
const client = {
  async request(key: string, input: unknown) {
    if (key === 'Query') return resolveQuery(input as HMQuery)
    if (key === 'Account') {
      accountRequests.push(input as string)
      return {id: hmId(input as string), metadata: {name: 'Large site'}}
    }
    throw new Error(`Unexpected request: ${key}`)
  },
} as UniversalClient
const queryClient = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})

/** Large-site fixture exercising real queries and table rendering without a daemon. */
function TestAllDocuments() {
  const [state, setState] = useState<AllDocumentsPageState>({
    view: 'list',
    tab: 'all',
    sort: 'location',
    order: 'asc',
    q: '',
  })
  const [destination, setDestination] = useState('')
  const [requests, setRequests] = useState('')
  return (
    <QueryClientProvider client={queryClient}>
      <UniversalAppProvider universalClient={client} openUrl={() => {}}>
        <main className="bg-background text-foreground flex min-h-dvh flex-col has-[[data-all-documents-page]]:h-dvh sm:h-dvh">
          <div className="flex min-h-0 flex-1 flex-col">
            <AllDocumentsPage
              siteId={siteId}
              state={state}
              onStateChange={setState}
              onNavigateToDocument={(id, opts) => setDestination(`${id.id}${opts?.newWindow ? ' new window' : ''}`)}
            />
          </div>
          <div className="shrink-0">
            <output aria-label="Navigation destination">{destination}</output>
            <button onClick={() => setRequests(JSON.stringify(accountRequests))}>Inspect account requests</button>
            <output aria-label="Account requests">{requests}</output>
          </div>
        </main>
      </UniversalAppProvider>
    </QueryClientProvider>
  )
}
createRoot(document.getElementById('root')!).render(<TestAllDocuments />)
