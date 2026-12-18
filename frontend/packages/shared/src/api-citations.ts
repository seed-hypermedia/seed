import {
  HMListCitationsInputSchema,
  type HMListCitationsRequest,
  listCitationsQueryParams,
  MAX_CITATIONS_PAGE_SIZE,
} from '@seed-hypermedia/client/hm-types'
import {HMRequestImplementation, HMRequestParams} from './api-types'
import {packHmId, unpackHmId} from './utils'

export const ListCitations: HMRequestImplementation<HMListCitationsRequest> = {
  async getData(grpcClient, input) {
    const {targetId, pageSize, pageToken} = HMListCitationsInputSchema.parse(input)
    // Never follow a token here: a hot target must cost at most one daemon read per request.
    const page = await grpcClient.resources.listCitations({
      iri: packHmId({...targetId, version: null, latest: null}),
      pageSize: pageSize ?? MAX_CITATIONS_PAGE_SIZE,
      pageToken: pageToken ?? '',
    })
    return {
      citations: page.citations.map((c) => c.toJson({emitDefaultValues: true, enumAsInteger: false}) as any),
      ...(page.nextPageToken ? {nextPageToken: page.nextPageToken} : {}),
    }
  },
}

export const ListCitationsParams: HMRequestParams<HMListCitationsRequest> = {
  inputToParams: listCitationsQueryParams,
  paramsToInput: (params) => {
    const targetId = unpackHmId(params.targetId)
    if (!targetId?.uid) throw new Error(`Invalid targetId query param: ${params.targetId}`)
    if (params.pageSize !== undefined && !/^\d+$/.test(params.pageSize)) throw new Error('Invalid pageSize query param')
    return HMListCitationsInputSchema.parse({
      targetId,
      ...(params.pageSize !== undefined ? {pageSize: Number(params.pageSize)} : {}),
      ...(params.pageToken !== undefined ? {pageToken: params.pageToken} : {}),
    })
  },
}
