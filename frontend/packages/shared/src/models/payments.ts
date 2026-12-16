import {HMInvoice} from '@seed-hypermedia/client/hm-types'
import {useQuery} from '@tanstack/react-query'
import {useEffect} from 'react'
import {z} from 'zod'
import {LIGHTNING_API_URL} from '../constants'
import {invalidateQueries} from './query-client'
import {queryKeys} from './query-keys'
const InvoiceStatusSchema = z.array(
  z.object({
    status: z.union([z.literal('open'), z.literal('settled'), z.literal('error')]),
  }),
)

export function useInvoiceStatus(invoice: HMInvoice | null) {
  const status = useQuery({
    queryKey: [queryKeys.INVOICE_STATUS, invoice?.hash],
    refetchInterval: 2000,
    refetchIntervalInBackground: true,
    useErrorBoundary: false,
    queryFn: async () => {
      if (!invoice) return {isSettled: false}
      const url = `${LIGHTNING_API_URL}/v2/invoicemeta/${invoice.hash}`
      const res = await fetch(url, {})
      const serverInvoice = await res.json()
      const invoiceMeta = InvoiceStatusSchema.parse(serverInvoice)
      const isSettled = invoiceMeta.every((meta) => meta.status === 'settled')
      const isError = !!invoiceMeta.find((meta) => meta.status === 'error')
      return {isSettled, isError}
    },
  })
  useEffect(() => {
    invalidateQueries([queryKeys.INVOICES])
    invalidateQueries([queryKeys.WALLETS])
  }, [status.data?.isSettled])
  return status
}
