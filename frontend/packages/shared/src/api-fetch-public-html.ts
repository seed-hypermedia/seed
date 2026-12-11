import type {HMFetchPublicHTMLRequest} from '@seed-hypermedia/client/hm-types'
import type {HMRequestImplementation} from './api-types'

export const FetchPublicHTML: HMRequestImplementation<HMFetchPublicHTMLRequest> = {
  async getData(grpcClient, {url}) {
    const result = await grpcClient.daemon.fetchPublicHTML({url})
    return {finalUrl: result.finalUrl, html: result.html}
  },
}
