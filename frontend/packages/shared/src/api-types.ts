import type {UniversalClientRequestOptions} from './universal-client'
import {GRPCClient} from './grpc-client'
import {HMMetadataPayload, HMRequest, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'

export type ListAPIResponse = {
  documents: HMMetadataPayload[]
  invalidDocuments: {
    id: UnpackedHypermediaId
    error: any
    metadata: any
  }[]
}

export type HMRequestParams<Request extends HMRequest> = {
  inputToParams: (input: Request['input']) => Record<string, string>
  paramsToInput: (params: Record<string, string>) => Request['input']
}

export type QueryDaemonFn = <T>(pathAndQuery: string) => Promise<T>

export type HMRequestImplementation<Request extends HMRequest> = {
  getData: (
    grpcClient: GRPCClient,
    input: Request['input'],
    queryDaemon: QueryDaemonFn,
    options?: UniversalClientRequestOptions,
  ) => Promise<Request['output']>
}
