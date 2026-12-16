import {z} from 'zod'
export const siteMetaSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  icon: z.string().or(z.instanceof(Blob)).nullable(),
  description: z.string().optional(),
})
export type SiteMetaFields = z.infer<typeof siteMetaSchema>
