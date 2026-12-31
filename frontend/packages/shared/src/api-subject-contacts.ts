import {prepareHMContact} from './contact-utils'
import {HMRequestImplementation} from './api-types'
import {GRPCClient} from './grpc-client'
import {HMContactRecord, HMSubjectContactsRequest} from '@seed-hypermedia/client/hm-types'

export const SubjectContacts: HMRequestImplementation<HMSubjectContactsRequest> = {
  async getData(grpcClient: GRPCClient, input: string): Promise<HMContactRecord[]> {
    if (!input) return []
    const response = await grpcClient.documents.listContacts({
      filter: {
        case: 'subject',
        value: input,
      },
    })
    return response.contacts.map(prepareHMContact)
  },
}
