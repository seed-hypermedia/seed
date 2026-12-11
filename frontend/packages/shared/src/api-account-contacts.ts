import {prepareHMContact} from './contact-utils'
import {HMRequestImplementation} from './api-types'
import {GRPCClient} from './grpc-client'
import {HMAccountContactsRequest, HMContactRecord} from '@seed-hypermedia/client/hm-types'

export const AccountContacts: HMRequestImplementation<HMAccountContactsRequest> = {
  async getData(grpcClient: GRPCClient, input: string): Promise<HMContactRecord[]> {
    if (!input) return []
    const response = await grpcClient.documents.listContacts({
      filter: {
        case: 'account',
        value: input,
      },
    })
    return response.contacts.map(prepareHMContact)
  },
}
