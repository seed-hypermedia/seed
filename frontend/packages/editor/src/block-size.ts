import {HMBlockDisplaySizeSchema} from '@seed-hypermedia/client/hm-types'

// An unset size looks like M, but must not dirty existing blocks on load.
export const blockSizeProp = {default: '', values: ['', ...HMBlockDisplaySizeSchema.options]} as const
export const blockSizeOptions = HMBlockDisplaySizeSchema.options.map((value) => ({value, label: value}))

export function readBlockSize(value?: string) {
  return value ? HMBlockDisplaySizeSchema.safeParse(value).data : undefined
}
