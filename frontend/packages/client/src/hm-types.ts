import * as z from 'zod'
import {pageParamsFromUrl, pageParamsQuery} from './page-input'
import type {HMVisibility} from './schema-types.generated'

// Signing abstraction: each platform provides its own implementation
export type HMSigner = {
  getPublicKey: () => Promise<Uint8Array>
  sign: (data: Uint8Array) => Promise<Uint8Array>
}

export const BlockRangeSchema = z.object({
  // a block range should either have start+end
  start: z.number().optional(),
  end: z.number().optional(),
  // or have expanded bool
  expanded: z.boolean().optional(),
})
export type BlockRange = z.infer<typeof BlockRangeSchema>

export const unpackedHmIdSchema = z.object({
  id: z.string(),
  uid: z.string(),
  path: z.array(z.string()).nullable(),
  version: z.string().nullable(),
  blockRef: z.string().nullable(),
  blockRange: BlockRangeSchema.nullable(),
  hostname: z.string().nullable(),
  scheme: z.string().nullable(),
  latest: z.boolean().nullable().optional(),
  /** JSON-encoded custom HTML page input, excluded from canonical resource identity. */
  pageParams: z.record(z.string(), z.string()).optional(),
  // deprecated:
  targetDocUid: z.string().nullable().optional(),
  targetDocPath: z.array(z.string()).nullable().optional(),
})

export type UnpackedHypermediaId = z.infer<typeof unpackedHmIdSchema>

export const HMBlockChildrenTypeSchema = z
  .union([z.literal('Group'), z.literal('Ordered'), z.literal('Unordered'), z.literal('Blockquote'), z.literal('Grid')])
  .nullable() // null or missing childrenType means "Group"
export type HMBlockChildrenType = z.infer<typeof HMBlockChildrenTypeSchema>

/** Horizontal alignment of a block's text. A missing key means `left`, the default. */
export const HMBlockTextAlignmentSchema = z.union([
  z.literal('left'),
  z.literal('center'),
  z.literal('right'),
  z.literal('justify'),
])
/** One of the four `textAlignment` attribute values. */
export type HMBlockTextAlignment = z.infer<typeof HMBlockTextAlignmentSchema>

export const HMEmbedViewSchema = z.union([
  z.literal('Content'),
  z.literal('Card'),
  z.literal('Comments'),
  z.literal('Link'),
])
export type HMEmbedView = z.infer<typeof HMEmbedViewSchema>

export const HMQueryStyleSchema = z.union([z.literal('Card'), z.literal('List'), z.literal('Table')])

export type HMQueryStyle = z.infer<typeof HMQueryStyleSchema>

const HMQueryTableColumnSchema = z.object({
  id: z.string(),
  visible: z.boolean(),
  width: z.number().positive().optional(),
})

const HMQueryTableConfigSchema = z.object({
  columns: z.array(HMQueryTableColumnSchema),
  // Legacy `sorting` field from the pre-unification table config. Sort now lives
  // in the query's `sort` field; this is tolerated (and ignored) so old
  // persisted documents still validate without crashing.
  sorting: z.array(z.object({id: z.string(), desc: z.boolean()})).optional(),
})

/** Persisted presentation settings for a Query block's Table view. */
export type HMQueryTableConfig = z.infer<typeof HMQueryTableConfigSchema>

const baseAnnotationProperties = {
  starts: z.array(z.number()),
  ends: z.array(z.number()),
  attributes: z.object({}).optional(),
  link: z.literal('').optional(),
}

export const BoldAnnotationSchema = z
  .object({
    type: z.literal('Bold'),
    ...baseAnnotationProperties,
  })
  .strict()

export const ItalicAnnotationSchema = z
  .object({
    type: z.literal('Italic'),
    ...baseAnnotationProperties,
  })
  .strict()

export const UnderlineAnnotationSchema = z
  .object({
    type: z.literal('Underline'),
    ...baseAnnotationProperties,
  })
  .strict()

export const StrikeAnnotationSchema = z
  .object({
    type: z.literal('Strike'),
    ...baseAnnotationProperties,
  })
  .strict()

export const CodeAnnotationSchema = z
  .object({
    type: z.literal('Code'),
    ...baseAnnotationProperties,
  })
  .strict()

export const LinkAnnotationSchema = z
  .object({
    type: z.literal('Link'),
    ...baseAnnotationProperties,
    link: z.string().optional(), // this should be required but we have seen some data that is missing it
  })
  .strict()

export const InlineEmbedAnnotationSchema = z
  .object({
    type: z.literal('Embed'),
    ...baseAnnotationProperties,
    attributes: z.object({mentionKind: z.enum(['account', 'document']).optional()}).optional(),
    link: z.string(),
  })
  .strict()

export const HighlightAnnotationSchema = z
  .object({
    type: z.literal('Range'),
    ...baseAnnotationProperties,
  })
  .strict()

const exclusiveAnnotationProperties = {
  ...baseAnnotationProperties,
  attributes: z
    .object({
      value: z.string(),
    })
    .optional(),
} as const

export const TextColorAnnotationSchema = z
  .object({
    type: z.literal('TextColor'),
    ...exclusiveAnnotationProperties,
  })
  .strict()

export const BackgroundColorAnnotationSchema = z
  .object({
    type: z.literal('BackgroundColor'),
    ...exclusiveAnnotationProperties,
  })
  .strict()

export const TextSizeAnnotationSchema = z
  .object({
    type: z.literal('TextSize'),
    ...exclusiveAnnotationProperties,
  })
  .strict()

export const TextFamilyAnnotationSchema = z
  .object({
    type: z.literal('TextFamily'),
    ...exclusiveAnnotationProperties,
  })
  .strict()

export const HMAnnotationSchema = z.discriminatedUnion('type', [
  BoldAnnotationSchema,
  ItalicAnnotationSchema,
  UnderlineAnnotationSchema,
  StrikeAnnotationSchema,
  CodeAnnotationSchema,
  LinkAnnotationSchema,
  InlineEmbedAnnotationSchema,
  HighlightAnnotationSchema,
  TextColorAnnotationSchema,
  BackgroundColorAnnotationSchema,
  TextSizeAnnotationSchema,
  TextFamilyAnnotationSchema,
])
export type HMAnnotation = z.infer<typeof HMAnnotationSchema>

export type BoldAnnotation = z.infer<typeof BoldAnnotationSchema>
export type ItalicAnnotation = z.infer<typeof ItalicAnnotationSchema>
export type UnderlineAnnotation = z.infer<typeof UnderlineAnnotationSchema>
export type StrikeAnnotation = z.infer<typeof StrikeAnnotationSchema>
export type CodeAnnotation = z.infer<typeof CodeAnnotationSchema>
export type LinkAnnotation = z.infer<typeof LinkAnnotationSchema>
export type InlineEmbedAnnotation = z.infer<typeof InlineEmbedAnnotationSchema>
export type TextColorAnnotation = z.infer<typeof TextColorAnnotationSchema>
export type BackgroundColorAnnotation = z.infer<typeof BackgroundColorAnnotationSchema>
export type TextSizeAnnotation = z.infer<typeof TextSizeAnnotationSchema>
export type TextFamilyAnnotation = z.infer<typeof TextFamilyAnnotationSchema>

export const HMAnnotationsSchema = z.array(HMAnnotationSchema).optional()
export type HMAnnotations = z.infer<typeof HMAnnotationsSchema>

const blockBaseProperties = {
  id: z.string(),
  revision: z.string().optional(),
  attributes: z.object({}).optional().default({}), // EMPTY ATTRIBUTES, override in specific block schemas
  annotations: z.array(z.never()).optional(), // EMPTY ANNOTATIONS, override in specific block schemas
  text: z.literal('').optional(), // EMPTY TEXT, override in specific block schemas
  link: z.literal('').optional(), // EMPTY LINK, override in specific block schemas
} as const

const textBlockProperties = {
  text: z.string().default(''),
  annotations: HMAnnotationsSchema,
} as const

const parentBlockAttributes = {
  childrenType: HMBlockChildrenTypeSchema.optional(),
  columnCount: z.number().optional(),
  // An unknown value is dropped rather than failing the block, which would turn it into an unknown block.
  textAlignment: HMBlockTextAlignmentSchema.optional().catch(undefined),
}

export const HMBlockParagraphSchema = z
  .object({
    type: z.literal('Paragraph'),
    ...blockBaseProperties,
    ...textBlockProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        // Present if this Paragraph is a cell inside a TableRow. References a TableColumn
        // block by id.
        columnId: z.string().optional(),
      })
      .optional()
      .default({}),
  })
  .strict()

export const HMBlockHeadingSchema = z
  .object({
    type: z.literal('Heading'),
    ...blockBaseProperties,
    ...textBlockProperties,
    attributes: z.object(parentBlockAttributes).optional().default({}),
  })
  .strict()

export const HMBlockCodeSchema = z
  .object({
    type: z.literal('Code'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        language: z.string().optional(),
      })
      .optional()
      .default({}),
    text: z.string().default(''),
  })
  .strict()

export const HMBlockMathSchema = z
  .object({
    type: z.literal('Math'),
    ...blockBaseProperties,
    attributes: z.object(parentBlockAttributes).optional().default({}),
    text: z.string().default(''),
  })
  .strict()

export function toNumber(value: any): number | null {
  // If it's already a number, return it directly
  if (typeof value == 'number' && !isNaN(value)) {
    return value
  }

  // If it's a string, try to convert it
  if (typeof value == 'string') {
    const converted = Number(value)
    if (!isNaN(converted)) {
      return converted
    }
  }
  console.warn('Value must be a number or a string that can be converted to a number', value)
  return null
}

export const HMBlockImageSchema = z
  .object({
    type: z.literal('Image'),
    ...blockBaseProperties,
    ...textBlockProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        width: z.number().optional(),
        name: z.string().optional(),
      })
      .optional()
      .default({}),
    link: z.string(),
  })
  .strict()

export const HMBlockVideoSchema = z
  .object({
    type: z.literal('Video'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        width: z.number().optional(),
        name: z.string().optional(),
        autoplay: z.boolean().optional(),
        loop: z.boolean().optional(),
        muted: z.boolean().optional(),
      })
      .optional()
      .default({}),
    link: z.string(),
  })
  .strict()

export const HMBlockFileSchema = z
  .object({
    type: z.literal('File'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        size: z
          .number()
          .optional()
          .transform((value) => (value == null ? null : toNumber(value))), // number of bytes, as a string
        name: z.string().optional(),
      })
      .prefault({}),
    link: z.string(),
  })
  .strict()

export const HMBlockDisplaySizeSchema = z.enum(['S', 'M', 'L'])
export type HMBlockDisplaySize = z.infer<typeof HMBlockDisplaySizeSchema>
const optionalDisplaySize = HMBlockDisplaySizeSchema.optional().catch(undefined)

export const HMBlockButtonAlignmentSchema = z
  .union([z.literal('flex-start'), z.literal('center'), z.literal('flex-end')])
  .optional()
export type HMBlockButtonAlignment = z.infer<typeof HMBlockButtonAlignmentSchema>

export const HMBlockButtonSchema = z
  .object({
    type: z.literal('Button'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        name: z.string().optional(),
        alignment: HMBlockButtonAlignmentSchema,
        size: optionalDisplaySize,
        color: z
          .string()
          .regex(/^#[0-9a-f]{6}$/i)
          .optional()
          .catch(undefined),
      })
      .optional()
      .default({}),
    text: z.string().optional(),
    link: z.string(),
  })
  .strict()

export const HMBlockEmbedSchema = z
  .object({
    type: z.literal('Embed'),
    ...blockBaseProperties,
    link: z.string(), // should be a hm:// URL
    attributes: z
      .object({
        ...parentBlockAttributes,
        view: HMEmbedViewSchema.optional(),
        size: optionalDisplaySize,
        // References a child draft while it is unpublished; stripped at the publish boundary.
        draftId: z.string().optional(),
      })
      .optional()
      .default({}),
  })
  .strict()

export const HMBlockWebEmbedSchema = z
  .object({
    type: z.literal('WebEmbed'),
    ...blockBaseProperties,
    link: z.string(), // should be a HTTP(S) URL
  })
  .strict()

export const HMBlockNostrSchema = z
  .object({
    type: z.literal('Nostr'),
    ...blockBaseProperties,
    link: z.string(), // should be a nostr:// URL
  })
  .strict()

export type HMPublishableAnnotation =
  | {
      type: 'Bold' | 'Italic' | 'Underline' | 'Strike' | 'Code'
      starts: number[]
      ends: number[]
    }
  | {
      type: 'Link'
      starts: number[]
      ends: number[]
      link: string
    }
  | {
      type: 'Embed'
      starts: number[]
      ends: number[]
      link: string
      attributes?: {mentionKind?: 'account' | 'document'}
    }
  | {
      type: 'TextColor' | 'BackgroundColor' | 'TextSize' | 'TextFamily'
      starts: number[]
      ends: number[]
      attributes: {
        value: string
      }
    }

export type HMPublishableBlockParagraph = {
  id: string
  type: 'Paragraph'
  text: string
  annotations: HMPublishableAnnotation[]
  childrenType?: HMBlockChildrenType
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockHeading = {
  id: string
  type: 'Heading'
  text: string
  annotations: HMPublishableAnnotation[]
  childrenType?: HMBlockChildrenType
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockCode = {
  id: string
  type: 'Code'
  text: string
  annotations: HMPublishableAnnotation[]
  language?: string
  childrenType?: HMBlockChildrenType
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockMath = {
  id: string
  type: 'Math'
  text: string
  annotations: HMPublishableAnnotation[]
  childrenType?: HMBlockChildrenType
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockImage = {
  id: string
  type: 'Image'
  text: string
  link: string
  annotations: HMPublishableAnnotation[]
  childrenType?: HMBlockChildrenType
  width?: number
  name?: string
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockVideo = {
  id: string
  type: 'Video'
  text: ''
  link: string
  name?: string
  width?: number
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockFile = {
  id: string
  type: 'File'
  link: string
  name?: string
  size: number | null
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockButton = {
  id: string
  type: 'Button'
  text?: string | undefined
  link: string
  alignment?: 'center' | 'flex-start' | 'flex-end' | undefined
  size?: HMBlockDisplaySize
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockEmbed = {
  id: string
  type: 'Embed'
  link: string
  view?: HMEmbedView | undefined
  size?: HMBlockDisplaySize
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockWebEmbed = {
  id: string
  type: 'WebEmbed'
  link: string
  children?: HMPublishableBlock[]
}

export type HMPublishableBlockSlot = {
  id: string
  type: 'Slot'
  childrenType?: HMBlockChildrenType
  columnCount?: number
  children?: HMPublishableBlock[]
}

export type HMPublishableBlock =
  | HMPublishableBlockParagraph
  | HMPublishableBlockHeading
  | HMPublishableBlockMath
  | HMPublishableBlockCode
  | HMPublishableBlockImage
  | HMPublishableBlockVideo
  | HMPublishableBlockFile
  | HMPublishableBlockButton
  | HMPublishableBlockEmbed
  | HMPublishableBlockWebEmbed
  | HMPublishableBlockSlot

export type HMBlockNode = {
  children?: HMBlockNode[]
  block: HMBlock
}

export const HMTimestampSchema = z
  .object({
    seconds: z.bigint().or(z.number()),
    nanos: z.number(),
  })
  .strict()
  .or(z.string())

// @ts-expect-error - Complex recursive type incompatibility with Zod inference
export const HMBlockNodeSchema: z.ZodType<HMBlockNode> = z.lazy(() =>
  z.object({
    children: z.array(HMBlockNodeSchema).optional(),
    block: HMBlockSchema,
  }),
)

/** A font family a space theme can choose. */
export const HMThemeFontSchema = z.enum(['sans', 'serif'])
export type HMThemeFont = z.infer<typeof HMThemeFontSchema>

/** The fonts a space theme sets on document content. */
export const HMSpaceThemeFontsSchema = z
  .object({
    /** Font of document titles and headings. */
    heading: HMThemeFontSchema.optional().catch(undefined),
    /** Font of document body text. */
    body: HMThemeFontSchema.optional().catch(undefined),
  })
  .loose()
export type HMSpaceThemeFonts = z.infer<typeof HMSpaceThemeFontsSchema>

/** Width of the document content area. */
export const HMContentWidthSchema = z.union([z.literal('S'), z.literal('M'), z.literal('L')])
export type HMContentWidth = z.infer<typeof HMContentWidthSchema>

/** Visual settings a space sets on its home document. Every key is optional, so an absent key falls back to default. */
export const HMSpaceThemeSchema = z
  .object({
    headerLayout: z.union([z.literal('Center'), z.literal('')]).optional(),
    fonts: HMSpaceThemeFontsSchema.optional().catch(undefined),
    contentWidth: HMContentWidthSchema.optional().catch(undefined),
  })
  .loose()
export type HMSpaceTheme = z.infer<typeof HMSpaceThemeSchema>

export const HMDocumentMetadataSchema = z
  .object({
    name: z.string().optional(),
    summary: z.string().optional(),
    /** Space intro on a home document. */
    intro: z.string().optional(),
    icon: z.string().optional(),
    thumbnail: z.string().optional(), // DEPRECATED
    cover: z.string().optional(),
    siteUrl: z.string().optional(),
    /**
     * The app environment an agent's mount document names (an http(s) origin). A document with
     * `type: hm://hyper.media/agent` and this field is an agent: its versionless hm:// id is the
     * agent's id, and that server must register it under exactly that id. A space's agents are
     * found by querying its documents for this type; nothing else registers an agent with a space.
     */
    appEnvironmentUrl: z.string().optional(),
    agentServerUrl: z.string().optional(),
    /**
     * Resource type: hm://hyper.media/page (custom HTML page), hm://hyper.media/app (an app, whose
     * card embeds list its tools and pages) or hm://hyper.media/tool (an app's tool).
     */
    type: z.string().optional(),
    /** UnixFS folder whose index.html runs as an isolated custom HTML page. */
    html: z.string().optional(),
    /** Published HM struct schema describing a page's URL input or a tool's input. */
    inputSchema: z.string().optional(),
    /** Published HM struct schema describing what a tool returns. */
    outputSchema: z.string().optional(),
    /** UnixFS folder whose index.ts default-exports a tool's async function. */
    code: z.string().optional(),
    /** hm:// URL of the app's own page that its Home tab shows. */
    homePage: z.string().optional(),
    /** Published HM struct schema of an app's public config (readable by anyone who can read the app). */
    publicConfigSchema: z.string().optional(),
    /** Published HM struct schema of an app's private config, which the server running the app keeps. */
    privateConfigSchema: z.string().optional(),
    /** An app's public config values, shaped by its publicConfigSchema. */
    publicConfig: z.record(z.string(), z.unknown()).optional(),
    layout: z.union([z.literal('Seed/Experimental/Newspaper'), z.literal('')]).optional(),
    displayPublishTime: z.string().optional(),
    displayAuthor: z.string().optional(),
    seedExperimentalLogo: z.string().optional(),
    seedExperimentalHomeOrder: z.union([z.literal('UpdatedFirst'), z.literal('CreatedFirst')]).optional(),
    showOutline: z.boolean().optional(),
    showActivity: z.boolean().optional(),
    showConversations: z.boolean().optional(),
    showDocumentBrowser: z.boolean().optional(),
    showCollectionControls: z.boolean().optional(),
    /** Search leaves this document out. Counts for this document only, not for the ones under it. */
    hideFromSearch: z.boolean().optional(),
    /** Older place for the space's width. Read only when the home document's theme.contentWidth is unset. */
    contentWidth: HMContentWidthSchema.optional(),
    childrenType: HMBlockChildrenTypeSchema.optional(),
    theme: HMSpaceThemeSchema.optional(),
    // Import taxonomy fields (comma-separated values from external sources like WordPress)
    importCategories: z.string().optional(),
    importTags: z.string().optional(),
    // `ipfs://<cid>` of the schema blob this document defines; present iff this document is a schema's home page (see hypermedia/schema/typed-documents.md).
    schemaDefinition: z.string().optional(),
  })
  // Metadata is an open/extensible attribute map: the document data model
  // supports arbitrary keys (custom fields, schema-keyed `ipfs://…` fields).
  // Preserve unknown keys instead of stripping them, so custom metadata
  // survives draft save/load and the published-document read-back.
  .passthrough()

export function hmMetadataJsonCorrection(metadata: any): any {
  if (typeof metadata.theme === 'string') {
    return {
      ...metadata,
      theme: {},
    }
  }
  return metadata
}

export type HMMetadata = z.infer<typeof HMDocumentMetadataSchema>

/** Keys declared by HMDocumentMetadataSchema — the built-in document metadata fields. */
export const BUILTIN_METADATA_KEYS: ReadonlySet<string> = new Set(Object.keys(HMDocumentMetadataSchema.shape))

/** Metadata keys that bind a document or its children to an attributes schema: structure, not user attributes. */
export const SCHEMA_BINDING_METADATA_KEYS: ReadonlySet<string> = new Set(['attributesSchema', 'childAttributesSchema'])

/** User-facing explanations for document attributes understood by Seed. */
export const DOCUMENT_ATTRIBUTE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  name: 'Document or space title.',
  summary: 'Short description shown in previews and cards.',
  icon: 'Square document or space image.',
  thumbnail: 'Deprecated image field kept for older documents.',
  cover: 'Wide cover image shown in headers and cards.',
  siteUrl: 'Published website URL for a space.',
  appEnvironmentUrl:
    'App environment a space is bound to, on its home document (read before agentServerUrl), or the one an app document was created for.',
  agentServerUrl: 'App environment that hosts the agent this document mounts.',
  type: 'Resource type, such as a custom HTML page, an app or a tool.',
  html: 'UnixFS folder holding a custom HTML page.',
  inputSchema: 'Schema of the input a page or tool takes.',
  outputSchema: 'Schema of what a tool returns.',
  code: 'UnixFS folder holding a tool’s code, entry point index.ts.',
  homePage: 'The app page its Home tab shows.',
  publicConfigSchema: 'Schema of an app’s public config.',
  privateConfigSchema: 'Schema of an app’s private config, kept by the server running it.',
  publicConfig: 'An app’s public config values.',
  layout: 'Legacy space header layout setting.',
  displayPublishTime: 'Publication date shown to readers.',
  displayAuthor: 'Author byline shown to readers.',
  seedExperimentalLogo: 'Logo shown in the space header.',
  seedExperimentalHomeOrder: 'Legacy ordering preference for a space home page.',
  showOutline: 'Whether to show the document outline.',
  showActivity: 'Whether to show document activity and tools.',
  showConversations: 'Whether readers may start and join conversations on the space’s documents.',
  showDocumentBrowser: 'Whether the sidebar with the space’s document browser starts open when readers arrive.',
  showCollectionControls: 'Whether collections offer readers search, filter, sort and view controls.',
  hideFromSearch: 'Whether search leaves this document out.',
  contentWidth: 'Older place for the width of the document content area; theme.contentWidth replaces it.',
  childrenType: 'Layout of the document’s root-level blocks.',
  theme: 'Visual settings for a space.',
  'theme.headerLayout': 'Alignment of the space header.',
  'theme.fonts': 'Fonts of document content in the space.',
  'theme.fonts.heading': 'Font of document titles and headings in the space: sans or serif.',
  'theme.fonts.body': 'Font of document body text in the space: sans or serif.',
  'theme.contentWidth': 'Width of the content area of the space’s documents: S, M or L.',
  importCategories: 'Categories retained from an imported document.',
  importTags: 'Tags retained from an imported document.',
  title: 'Legacy document title; new documents use name.',
  alias: 'Legacy identity name used by older profiles.',
  description: 'Legacy profile description; documents use summary.',
}

/**
 * Count of custom (user-authored) metadata fields on a document: keys not
 * declared by HMDocumentMetadataSchema. Null/undefined values (e.g. removed
 * fields staged as draft tombstones) are not counted.
 */
export function countCustomMetadataFields(metadata?: HMMetadata | null): number {
  if (!metadata) return 0
  let count = 0
  for (const [key, value] of Object.entries(metadata)) {
    if (BUILTIN_METADATA_KEYS.has(key)) continue
    if (value === undefined || value === null) continue
    count++
  }
  return count
}

/**
 * The area of its space a resource is in. `DEFAULT` is the default area, which everyone reads while the space is
 * public and only its private members and site server read once it's private. `PRIVATE` is the private area. `PUBLIC` is the
 * public area, which everyone reads even in a private space.
 */
export type HMResourceVisibility = 'DEFAULT' | 'PRIVATE' | 'PUBLIC'

const visibilityMap: Record<string | number, HMResourceVisibility> = {
  // Proto enum numbers and names. Number 1 and the UNSPECIFIED names are what older daemons used for the default area.
  0: 'DEFAULT',
  1: 'DEFAULT',
  2: 'PRIVATE',
  3: 'PUBLIC',
  RESOURCE_VISIBILITY_UNSPECIFIED: 'DEFAULT',
  RESOURCE_VISIBILITY_DEFAULT: 'DEFAULT',
  RESOURCE_VISIBILITY_PRIVATE: 'PRIVATE',
  RESOURCE_VISIBILITY_PUBLIC: 'PUBLIC',
  UNSPECIFIED: 'DEFAULT',
  DEFAULT: 'DEFAULT',
  PRIVATE: 'PRIVATE',
  PUBLIC: 'PUBLIC',
  // The CBOR values a Ref or a Comment blob carries.
  '': 'DEFAULT',
  Private: 'PRIVATE',
  Public: 'PUBLIC',
}

/** Parses a visibility from the API, a blob or app state. Anything unknown is the default area. */
export const HMResourceVisibilitySchema = z
  .union([z.string(), z.number()])
  .transform((val): HMResourceVisibility => visibilityMap[val] ?? 'DEFAULT')

/**
 * Parses a stored draft's visibility. Drafts saved before the default area had a name stored it as `PUBLIC`, so
 * drafts read `PUBLIC` as `DEFAULT`. The apps have no way to start a draft in the public area.
 */
export const HMDraftVisibilitySchema = z
  .union([z.string(), z.number()])
  .transform((val): HMResourceVisibility => (val === 'PUBLIC' ? 'DEFAULT' : visibilityMap[val] ?? 'DEFAULT'))

/** The visibility value a Ref or a Comment blob carries for an area: empty for the default area. */
export function blobVisibility(visibility: HMResourceVisibility | null | undefined): HMVisibility {
  if (visibility === 'PRIVATE') return 'Private'
  if (visibility === 'PUBLIC') return 'Public'
  return ''
}

export const HMCommentSchema = z.object({
  id: z.string(),
  version: z.string(),
  author: z.string(),
  targetAccount: z.string(),
  targetPath: z.string().optional(),
  targetVersion: z.string(),
  replyParent: z.string().optional(),
  replyParentVersion: z.string().optional(),
  threadRoot: z.string().optional(),
  threadRootVersion: z.string().optional(),
  capability: z.string().optional(),
  content: z.array(HMBlockNodeSchema),
  createTime: HMTimestampSchema,
  updateTime: HMTimestampSchema,
  visibility: HMResourceVisibilitySchema,
})

export type HMComment = z.infer<typeof HMCommentSchema>

export const HMBreadcrumbSchema = z.object({
  name: z.string(),
  path: z.string(),
  isMissing: z.boolean().optional(),
})
export type HMBreadcrumb = z.infer<typeof HMBreadcrumbSchema>

export const HMCommentGroupSchema = z.object({
  comments: z.array(HMCommentSchema),
  moreCommentsCount: z.number(),
  id: z.string(),
  type: z.literal('commentGroup'),
})
export type HMCommentGroup = z.infer<typeof HMCommentGroupSchema>

export type HMBlockType = HMBlock['type']

export const HMActivitySummarySchema = z.object({
  latestCommentTime: HMTimestampSchema.optional(),
  latestCommentId: z.string(),
  commentCount: z.number(),
  latestChangeTime: HMTimestampSchema,
  isUnread: z.boolean(),
  // Alive direct child documents. Populated in listings so cards show the
  // subdocument count without a per-document interaction-summary request.
  childrenCount: z.number().optional(),
})
export type HMActivitySummary = z.infer<typeof HMActivitySummarySchema>

export const HMGenerationInfoSchema = z.object({
  genesis: z.string(),
  generation: z.union([z.bigint(), z.coerce.bigint()]),
})
export type HMGenerationInfo = z.infer<typeof HMGenerationInfoSchema>

export const HMRedirectInfoSchema = z.object({
  type: z.literal('redirect'),
  target: z.string(),
  republish: z.boolean().optional(),
})
export type HMRedirectInfo = z.infer<typeof HMRedirectInfoSchema>

export const HMDocumentInfoSchema = z.object({
  type: z.literal('document'),
  id: unpackedHmIdSchema,
  path: z.array(z.string()),
  authors: z.array(z.string()),
  createTime: HMTimestampSchema,
  updateTime: HMTimestampSchema,
  sortTime: z.instanceof(Date),
  genesis: z.string(),
  version: z.string(),
  breadcrumbs: z.array(HMBreadcrumbSchema),
  activitySummary: HMActivitySummarySchema,
  generationInfo: HMGenerationInfoSchema,
  redirectInfo: HMRedirectInfoSchema.optional(),
  metadata: HMDocumentMetadataSchema,
  /** Collection status derived by the published-document indexer. */
  isCollection: z.boolean().optional(),
  // Indexer-derived first image block of the document's content (reading
  // order), used as a fallback cover on directory cards without fetching the
  // full document. Undefined = not derived (yet); empty string = derived, the
  // document has no content image (cards skip their fallback fetch).
  firstImageInContent: z.string().optional(),
  /**
   * Indexer-derived hm:// IDs of the documents the published version links as latest-following Card embeds, in
   * reading order. The sidebar is built from them. The indexer derives them for every document.
   */
  navigationCards: z.array(z.string()).optional(),
  visibility: HMResourceVisibilitySchema,
})
export type HMDocumentInfo = z.infer<typeof HMDocumentInfoSchema>

export type HMLibraryDocument = HMDocumentInfo & {
  type: 'document'
  latestComment?: HMComment | null
}

export const HMQueryResultSchema = z.object({
  in: unpackedHmIdSchema,
  results: z.array(HMDocumentInfoSchema),
  mode: z.union([z.literal('Children'), z.literal('AllDescendants')]).optional(),
})
export type HMQueryResult = z.infer<typeof HMQueryResultSchema>

export const HMRoleSchema = z.enum(['writer', 'agent', 'none', 'owner'])
export type HMRole = z.infer<typeof HMRoleSchema>

// Manual Export zone:

export const HMMetadataPayloadSchema = z
  .object({
    id: unpackedHmIdSchema,
    metadata: HMDocumentMetadataSchema.or(z.null()),
    hasSite: z.boolean().optional(),
    /** Whether the account's space is private: only its members read it. */
    isPrivate: z.boolean().optional(),
    /** CID of the account's newest Profile blob signed by its own key, when it has one. */
    profileVersion: z.string().optional(),
  })
  .strict()
export type HMMetadataPayload = z.infer<typeof HMMetadataPayloadSchema>

export const HMAccountPayloadSchema = HMMetadataPayloadSchema.extend({
  type: z.literal('account'),
})
export type HMAccountPayload = z.infer<typeof HMAccountPayloadSchema>

export const HMAccountNotFoundSchema = z.object({
  type: z.literal('account-not-found'),
  uid: z.string(),
})
export type HMAccountNotFound = z.infer<typeof HMAccountNotFoundSchema>

export const HMAccountResultSchema = z.discriminatedUnion('type', [HMAccountPayloadSchema, HMAccountNotFoundSchema])
export type HMAccountResult = z.infer<typeof HMAccountResultSchema>

export const HMSiteMemberSchema = z.object({
  account: unpackedHmIdSchema,
  role: z.enum(['owner', 'writer', 'member']),
})
export type HMSiteMember = z.infer<typeof HMSiteMemberSchema>

export type HMAccount = {
  id: string
  // metadata?: PlainMessage<Struct> | undefined;
  // activitySummary?: PlainMessage<ActivitySummary> | undefined;
  isSubscribed: boolean
  aliasAccount: string
  // profile?: PlainMessage<Profile> | undefined;
  // homeDocumentInfo?: PlainMessage<DocumentInfo> | undefined;
  metadata?: HMMetadata
}

export const HMAccountsMetadataSchema = z.record(
  z.string(), // account uid
  HMMetadataPayloadSchema,
)
export type HMAccountsMetadata = z.infer<typeof HMAccountsMetadataSchema>

export const HMQueryInclusionSchema = z.object({
  space: z.string(),
  path: z.string().optional(),
  mode: z.union([z.literal('Children'), z.literal('AllDescendants')]),
})

// Legacy `querySort` terms from before sort was unified on `{term, reverse}`.
// Maps each legacy term to its canonical (lowercase) term.
const legacySortTermMap: Record<string, string> = {
  Title: 'title',
  Path: 'path',
  CreateTime: 'created',
  UpdateTime: 'updated',
  DisplayTime: 'displayTime',
  ActivityTime: 'activity',
}

// Legacy time-based terms sorted newest-first by default, so their `reverse`
// flag was inverted relative to the unified `reverse` (descending) semantics.
const legacyTimeSortTerms = new Set(['CreateTime', 'UpdateTime', 'DisplayTime', 'ActivityTime'])

/**
 * Normalizes one sort entry to the canonical `{term, reverse}` shape, mapping
 * legacy term values (e.g. "UpdateTime") to their canonical form (e.g.
 * "updated"). Time-based legacy terms sorted newest-first by default, so their
 * `reverse` flag is flipped to match the unified `reverse` (descending)
 * semantics.
 */
export function normalizeQuerySortEntry(entry: {term?: string; reverse?: boolean}): {
  term: string
  reverse: boolean
} {
  const rawTerm = entry.term ?? 'updated'
  let reverse = entry.reverse ?? false
  const mapped = legacySortTermMap[rawTerm]
  if (mapped !== undefined) {
    if (legacyTimeSortTerms.has(rawTerm)) reverse = !reverse
    return {term: mapped, reverse}
  }
  return {term: rawTerm, reverse}
}

/** Normalizes a whole sort array to the canonical `{term, reverse}` shape. */
export function normalizeQuerySort(sort: Array<{term?: string; reverse?: boolean}> | undefined): {
  term: string
  reverse: boolean
}[] {
  if (!Array.isArray(sort)) return []
  return sort.map(normalizeQuerySortEntry)
}

export const HMQuerySortSchema = z
  .object({
    term: z.string().optional(),
    reverse: z.boolean().optional(),
  })
  .transform(normalizeQuerySortEntry)
export type HMQuerySort = z.infer<typeof HMQuerySortSchema>

export const HMQueryFilterSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('Author'),
    uid: z.string(),
  }),
])
export type HMQueryFilter = z.infer<typeof HMQueryFilterSchema>

/** Returns only query filters supported by this client, dropping malformed or future filter types. */
export function getSupportedHMQueryFilters(val: unknown): HMQueryFilter[] {
  if (!Array.isArray(val)) return []
  return val.filter(
    (filter): filter is HMQueryFilter =>
      filter !== null &&
      typeof filter === 'object' &&
      (filter as {type?: unknown}).type === 'Author' &&
      typeof (filter as {uid?: unknown}).uid === 'string',
  )
}

/** Parses stored query filter JSON, returning an empty list for invalid or unsupported payloads. */
export function parseHMQueryFiltersJSON(rawFilters: string | undefined): HMQueryFilter[] {
  if (!rawFilters) return []
  try {
    return getSupportedHMQueryFilters(JSON.parse(rawFilters))
  } catch {
    return []
  }
}

function removeUnsupportedQueryFilters(val: unknown) {
  if (val === undefined) return undefined
  return getSupportedHMQueryFilters(val)
}

export const HMQuerySchema = z.object({
  includes: z.array(HMQueryInclusionSchema),
  sort: z.array(HMQuerySortSchema).optional(),
  limit: z.preprocess(
    (val) => (val === '' || val === null || val === undefined ? undefined : val),
    z.coerce.number().optional(),
  ),
  filters: z.preprocess(removeUnsupportedQueryFilters, z.array(HMQueryFilterSchema).optional()),
})
export type HMQuery = z.infer<typeof HMQuerySchema>

export type HMTimestamp = z.infer<typeof HMTimestampSchema>

export const HMBlockTableSchema = z
  .object({
    type: z.literal('Table'),
    ...blockBaseProperties,
    attributes: z.object(parentBlockAttributes).optional().default({}),
  })
  .strict()

export const HMBlockTableRowSchema = z
  .object({
    type: z.literal('TableRow'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        isHeader: z.boolean().optional(),
      })
      .optional()
      .default({}),
  })
  .strict()

export const HMBlockTableColumnSchema = z
  .object({
    type: z.literal('TableColumn'),
    ...blockBaseProperties,
    attributes: z
      .object({
        ...parentBlockAttributes,
        width: z.number().optional(),
        isHeader: z.boolean().optional(),
      })
      .optional()
      .default({}),
  })
  .strict()

export const HMBlockQuerySchema = z
  .object({
    type: z.literal('Query'),
    ...blockBaseProperties,
    attributes: z.object({
      ...parentBlockAttributes,
      style: HMQueryStyleSchema.optional().default('Card'),
      columnCount: z.number().optional().default(3),
      query: HMQuerySchema,
      banner: z.boolean().optional().default(false),
      table: HMQueryTableConfigSchema.optional(),
    }),
  })
  .strict()

export const HMBlockGroupSchema = z.object({
  type: z.literal('Group'),
  id: z.string(),
})

export const HMBlockSlotSchema = z
  .object({
    type: z.literal('Slot'),
    ...blockBaseProperties,
    attributes: z.object(parentBlockAttributes).optional().default({}),
  })
  .strict()

export const HMBlockLinkSchema = z.object({
  type: z.literal('Link'),
  id: z.string(),
  link: z.string().optional(),
  text: z.string(),
})

export const HMBlockKnownSchema = z.discriminatedUnion('type', [
  HMBlockParagraphSchema,
  HMBlockHeadingSchema,
  HMBlockCodeSchema,
  HMBlockMathSchema,
  HMBlockImageSchema,
  HMBlockVideoSchema,
  HMBlockFileSchema,
  HMBlockButtonSchema,
  HMBlockEmbedSchema,
  HMBlockWebEmbedSchema,
  HMBlockNostrSchema,
  HMBlockTableSchema,
  HMBlockTableRowSchema,
  HMBlockTableColumnSchema,
  HMBlockQuerySchema,
  HMBlockGroupSchema,
  HMBlockSlotSchema,
  HMBlockLinkSchema,
])

export const HMBlockUnknownSchema = z
  .object({
    type: z.string(),
    id: z.string(),
    revision: z.string().optional(),
    attributes: z.record(z.string(), z.any()).optional(),
    annotations: z.array(z.any()).optional(),
    text: z.string().optional(),
    link: z.string().optional(),
  })
  .passthrough()

export const HMBlockSchema = z.union([HMBlockKnownSchema, HMBlockUnknownSchema])

export const knownBlockTypes = new Set<string>(HMBlockKnownSchema.options.map((schema) => schema.shape.type.value))

export function isKnownBlockType(btype: string): boolean {
  return knownBlockTypes.has(btype)
}

export type HMBlockParagraph = z.infer<typeof HMBlockParagraphSchema>
export type HMBlockHeading = z.infer<typeof HMBlockHeadingSchema>
export type HMBlockCode = z.infer<typeof HMBlockCodeSchema>
export type HMBlockMath = z.infer<typeof HMBlockMathSchema>
export type HMBlockImage = z.infer<typeof HMBlockImageSchema>
export type HMBlockVideo = z.infer<typeof HMBlockVideoSchema>
export type HMBlockFile = z.infer<typeof HMBlockFileSchema>
export type HMBlockButton = z.infer<typeof HMBlockButtonSchema>
export type HMBlockEmbed = z.infer<typeof HMBlockEmbedSchema>
export type HMBlockWebEmbed = z.infer<typeof HMBlockWebEmbedSchema>
export type HMBlockQuery = z.infer<typeof HMBlockQuerySchema>
export type HMBlockSlot = z.infer<typeof HMBlockSlotSchema>
export type HMBlock = z.infer<typeof HMBlockKnownSchema>
export type HMBlockNostr = z.infer<typeof HMBlockNostrSchema>
export type HMBlockTable = z.infer<typeof HMBlockTableSchema>
export type HMBlockTableRow = z.infer<typeof HMBlockTableRowSchema>
export type HMBlockTableColumn = z.infer<typeof HMBlockTableColumnSchema>

export const HMDocumentSchema = z.object({
  content: z.array(HMBlockNodeSchema).default([]),
  version: z.string().default(''),
  account: z.string().default(''),
  authors: z.array(z.string()),
  path: z.string().default(''),
  createTime: z.union([HMTimestampSchema, z.string()]).default(''),
  updateTime: z.union([HMTimestampSchema, z.string()]).default(''),
  metadata: HMDocumentMetadataSchema,
  detachedBlocks: z.record(z.string(), HMBlockNodeSchema).optional(),
  genesis: z.string(),
  generationInfo: HMGenerationInfoSchema.optional(),
  visibility: HMResourceVisibilitySchema,
  /**
   * hm:// IDs of the documents this version links as latest-following Card embeds, in reading order. Derived by the
   * backend, the same way as `HMDocumentInfo.navigationCards`.
   */
  navigationCards: z.array(z.string()).optional(),
})
// .strict() // avoid errors when the backend sends extra fields (most recently "header" and "footer")
export type HMDocument = z.infer<typeof HMDocumentSchema>

export const HMResourceDocumentSchema = z.object({
  type: z.literal('document'),
  document: HMDocumentSchema,
  id: unpackedHmIdSchema,
})
export type HMResourceDocument = z.infer<typeof HMResourceDocumentSchema>

export const HMResourceCommentSchema = z.object({
  type: z.literal('comment'),
  comment: HMCommentSchema,
  id: unpackedHmIdSchema,
})
export type HMResourceComment = z.infer<typeof HMResourceCommentSchema>

export const HMResourceRedirectSchema = z.object({
  type: z.literal('redirect'),
  id: unpackedHmIdSchema,
  redirectTarget: unpackedHmIdSchema,
  republish: z.boolean().optional().default(false),
})
export type HMResourceRedirect = z.infer<typeof HMResourceRedirectSchema>

export const HMResourceNotFoundSchema = z.object({
  type: z.literal('not-found'),
  id: unpackedHmIdSchema,
})
export type HMResourceNotFound = z.infer<typeof HMResourceNotFoundSchema>

export const HMResourceTombstoneSchema = z.object({
  type: z.literal('tombstone'),
  id: unpackedHmIdSchema,
})
export type HMResourceTombstone = z.infer<typeof HMResourceTombstoneSchema>

export const HMResourceErrorSchema = z.object({
  type: z.literal('error'),
  id: unpackedHmIdSchema,
  message: z.string(),
})
export type HMResourceError = z.infer<typeof HMResourceErrorSchema>

export const HMResourceSchema = z.discriminatedUnion('type', [
  HMResourceDocumentSchema,
  HMResourceCommentSchema,
  // todo: Contact, Capability
  HMResourceRedirectSchema, // what if there is a profile ALIAS? how is that different from a home doc redirect?
  HMResourceNotFoundSchema,
  HMResourceTombstoneSchema,
  HMResourceErrorSchema,
])
export type HMResource = z.infer<typeof HMResourceSchema>

export const HMResolvedResourceSchema = z.discriminatedUnion('type', [
  HMResourceDocumentSchema,
  HMResourceCommentSchema,
  HMResourceTombstoneSchema,
])
export type HMResolvedResource = z.infer<typeof HMResolvedResourceSchema>

// Subscribe preferences for a contact.
export const HMContactSubscribeSchema = z.object({
  site: z.boolean().optional(),
  profile: z.boolean().optional(),
})
export type HMContactSubscribe = z.infer<typeof HMContactSubscribeSchema>

// Contact record schema (matches gRPC Contact type)
export const HMContactRecordSchema = z.object({
  id: z.string(),
  subject: z.string(),
  name: z.string(),
  account: z.string(),
  signer: z.string(),
  createTime: HMTimestampSchema.optional(),
  updateTime: HMTimestampSchema.optional(),
  subscribe: HMContactSubscribeSchema.optional(),
})
export type HMContactRecord = z.infer<typeof HMContactRecordSchema>

// AccountContacts request: get contacts for a specific account
export const HMAccountContactsRequestSchema = z.object({
  key: z.literal('AccountContacts'),
  input: z.string(), // account UID
  output: z.array(HMContactRecordSchema),
})
export type HMAccountContactsRequest = z.infer<typeof HMAccountContactsRequestSchema>

export type HMExistingDraft = {
  id: string
  metadata?: HMMetadata
}

/** Codepoint offsets within a quoted block. */
export const QuotingRangeSchema = z.object({
  start: z.number(),
  end: z.number(),
})

// Comment draft schemas
export const HMCommentDraftSchema = z.object({
  blocks: z.array(HMBlockNodeSchema),
  targetDocId: z.string().optional(),
  replyCommentId: z.string().optional(),
  quotingBlockId: z.string().optional(),
  quotingRange: QuotingRangeSchema.optional(),
  context: z.enum(['accessory', 'feed', 'document-content']).optional(),
  lastUpdateTime: z.number().optional(),
})

export type HMCommentDraft = z.infer<typeof HMCommentDraftSchema>

export const HMListedCommentDraftSchema = z.object({
  id: z.string(),
  targetDocId: z.string(),
  replyCommentId: z.string().optional(),
  quotingBlockId: z.string().optional(),
  quotingRange: QuotingRangeSchema.optional(),
  context: z.enum(['accessory', 'feed', 'document-content']).optional(),
  lastUpdateTime: z.number(),
})

export type HMListedCommentDraft = z.infer<typeof HMListedCommentDraftSchema>

// Wallet type
export type HMWallet = {
  balance: number
  id: string
  address: string
  name: string
  type: string
}

// Document change info type
export type HMDocumentChangeInfo = {
  author: HMMetadataPayload
  createTime: string
  deps: Array<string>
  id: string
}

// Host config schema
export const HMHostConfigSchema = z.object({
  peerId: z.string(),
  registeredAccountUid: z.string(),
  protocolId: z.string(),
  addrs: z.array(z.string()),
  hostname: z.string(),
  isGateway: z.boolean(),
})
export type HMHostConfig = z.infer<typeof HMHostConfigSchema>

export type EditorTextStyles = {
  bold?: true
  italic?: true
  underline?: true
  strike?: true
  code?: true
}

export type EditorToggledStyle = {
  [K in keyof EditorTextStyles]-?: Required<EditorTextStyles>[K] extends true ? K : never
}[keyof EditorTextStyles]

export const HMContactSchema = z.object({
  metadata: HMDocumentMetadataSchema,
  contacts: z.array(HMContactRecordSchema).optional(),
  subjectContacts: z.array(HMContactRecordSchema).optional(),
})
export type HMContact = z.infer<typeof HMContactSchema>

export const HMContactItemSchema = z.object({
  id: unpackedHmIdSchema,
  metadata: HMDocumentMetadataSchema.optional(),
})
export type HMContactItem = z.infer<typeof HMContactItemSchema>

export const HMCapabilitySchema = z.object({
  id: z.string(),
  accountUid: z.string(),
  role: HMRoleSchema,
  capabilityId: z.string().optional(),
  grantId: unpackedHmIdSchema,
  label: z.string().optional(),
  createTime: HMTimestampSchema,
})
export type HMCapability = z.infer<typeof HMCapabilitySchema>

export const siteDiscoverRequestSchema = z.object({
  uid: z.string(),
  path: z.array(z.string()),
  version: z.string().optional(),
  media: z.boolean().optional(),
})

export type SiteDiscoverRequest = z.infer<typeof siteDiscoverRequestSchema>

export const HMPeerConnectionRequestSchema = z.object({
  a: z.array(z.string()), // addrs
  d: z.string(), // peer/device ID
})

export type HMPeerConnectionRequest = z.infer<typeof HMPeerConnectionRequestSchema>

export const ParsedFragmentSchema = BlockRangeSchema.extend({
  blockId: z.string(),
})
export type ParsedFragment = z.infer<typeof ParsedFragmentSchema>

// blockId is the block that carries the link (the citation's sourceContext): a block of
// the citing document, or a block of the citing comment.
const HMCitationCommentSourceSchema = z.object({
  type: z.literal('c'),
  id: unpackedHmIdSchema,
  author: z.string().optional(),
  time: HMTimestampSchema.optional(),
  blockId: z.string().optional(),
})
const HMCitationDocumentSourceSchema = z.object({
  type: z.literal('d'),
  id: unpackedHmIdSchema,
  author: z.string().optional(),
  time: HMTimestampSchema.optional(),
  blockId: z.string().optional(),
})

export const HMCitationSchema = z.object({
  source: z.discriminatedUnion('type', [HMCitationCommentSourceSchema, HMCitationDocumentSourceSchema]),
  isExactVersion: z.boolean(),
  targetFragment: ParsedFragmentSchema.nullable(),
  targetId: unpackedHmIdSchema,
})
export type HMCitation = z.infer<typeof HMCitationSchema>

export type HMDocumentCitation = HMCitation & {
  document: HMDocument | null
  author: HMMetadataPayload | null
}

export type HMCommentCitation = HMCitation & {
  comment: HMComment | null
  author: HMMetadataPayload | null
}

export type HMCitationsPayload = Array<HMDocumentCitation>

export type DiscoveryProgress = {
  blobsDiscovered: number
  blobsDownloaded: number
  blobsFailed: number
}

export type DiscoveryState = {
  isDiscovering: boolean
  startedAt: number
  entityId: string
  recursive?: boolean
  progress?: DiscoveryProgress
  isTombstone?: boolean
  isNotFound?: boolean
}

export type AggregatedDiscoveryState = {
  activeCount: number
  tombstoneCount: number
  notFoundCount: number
  blobsDiscovered: number
  blobsDownloaded: number
  blobsFailed: number
}

export const HMNavigationItemSchema = z.object({
  type: z.literal('Link'),
  id: z.string(),
  text: z.string(),
  link: z.string(),
})
export type HMNavigationItem = z.infer<typeof HMNavigationItemSchema>

export const HMDraftContentSchema = z.object({
  /** Baselines superseded by reference maintenance; stale autosaves must not restore them. */
  maintenancePreviousDeps: z.array(z.array(z.string())).optional(),
  /** Monotonic local maintenance epoch; prevents stale same-version autosaves. */
  maintenanceRevision: z.number().int().nonnegative().default(0),
  content: z.array(z.any()), // EditorBlock validation is handled elsewhere
  deps: z.array(z.string().min(1)).default([]),
  navigation: z.array(HMNavigationItemSchema).optional(),
  cursorPosition: z.number().optional(),
  /**
   * Block IDs the local user touched since starting this draft. Used by the
   * auto-rebase classifier to distinguish locally-edited blocks from incoming
   * remote edits. Persisted so reload-after-rebase keeps the touch history.
   */
  removedChildDocumentIds: z.array(z.string()).optional(),
  /** Child draft ids whose cards were removed; deleted on publish/discard unless re-referenced. */
  removedChildDraftIds: z.array(z.string()).optional(),
  mineTouchedIds: z.array(z.string()).optional(),
  /**
   * Snapshot of the published HMBlockNode[] tree at the time the draft was
   * started (or last rebased). Acts as the merge base for three-way diff.
   */
  baseBlocks: z.array(z.any()).optional(),
  /**
   * Optional path the user picked for this not-yet-published draft via the
   * rename affordance in the publish popover. Persisted so it survives reloads
   * and is honored at publish time instead of the title-derived slug.
   */
  publishPath: z.array(z.string()).optional(),
  /**
   * The working schema object of a draft whose document defines a type, while it is being
   * authored. Not metadata: publish freezes it into a DAG-CBOR blob and writes the document's
   * `schemaDefinition: ipfs://<cid>` attribute.
   */
  schemaDraft: z.record(z.string(), z.any()).optional(),
  /** The working attributes schemas behind `attributesSchema` / `childAttributesSchema`, by key; frozen into IPFS objects at publish. */
  bindingSchemaDrafts: z.record(z.string(), z.record(z.string(), z.any())).optional(),
})

export type HMDraftContent = z.infer<typeof HMDraftContentSchema>

const HMDraftMetaBaseSchema = z.object({
  id: z.string(),
  locationUid: z.string().optional(),
  locationPath: z.array(z.string()).optional(),
  editUid: z.string().optional(),
  editPath: z.array(z.string()).optional(),
  metadata: HMDocumentMetadataSchema,
  visibility: HMDraftVisibilitySchema.optional().default('DEFAULT'),
  // deps and navigation live in the index entry for .md drafts
  // (for .json drafts they come from the content file for backwards compat)
  deps: z.array(z.string().min(1)).default([]),
  navigation: z.array(HMNavigationItemSchema).optional(),
  /** Collection status derived from the locally persisted draft content. */
  isCollection: z.boolean().optional(),
})

const draftLocationRefinement = (data: {editUid?: string; locationUid?: string}) => data.editUid || data.locationUid

export const HMDraftMetaSchema = HMDraftMetaBaseSchema.refine(draftLocationRefinement, {
  message: 'Either editUid or locationUid must be provided',
})

// Drafts may have editUid (editing existing doc), locationUid (creating child),
// both, or neither (location chosen at publish time).
type HMDraftMetaBase = {
  id: string
  locationPath?: string[]
  editPath?: string[]
  metadata: HMMetadata
  visibility: HMResourceVisibility
  deps: string[]
  navigation?: HMNavigationItem[]
  isCollection?: boolean
}

export type HMDraftMeta = HMDraftMetaBase & {
  editUid?: string
  locationUid?: string
}

// Schema with refinement for writing new drafts
export const HMListedDraftSchema = HMDraftMetaBaseSchema.extend({
  lastUpdateTime: z.number(),
}).refine(draftLocationRefinement, {
  message: 'Either editUid or locationUid must be provided',
})

// Looser schema for reading legacy drafts (no refinement)
export const HMListedDraftReadSchema = HMDraftMetaBaseSchema.extend({
  lastUpdateTime: z.number(),
  isFolder: z.boolean().optional(),
}).transform(({isFolder, ...draft}) => ({
  ...draft,
  isCollection: draft.isCollection ?? isFolder ?? false,
}))

export type HMListedDraft = HMDraftMeta & {
  lastUpdateTime: number
}

export type HMInvoice = {
  payload: string
  hash: string
  amount: number
  share: Record<string, number>
  description?: string
}

export type HMDraft = HMDraftContent & HMListedDraft

export type HMDeletedEntity = {
  id: string
  deleteTime?: HMTimestamp | undefined
  deletedReason: string
  metadata: string
}

export type HMResourceFetchResult = {
  id: UnpackedHypermediaId
  document?: HMDocument | null
  redirectTarget?: UnpackedHypermediaId | null
  isTombstone?: boolean
}

export type HMChangeSummary = {
  type: 'change'
  id: string
  author: string
  deps: string[]
  createTime?: HMTimestamp | undefined
}

export type HMChangeGroup = {
  id: string
  type: 'changeGroup'
  changes: HMChangeSummary[]
}

// SubjectContacts request: get contacts where this account is the subject
export const HMSubjectContactsRequestSchema = z.object({
  key: z.literal('SubjectContacts'),
  input: z.string(), // subject UID
  output: z.array(HMContactRecordSchema),
})
export type HMSubjectContactsRequest = z.infer<typeof HMSubjectContactsRequestSchema>

export const HMResourceRequestSchema = z.object({
  key: z.literal('Resource'),
  input: unpackedHmIdSchema,
  output: HMResourceSchema,
})
export type HMResourceRequest = z.infer<typeof HMResourceRequestSchema>

export const HMResourceMetadataRequestSchema = z.object({
  key: z.literal('ResourceMetadata'),
  input: unpackedHmIdSchema,
  output: HMMetadataPayloadSchema,
})
export type HMResourceMetadataRequest = z.infer<typeof HMResourceMetadataRequestSchema>

/**
 * Indexed information about a published document, without its content; or a tombstone for a confirmed deletion. Null when it cannot be read.
 */
export const HMDocumentInfoRequestSchema = z.object({
  key: z.literal('DocumentInfo'),
  input: unpackedHmIdSchema,
  output: z.union([HMDocumentInfoSchema, HMResourceTombstoneSchema]).nullable(),
})
export type HMDocumentInfoRequest = z.infer<typeof HMDocumentInfoRequestSchema>

/** A document's indexed info, or a tombstone for a confirmed deletion; null when it cannot be read. */
export type HMDocumentInfoResult = HMDocumentInfoRequest['output']

/** Latest indexed information in input order. Missing and unreadable documents yield null. */
export const HMBatchDocumentInfoRequestSchema = z.object({
  key: z.literal('BatchDocumentInfo'),
  input: z.object({ids: z.array(unpackedHmIdSchema)}),
  output: z.array(z.union([HMDocumentInfoSchema, HMResourceTombstoneSchema]).nullable()),
})
export type HMBatchDocumentInfoRequest = z.infer<typeof HMBatchDocumentInfoRequestSchema>

export const HMAccountRequestSchema = z.object({
  key: z.literal('Account'),
  input: z.string(),
  output: HMAccountResultSchema,
})
export type HMAccountRequest = z.infer<typeof HMAccountRequestSchema>

// A distinct request prevents older servers from silently treating a failed read as a missing Profile.
export const HMStrictAccountRequestSchema = HMAccountRequestSchema.extend({key: z.literal('StrictAccount')})
export type HMStrictAccountRequest = z.infer<typeof HMStrictAccountRequestSchema>

export const HMCommentRequestSchema = z.object({
  key: z.literal('Comment'),
  input: z.string(),
  output: HMCommentSchema,
})
export type HMCommentRequest = z.infer<typeof HMCommentRequestSchema>

export const HMSearchInputSchema = z.object({
  query: z.coerce.string(),
  accountUid: z.string().optional(),
  includeBody: z.boolean().optional(),
  contextSize: z.number().optional(),
  perspectiveAccountUid: z.string().optional(),
  searchType: z.number().optional(),
  pageSize: z.number().optional(),
  pageToken: z.string().optional(),
  iriFilter: z.string().optional(),
  contentTypeFilter: z.array(z.number()).optional(),
  entityKindFilter: z.array(z.number()).optional(),
})
export type HMSearchInput = z.infer<typeof HMSearchInputSchema>

export const HMSearchResultItemSchema = z.object({
  id: unpackedHmIdSchema,
  commentId: z.string().optional(),
  metadata: HMDocumentMetadataSchema.optional(),
  title: z.string(),
  icon: z.string(),
  parentNames: z.array(z.string()),
  versionTime: z.string().optional(),
  searchQuery: z.string(),
  type: z.enum(['document', 'profile', 'contact', 'comment']),
})

export const HMSearchPayloadSchema = z.object({
  entities: z.array(HMSearchResultItemSchema),
  searchQuery: z.string(),
  nextPageToken: z.string(),
})
export type HMSearchPayload = z.infer<typeof HMSearchPayloadSchema>

export const HMSearchRequestSchema = z.object({
  key: z.literal('Search'),
  input: HMSearchInputSchema,
  output: HMSearchPayloadSchema,
})
export type HMSearchRequest = z.infer<typeof HMSearchRequestSchema>

// ── Attribute queries: QueryDocuments, ListDocumentAttributeNames, ListDocumentAttributeValues ──
// These three POST the protobuf JSON form of the daemon's documents.v3alpha requests (the web API
// decodes the CBOR body with `Request.fromJson`), so field names are the proto's lowerCamelCase and
// enums are their proto names. Shared by the CLI's `query --where` / `attributes`, the agent's
// `query` / `attributes` tools, and the app's Explore surface (which builds the same messages).

/** A typed scalar attribute value in protobuf JSON form: exactly one of the four. */
export const HMAttributeValueSchema = z
  .object({
    stringValue: z.string().optional(),
    intValue: z.union([z.number(), z.string()]).optional(),
    boolValue: z.boolean().optional(),
    nullValue: z.union([z.object({}), z.null()]).optional(),
  })
  .strict()
export type HMAttributeValue = z.infer<typeof HMAttributeValueSchema>

export const HMDocumentFilterComparisonOperatorSchema = z.enum([
  'EQUAL',
  'NOT_EQUAL',
  'LESS_THAN',
  'LESS_THAN_OR_EQUAL',
  'GREATER_THAN',
  'GREATER_THAN_OR_EQUAL',
])
export type HMDocumentFilterComparisonOperator = z.infer<typeof HMDocumentFilterComparisonOperatorSchema>

/** A built-in document timestamp a timeRange filter can test. */
export const HMDocumentTimeFieldSchema = z.enum(['CREATE_TIME', 'UPDATE_TIME'])
export type HMDocumentTimeField = z.infer<typeof HMDocumentTimeFieldSchema>

/**
 * A recursive predicate over document attributes and built-in fields (proto `DocumentFilter`):
 * exactly one of `and`, `or`, `not`, `comparison`, `exists`, `missing`, `stringMatch`, `urlMatch`,
 * `spaceMatch`, `pathMatch`, `authorMatch`, `timeRange`. Attribute keys are dotted paths into the
 * document's metadata (`status`, `address.city`, `attributesSchema`). `timeRange` bounds are
 * RFC 3339 instants: `start` inclusive, `end` exclusive, either may be omitted.
 */
export type HMDocumentFilter = {
  and?: {filters: HMDocumentFilter[]}
  or?: {filters: HMDocumentFilter[]}
  not?: {filter: HMDocumentFilter}
  comparison?: {key: string; operator: HMDocumentFilterComparisonOperator; value: HMAttributeValue}
  exists?: {key: string}
  missing?: {key: string}
  stringMatch?: {key: string; value: string; caseSensitive?: boolean; prefix?: boolean}
  urlMatch?: {url: string; prefix?: boolean}
  spaceMatch?: {space: string}
  pathMatch?: {path: string; prefix?: boolean}
  authorMatch?: {author: string}
  timeRange?: {field: HMDocumentTimeField; start?: string; end?: string}
}
export const HMDocumentFilterSchema: z.ZodType<HMDocumentFilter> = z.lazy(() =>
  z
    .object({
      and: z.object({filters: z.array(HMDocumentFilterSchema)}).optional(),
      or: z.object({filters: z.array(HMDocumentFilterSchema)}).optional(),
      not: z.object({filter: HMDocumentFilterSchema}).optional(),
      comparison: z
        .object({key: z.string(), operator: HMDocumentFilterComparisonOperatorSchema, value: HMAttributeValueSchema})
        .optional(),
      exists: z.object({key: z.string()}).optional(),
      missing: z.object({key: z.string()}).optional(),
      stringMatch: z
        .object({
          key: z.string(),
          value: z.string(),
          caseSensitive: z.boolean().optional(),
          prefix: z.boolean().optional(),
        })
        .optional(),
      urlMatch: z.object({url: z.string(), prefix: z.boolean().optional()}).optional(),
      spaceMatch: z.object({space: z.string()}).optional(),
      pathMatch: z.object({path: z.string(), prefix: z.boolean().optional()}).optional(),
      authorMatch: z.object({author: z.string()}).optional(),
      timeRange: z
        .object({field: HMDocumentTimeFieldSchema, start: z.string().optional(), end: z.string().optional()})
        .optional(),
    })
    .strict(),
)

export const HMBuiltinSortAttributeSchema = z.enum([
  'BUILTIN_SORT_ATTRIBUTE_NAME',
  'BUILTIN_SORT_ATTRIBUTE_PATH',
  'BUILTIN_SORT_ATTRIBUTE_CREATE_TIME',
  'BUILTIN_SORT_ATTRIBUTE_UPDATE_TIME',
  'BUILTIN_SORT_ATTRIBUTE_ACTIVITY_TIME',
  'BUILTIN_SORT_ATTRIBUTE_COMMENT_COUNT',
])
export type HMBuiltinSortAttribute = z.infer<typeof HMBuiltinSortAttributeSchema>

/** One sort rule: an attribute `key` OR a built-in `attribute`, optionally descending. */
export const HMDocumentSortSchema = z
  .object({
    key: z.string().optional(),
    attribute: HMBuiltinSortAttributeSchema.optional(),
    descending: z.boolean().optional(),
  })
  .strict()
export type HMDocumentSort = z.infer<typeof HMDocumentSortSchema>

export const HMQueryDocumentsInputSchema = z
  .object({
    filter: HMDocumentFilterSchema.optional(),
    sort: z.array(HMDocumentSortSchema).optional(),
    pageSize: z.number().int().positive().optional(),
    pageToken: z.string().optional(),
  })
  .strict()
export type HMQueryDocumentsInput = z.infer<typeof HMQueryDocumentsInputSchema>

/** A document as QueryDocuments returns it: the daemon's DocumentInfo in protobuf JSON form. */
export const HMRawDocumentInfoSchema = z
  .object({
    account: z.string(),
    /** The document path, `/`-prefixed; empty for the space's home document. */
    path: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    authors: z.array(z.string()).optional(),
    createTime: z.string().optional(),
    updateTime: z.string().optional(),
    genesis: z.string().optional(),
    version: z.string().optional(),
  })
  .passthrough()
export type HMRawDocumentInfo = z.infer<typeof HMRawDocumentInfoSchema>

export const HMQueryDocumentsOutputSchema = z
  .object({
    documents: z.array(HMRawDocumentInfoSchema).optional(),
    nextPageToken: z.string().optional(),
  })
  .passthrough()
export type HMQueryDocumentsOutput = z.infer<typeof HMQueryDocumentsOutputSchema>

export const HMQueryDocumentsRequestSchema = z.object({
  key: z.literal('QueryDocuments'),
  input: HMQueryDocumentsInputSchema,
  output: HMQueryDocumentsOutputSchema,
})
export type HMQueryDocumentsRequest = z.infer<typeof HMQueryDocumentsRequestSchema>

export const HMDocumentAttributeKindSchema = z.enum([
  'DOCUMENT_ATTRIBUTE_KIND_UNSPECIFIED',
  'DOCUMENT_ATTRIBUTE_KIND_OBJECT',
  'DOCUMENT_ATTRIBUTE_KIND_STRING',
  'DOCUMENT_ATTRIBUTE_KIND_INT',
  'DOCUMENT_ATTRIBUTE_KIND_BOOL',
])
export type HMDocumentAttributeKind = z.infer<typeof HMDocumentAttributeKindSchema>

export const HMListDocumentAttributeNamesInputSchema = z
  .object({
    /** Space whose attribute names come first; omitted = ordered globally. */
    account: z.string().optional(),
    /** Parent object path; results are its direct children. */
    parentPath: z.array(z.string()).optional(),
    prefix: z.string().optional(),
    pageSize: z.number().int().positive().optional(),
    pageToken: z.string().optional(),
    /** Complete dotted scalar paths instead of direct children. */
    recursive: z.boolean().optional(),
  })
  .strict()
export const HMListDocumentAttributeNamesOutputSchema = z
  .object({
    names: z
      .array(
        z
          .object({
            name: z.string(),
            kinds: z.array(z.object({kind: HMDocumentAttributeKindSchema.optional()}).passthrough()).optional(),
          })
          .passthrough(),
      )
      .optional(),
    nextPageToken: z.string().optional(),
  })
  .passthrough()
export const HMListDocumentAttributeNamesRequestSchema = z.object({
  key: z.literal('ListDocumentAttributeNames'),
  input: HMListDocumentAttributeNamesInputSchema,
  output: HMListDocumentAttributeNamesOutputSchema,
})
export type HMListDocumentAttributeNamesRequest = z.infer<typeof HMListDocumentAttributeNamesRequestSchema>

export const HMListDocumentAttributeValuesInputSchema = z
  .object({
    /** Exact nested path of the attribute. */
    path: z.array(z.string()),
    kind: HMDocumentAttributeKindSchema,
    account: z.string().optional(),
    prefix: z.string().optional(),
    pageSize: z.number().int().positive().optional(),
    pageToken: z.string().optional(),
  })
  .strict()
export const HMListDocumentAttributeValuesOutputSchema = z
  .object({
    values: z.array(z.object({value: HMAttributeValueSchema.optional()}).passthrough()).optional(),
    nextPageToken: z.string().optional(),
  })
  .passthrough()
export const HMListDocumentAttributeValuesRequestSchema = z.object({
  key: z.literal('ListDocumentAttributeValues'),
  input: HMListDocumentAttributeValuesInputSchema,
  output: HMListDocumentAttributeValuesOutputSchema,
})
export type HMListDocumentAttributeValuesRequest = z.infer<typeof HMListDocumentAttributeValuesRequestSchema>

/** A published entity eligible for the account or document mention picker. */
export const HMMentionCandidateSchema = z.object({
  id: unpackedHmIdSchema,
  type: z.enum(['account', 'document']),
  title: z.string(),
  icon: z.string(),
  parentNames: z.array(z.string()),
  searchQuery: z.string(),
  /** Requested account identity before the daemon resolves an account alias. */
  sourceAccountUid: z.string().optional(),
  publicName: z.string().optional(),
  petname: z.string().optional(),
  activityTime: z.number().optional(),
  activityType: z.enum(['publication', 'comment']).optional(),
  accountRole: z.enum(['site-owner', 'site-editor', 'document-editor', 'site-follower']).optional(),
  sameSite: z.boolean(),
  issuedContact: z.boolean(),
  hint: z.string().optional(),
})
/** Shared mention candidate shape; visit timestamps remain local to the client. */
export type HMMentionCandidate = z.infer<typeof HMMentionCandidateSchema>
/** Bounded request for one mention mode with optional acting-account/site context. */
export const HMMentionCandidatesRequestSchema = z.object({
  key: z.literal('MentionCandidates'),
  input: z.object({
    mode: z.enum(['account', 'document']),
    query: z.string().trim(),
    perspectiveAccountUid: z.string().optional(),
    siteUid: z.string().optional(),
    documentId: unpackedHmIdSchema.optional(),
    seedIds: z.array(unpackedHmIdSchema).max(20).optional(),
  }),
  output: z.array(HMMentionCandidateSchema).max(100),
})
/** Universal-client request for mention candidates. */
export type HMMentionCandidatesRequest = z.infer<typeof HMMentionCandidatesRequestSchema>

export const HMQueryRequestSchema = z.object({
  key: z.literal('Query'),
  input: HMQuerySchema,
  output: HMQueryResultSchema.nullable(),
})
export type HMQueryRequest = z.infer<typeof HMQueryRequestSchema>

export const HMQueryBlockInputSchema = z.object({
  query: HMQuerySchema,
  viewer: z
    .object({
      search: z.string().optional(),
      filters: z
        .array(
          z.object({
            columnId: z.string(),
            operator: z.enum(['contains', 'equals', 'notEquals', 'greaterThan', 'lessThan']),
            value: z.string(),
          }),
        )
        .optional(),
    })
    .optional(),
})
export type HMQueryBlockInput = z.infer<typeof HMQueryBlockInputSchema>

// Comments API request schemas
export const HMListCommentsInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListCommentsInput = z.infer<typeof HMListCommentsInputSchema>

export const HMListCommentsOutputSchema = z.object({
  comments: z.array(HMCommentSchema),
  authors: z.record(z.string(), HMMetadataPayloadSchema),
})
export type HMListCommentsOutput = z.infer<typeof HMListCommentsOutputSchema>

export const HMListCommentsRequestSchema = z.object({
  key: z.literal('ListComments'),
  input: HMListCommentsInputSchema,
  output: HMListCommentsOutputSchema,
})
export type HMListCommentsRequest = z.infer<typeof HMListCommentsRequestSchema>

export const HMListDiscussionsInputSchema = z.object({
  targetId: unpackedHmIdSchema,
  commentId: z.string().optional(),
})
export type HMListDiscussionsInput = z.infer<typeof HMListDiscussionsInputSchema>

export const HMListDiscussionsOutputSchema = z.object({
  discussions: z.array(HMCommentGroupSchema),
  authors: z.record(z.string(), HMMetadataPayloadSchema),
})
export type HMListDiscussionsOutput = z.infer<typeof HMListDiscussionsOutputSchema>

export const HMListDiscussionsRequestSchema = z.object({
  key: z.literal('ListDiscussions'),
  input: HMListDiscussionsInputSchema,
  output: HMListDiscussionsOutputSchema,
})
export type HMListDiscussionsRequest = z.infer<typeof HMListDiscussionsRequestSchema>

export const HMListCommentsByReferenceInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListCommentsByReferenceInput = z.infer<typeof HMListCommentsByReferenceInputSchema>

export const HMListCommentsByReferenceRequestSchema = z.object({
  key: z.literal('ListCommentsByReference'),
  input: HMListCommentsByReferenceInputSchema,
  output: HMListCommentsOutputSchema,
})
export type HMListCommentsByReferenceRequest = z.infer<typeof HMListCommentsByReferenceRequestSchema>

export const HMGetCommentReplyCountInputSchema = z.object({
  id: z.string(),
})
export type HMGetCommentReplyCountInput = z.infer<typeof HMGetCommentReplyCountInputSchema>

export const HMGetCommentReplyCountRequestSchema = z.object({
  key: z.literal('GetCommentReplyCount'),
  input: HMGetCommentReplyCountInputSchema,
  output: z.number(),
})
export type HMGetCommentReplyCountRequest = z.infer<typeof HMGetCommentReplyCountRequestSchema>

// Activity API request schemas
export const HMListEventsInputSchema = z.object({
  pageSize: z.number().optional(),
  pageToken: z.string().optional(),
  trustedOnly: z.boolean().optional(),
  filterAuthors: z.array(z.string()).optional(),
  filterEventType: z.array(z.string()).optional(),
  filterResource: z.string().optional(),
  // Citations of one block of filterResource, one entry per citing block, read from ListCitations
  // instead of the feed: the feed keeps one event per publication, so a document that links one
  // block from many blocks has at most one of them there. Document citations only, a single page.
  targetBlockId: z.string().optional(),
  currentAccount: z.string().optional(),
  // Feed ordering. 'claimed' (default) orders by the event's claimed/create time; 'observed' orders by
  // when the server locally observed the blob — needed by pollers that must see late-propagating events
  // (which carry an old create time) as soon as they arrive, instead of buried at their create position.
  order: z.union([z.literal('claimed'), z.literal('observed')]).optional(),
})
export type HMListEventsInput = z.infer<typeof HMListEventsInputSchema>

// LoadedEvent schema - passthrough since it's a complex union type
export const HMLoadedEventSchema = z.object({}).passthrough()

export const HMListEventsOutputSchema = z.object({
  events: z.array(HMLoadedEventSchema),
  nextPageToken: z.string(),
})
export type HMListEventsOutput = z.infer<typeof HMListEventsOutputSchema>

export const HMListEventsRequestSchema = z.object({
  key: z.literal('ListEvents'),
  input: HMListEventsInputSchema,
  output: HMListEventsOutputSchema,
})
export type HMListEventsRequest = z.infer<typeof HMListEventsRequestSchema>

// ListAccounts - lists all known accounts/root documents
export const HMListAccountsOutputSchema = z.object({
  accounts: z.array(HMMetadataPayloadSchema),
})
export type HMListAccountsOutput = z.infer<typeof HMListAccountsOutputSchema>

export const HMListAccountsInputSchema = z.object({}).optional()
export type HMListAccountsInput = z.infer<typeof HMListAccountsInputSchema>

export const HMListAccountsRequestSchema = z.object({
  key: z.literal('ListAccounts'),
  input: HMListAccountsInputSchema,
  output: HMListAccountsOutputSchema,
})
export type HMListAccountsRequest = z.infer<typeof HMListAccountsRequestSchema>

// GetCID - fetch raw IPFS block data by CID
export const HMGetCIDOutputSchema = z.object({
  value: z.any().optional(),
})
export type HMGetCIDOutput = z.infer<typeof HMGetCIDOutputSchema>

export const HMGetCIDInputSchema = z.object({
  cid: z.string(),
})
export type HMGetCIDInput = z.infer<typeof HMGetCIDInputSchema>

export const HMGetCIDRequestSchema = z.object({
  key: z.literal('GetCID'),
  input: HMGetCIDInputSchema,
  output: HMGetCIDOutputSchema,
})
export type HMGetCIDRequest = z.infer<typeof HMGetCIDRequestSchema>

// ListCommentsByAuthor - lists comments authored by a specific account
export const HMListCommentsByAuthorOutputSchema = z.object({
  comments: z.array(HMCommentSchema),
  authors: z.record(z.string(), HMMetadataPayloadSchema),
})
export type HMListCommentsByAuthorOutput = z.infer<typeof HMListCommentsByAuthorOutputSchema>

export const HMListCommentsByAuthorInputSchema = z.object({
  authorId: unpackedHmIdSchema,
})
export type HMListCommentsByAuthorInput = z.infer<typeof HMListCommentsByAuthorInputSchema>

export const HMListCommentsByAuthorRequestSchema = z.object({
  key: z.literal('ListCommentsByAuthor'),
  input: HMListCommentsByAuthorInputSchema,
  output: HMListCommentsByAuthorOutputSchema,
})
export type HMListCommentsByAuthorRequest = z.infer<typeof HMListCommentsByAuthorRequestSchema>

// ListCitations - lists raw citations of a resource.
export const HMRawCitationSchema = z.object({
  source: z.string(),
  sourceType: z.string().optional(),
  sourceContext: z.string().optional(),
  sourceBlob: z
    .object({
      cid: z.string().optional(),
      author: z.string().optional(),
      createTime: HMTimestampSchema.optional(),
    })
    .optional(),
  sourceDocument: z.string().optional(),
  target: z.string().optional(),
  targetVersion: z.string().optional(),
  targetFragment: z.string().optional(),
  isExactVersion: z.boolean().optional(),
  targetBlockRevision: z.string().optional(),
  // The link type, `doc/Link`, `doc/Embed`, `comment/Embed`...
  citationType: z.string().optional(),
  mentionType: z.string().optional(),
  isExact: z.boolean().optional(),
})
export type HMRawCitation = z.infer<typeof HMRawCitationSchema>

export const HMListCitationsOutputSchema = z.object({
  citations: z.array(HMRawCitationSchema),
})
export type HMListCitationsOutput = z.infer<typeof HMListCitationsOutputSchema>

export const HMListCitationsInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListCitationsInput = z.infer<typeof HMListCitationsInputSchema>

export const HMListCitationsRequestSchema = z.object({
  key: z.literal('ListCitations'),
  input: HMListCitationsInputSchema,
  output: HMListCitationsOutputSchema,
})
export type HMListCitationsRequest = z.infer<typeof HMListCitationsRequestSchema>

// ListChanges - lists document changes/history
export const HMRawDocumentChangeSchema = z.object({
  id: z.string().optional(),
  author: z.string().optional(),
  deps: z.array(z.string()).optional(),
  createTime: z.string().optional(),
  message: z.string().optional(),
})
export type HMRawDocumentChange = z.infer<typeof HMRawDocumentChangeSchema>

export const HMListChangesOutputSchema = z.object({
  changes: z.array(HMRawDocumentChangeSchema),
  latestVersion: z.string().optional(),
})
export type HMListChangesOutput = z.infer<typeof HMListChangesOutputSchema>

export const HMListChangesInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListChangesInput = z.infer<typeof HMListChangesInputSchema>

export const HMListChangesRequestSchema = z.object({
  key: z.literal('ListChanges'),
  input: HMListChangesInputSchema,
  output: HMListChangesOutputSchema,
})
export type HMListChangesRequest = z.infer<typeof HMListChangesRequestSchema>

// ListCapabilities - lists access control capabilities (raw API response)
export const HMRawCapabilitySchema = z.object({
  id: z.string().optional(),
  issuer: z.string().optional(),
  delegate: z.string().optional(),
  account: z.string().optional(),
  path: z.string().optional(),
  role: z.string().optional(),
  noRecursive: z.boolean().optional(),
  isExact: z.boolean().optional(),
  label: z.string().optional(),
  createTime: z.string().optional(),
})
export type HMRawCapability = z.infer<typeof HMRawCapabilitySchema>

export const HMListCapabilitiesOutputSchema = z.object({
  capabilities: z.array(HMRawCapabilitySchema),
})
export type HMListCapabilitiesOutput = z.infer<typeof HMListCapabilitiesOutputSchema>

export const HMListCapabilitiesInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListCapabilitiesInput = z.infer<typeof HMListCapabilitiesInputSchema>

export const HMListCapabilitiesRequestSchema = z.object({
  key: z.literal('ListCapabilities'),
  input: HMListCapabilitiesInputSchema,
  output: HMListCapabilitiesOutputSchema,
})
export type HMListCapabilitiesRequest = z.infer<typeof HMListCapabilitiesRequestSchema>

// ListRefs - lists every Ref blob published at a document path (raw API response)
export const HMRawRefSchema = z.object({
  id: z.string().optional(),
  account: z.string().optional(),
  path: z.string().optional(),
  target: z
    .object({
      version: z.object({genesis: z.string().optional(), version: z.string().optional()}).optional(),
      redirect: z
        .object({account: z.string().optional(), path: z.string().optional(), republish: z.boolean().optional()})
        .optional(),
      tombstone: z.object({}).optional(),
    })
    .optional(),
  signer: z.string().optional(),
  capability: z.string().optional(),
  timestamp: z.string().optional(),
  generationInfo: z.object({genesis: z.string().optional(), generation: z.string().optional()}).optional(),
})
export type HMRawRef = z.infer<typeof HMRawRefSchema>

export const HMListRefsOutputSchema = z.object({
  refs: z.array(HMRawRefSchema),
})
export type HMListRefsOutput = z.infer<typeof HMListRefsOutputSchema>

export const HMListRefsInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListRefsInput = z.infer<typeof HMListRefsInputSchema>

export const HMListRefsRequestSchema = z.object({
  key: z.literal('ListRefs'),
  input: HMListRefsInputSchema,
  output: HMListRefsOutputSchema,
})
export type HMListRefsRequest = z.infer<typeof HMListRefsRequestSchema>

export const HMListDocumentCollaboratorsInputSchema = z.object({
  targetId: unpackedHmIdSchema,
})
export type HMListDocumentCollaboratorsInput = z.infer<typeof HMListDocumentCollaboratorsInputSchema>

export const HMListDocumentCollaboratorsOutputSchema = z.object({
  publisherUid: z.string(),
  parentCapabilities: z.array(HMCapabilitySchema),
  grantedCapabilities: z.array(HMCapabilitySchema),
  grantedMembers: z.array(HMSiteMemberSchema),
  members: z.array(HMSiteMemberSchema),
  accounts: HMAccountsMetadataSchema,
})
export type HMListDocumentCollaboratorsOutput = z.infer<typeof HMListDocumentCollaboratorsOutputSchema>

export const HMListDocumentCollaboratorsRequestSchema = z.object({
  key: z.literal('ListDocumentCollaborators'),
  input: HMListDocumentCollaboratorsInputSchema,
  output: HMListDocumentCollaboratorsOutputSchema,
})
export type HMListDocumentCollaboratorsRequest = z.infer<typeof HMListDocumentCollaboratorsRequestSchema>

// InteractionSummary - gets interaction summary for a document
export const HMInteractionSummaryInputSchema = z.object({
  id: unpackedHmIdSchema,
})
export type HMInteractionSummaryInput = z.infer<typeof HMInteractionSummaryInputSchema>

export const HMInteractionSummaryOutputSchema = z.object({
  citations: z.number(),
  comments: z.number(),
  changes: z.number(),
  children: z.number(),
  authorUids: z.array(z.string()).default([]),
  blocks: z.record(
    z.string(),
    z.object({
      citations: z.number(),
      comments: z.number(),
    }),
  ),
})
export type HMInteractionSummaryOutput = z.infer<typeof HMInteractionSummaryOutputSchema>

export const HMInteractionSummaryRequestSchema = z.object({
  key: z.literal('InteractionSummary'),
  input: HMInteractionSummaryInputSchema,
  output: HMInteractionSummaryOutputSchema,
})
export type HMInteractionSummaryRequest = z.infer<typeof HMInteractionSummaryRequestSchema>

export const HMQueryBlockItemSummarySchema = z.object({
  comments: z.number(),
  children: z.number().optional(),
  authorUids: z.array(z.string()).default([]),
})
export type HMQueryBlockItemSummary = z.infer<typeof HMQueryBlockItemSummarySchema>

/** Existing filter values and inferred column types from the full collection scope. */
export const HMQueryBlockFilterOptionsSchema = z.record(
  z.string(),
  z.object({
    values: z.array(z.string()),
    type: z.enum(['text', 'number', 'boolean', 'date', 'list']),
    labels: z.record(z.string(), z.string()).optional(),
  }),
)
/** Filter choices available before viewer search, filters, and display limits. */
export type HMQueryBlockFilterOptions = z.infer<typeof HMQueryBlockFilterOptionsSchema>

export const HMQueryBlockPayloadSchema = z.object({
  queryTargetName: z.string(),
  in: unpackedHmIdSchema,
  results: z.array(HMDocumentInfoSchema),
  totalMatches: z.number().optional(),
  filterOptions: HMQueryBlockFilterOptionsSchema.optional(),
  mode: z.union([z.literal('Children'), z.literal('AllDescendants')]).optional(),
  interactionSummaries: z.record(z.string(), HMQueryBlockItemSummarySchema),
  accountsMetadata: HMAccountsMetadataSchema,
})
export type HMQueryBlockPayload = z.infer<typeof HMQueryBlockPayloadSchema>

export const HMQueryBlockRequestSchema = z.object({
  key: z.literal('QueryBlock'),
  input: HMQueryBlockInputSchema,
  output: HMQueryBlockPayloadSchema.nullable(),
})
export type HMQueryBlockRequest = z.infer<typeof HMQueryBlockRequestSchema>

// PublishBlobs - store blobs via gRPC StoreBlobs
export const HMPublishBlobsOutputSchema = z.object({
  cids: z.array(z.string()),
})
export type HMPublishBlobsOutput = z.infer<typeof HMPublishBlobsOutputSchema>

export const HMAreaKindSchema = z.enum(['public', 'default', 'private'])

export const HMPublishBlobsInputSchema = z.object({
  /** The space whose area the blobs go into. Derived from the claims among the blobs when omitted. */
  space: z.string().optional(),
  /** The area the blobs go into. Required, with space, when no blob is a claim that names one. */
  area: HMAreaKindSchema.optional(),
  blobs: z.array(
    z.object({
      cid: z.string().optional(),
      data: z.custom<Uint8Array>((val) => ArrayBuffer.isView(val) && 'byteLength' in val, {
        message: 'Expected Uint8Array or compatible binary data',
      }),
    }),
  ),
})
export type HMPublishBlobsInput = z.infer<typeof HMPublishBlobsInputSchema>

export const HMPublishBlobsRequestSchema = z.object({
  key: z.literal('PublishBlobs'),
  input: HMPublishBlobsInputSchema,
  output: HMPublishBlobsOutputSchema,
})
export type HMPublishBlobsRequest = z.infer<typeof HMPublishBlobsRequestSchema>

// This action must never fall back to PublishBlobs on an older server.
export const HMCreateRootIfAbsentRequestSchema = z.object({
  key: z.literal('CreateRootIfAbsent'),
  input: z.object({
    space: z.string().min(1),
    blobs: z.array(HMPublishBlobsInputSchema.shape.blobs.element.extend({cid: z.string().min(1)})).length(3),
  }),
  output: z.discriminatedUnion('kind', [
    z.object({kind: z.literal('created'), version: z.string()}),
    z.object({kind: z.literal('exists')}),
  ]),
})
export type HMCreateRootIfAbsentRequest = z.infer<typeof HMCreateRootIfAbsentRequestSchema>

// PrepareDocumentChange - call gRPC PrepareChange, returns unsigned CBOR bytes for client signing

// Callers sometimes hand us protobuf-es message instances (a Block built with
// Block.fromJson, whose attributes are a Struct). The request body is CBOR
// built by walking own properties, so an instance would travel in its
// in-memory shape ({fields: {x: {kind: {case, value}}}}) and the daemon would
// store that verbatim. Serialize any message to its JSON form before
// validating, so every caller sends plain JSON.
function protoMessageToJson(value: unknown): unknown {
  if (value && typeof value === 'object' && typeof (value as {toJson?: unknown}).toJson === 'function') {
    return (value as {toJson: (options?: {emitDefaultValues?: boolean}) => unknown}).toJson({emitDefaultValues: true})
  }
  return value
}

const ProtoStructSchema = z.preprocess(protoMessageToJson, z.object({}).catchall(z.any()))

const ProtoAnnotationSchema = z.object({
  type: z.string(),
  link: z.string().optional(),
  attributes: ProtoStructSchema.optional(),
  starts: z.array(z.number()).optional(),
  ends: z.array(z.number()).optional(),
})

const ProtoBlockSchema = z.preprocess(
  protoMessageToJson,
  z.object({
    id: z.string().optional(),
    type: z.string().optional(),
    text: z.string().optional(),
    link: z.string().optional(),
    attributes: ProtoStructSchema.optional(),
    annotations: z.array(ProtoAnnotationSchema).optional(),
    revision: z.string().optional(),
  }),
)

// Accept protobuf Empty instances and strip their runtime fields during parsing.
const ProtoEmptySchema: z.ZodType<object> = z.object({})

const ProtoSetAttributeValueSchema = z.union([
  z.object({case: z.literal('stringValue'), value: z.string()}),
  z.object({case: z.literal('intValue'), value: z.union([z.bigint(), z.coerce.bigint()])}),
  z.object({case: z.literal('boolValue'), value: z.boolean()}),
  z.object({case: z.literal('nullValue'), value: ProtoEmptySchema}),
  z.object({case: z.undefined(), value: z.undefined().optional()}),
])

const ProtoDocumentChangeSchema = z.object({
  op: z.union([
    z.object({case: z.literal('setMetadata'), value: z.object({key: z.string(), value: z.string()})}),
    z.object({
      case: z.literal('moveBlock'),
      value: z.object({blockId: z.string(), parent: z.string(), leftSibling: z.string()}),
    }),
    z.object({case: z.literal('replaceBlock'), value: ProtoBlockSchema}),
    z.object({case: z.literal('deleteBlock'), value: z.string()}),
    z.object({
      case: z.literal('setAttribute'),
      value: z.object({blockId: z.string(), key: z.array(z.string()), value: ProtoSetAttributeValueSchema}),
    }),
    z.object({case: z.undefined(), value: z.undefined().optional()}),
  ]),
})

export const HMPrepareDocumentChangeInputSchema = z.object({
  account: z.string(),
  path: z.string().optional(),
  baseVersion: z.string().optional(),
  changes: z.array(ProtoDocumentChangeSchema),
  capability: z.string().optional(),
  visibility: z.number().int().optional(),
  /** Optional human-readable description of the change, like a commit message. */
  message: z.string().optional(),
})
export type HMPrepareDocumentChangeInput = z.infer<typeof HMPrepareDocumentChangeInputSchema>

export const HMPrepareDocumentChangeOutputSchema = z.object({
  unsignedChange: z.custom<Uint8Array>((val) => ArrayBuffer.isView(val) && 'byteLength' in val, {
    message: 'Expected Uint8Array or compatible binary data',
  }),
})
export type HMPrepareDocumentChangeOutput = z.infer<typeof HMPrepareDocumentChangeOutputSchema>

export const HMPrepareDocumentChangeRequestSchema = z.object({
  key: z.literal('PrepareDocumentChange'),
  input: HMPrepareDocumentChangeInputSchema,
  output: HMPrepareDocumentChangeOutputSchema,
})
export type HMPrepareDocumentChangeRequest = z.infer<typeof HMPrepareDocumentChangeRequestSchema>

// ListCommentVersions - lists all versions of a comment (edit history)
export const HMListCommentVersionsInputSchema = z.object({
  id: z.string(),
})
export type HMListCommentVersionsInput = z.infer<typeof HMListCommentVersionsInputSchema>

export const HMListCommentVersionsOutputSchema = z.object({
  versions: z.array(HMCommentSchema),
})
export type HMListCommentVersionsOutput = z.infer<typeof HMListCommentVersionsOutputSchema>

export const HMListCommentVersionsRequestSchema = z.object({
  key: z.literal('ListCommentVersions'),
  input: HMListCommentVersionsInputSchema,
  output: HMListCommentVersionsOutputSchema,
})
export type HMListCommentVersionsRequest = z.infer<typeof HMListCommentVersionsRequestSchema>

// GetDomain - resolve a domain to its cached account UID and status
export const HMDomainInfoSchema = z.object({
  domain: z.string(),
  lastCheck: z.date().nullable(),
  status: z.string(),
  lastSuccess: z.date().nullable(),
  registeredAccountUid: z.string().nullable(),
  peerId: z.string().nullable(),
  isGateway: z.boolean(),
  lastError: z.string().nullable(),
})
export type HMDomainInfo = z.infer<typeof HMDomainInfoSchema>

export const HMGetDomainInputSchema = z.object({
  domain: z.string(),
  /** If true, forces a fresh HTTP check instead of returning cached data. */
  forceCheck: z.boolean().optional(),
})
export type HMGetDomainInput = z.infer<typeof HMGetDomainInputSchema>

export const HMGetDomainRequestSchema = z.object({
  key: z.literal('GetDomain'),
  input: HMGetDomainInputSchema,
  output: HMDomainInfoSchema,
})
export type HMGetDomainRequest = z.infer<typeof HMGetDomainRequestSchema>

// ListDomains - list all tracked domains
export const HMListDomainsInputSchema = z.object({})
export type HMListDomainsInput = z.infer<typeof HMListDomainsInputSchema>

export const HMListDomainsOutputSchema = z.object({
  domains: z.array(HMDomainInfoSchema),
})
export type HMListDomainsOutput = z.infer<typeof HMListDomainsOutputSchema>

export const HMListDomainsRequestSchema = z.object({
  key: z.literal('ListDomains'),
  input: HMListDomainsInputSchema,
  output: HMListDomainsOutputSchema,
})
export type HMListDomainsRequest = z.infer<typeof HMListDomainsRequestSchema>

// DiscoveryStatus - trigger/poll async discovery of a resource that is not
// available locally. Each call re-pokes the daemon's discovery task (starting
// one if none exists) and returns its current state immediately, so it is
// safe to call repeatedly from a polling client.
export const HMDiscoveryStatusInputSchema = z.object({
  uid: z.string(),
  path: z.array(z.string()),
  version: z.string().optional(),
  /** Accept any discovered version as success, not just `version`. */
  latest: z.boolean().optional(),
})
export type HMDiscoveryStatusInput = z.infer<typeof HMDiscoveryStatusInputSchema>

export const HMDiscoveryStatusOutputSchema = z.object({
  state: z.enum(['pending', 'found', 'failed']),
  version: z.string().optional(),
  error: z.string().optional(),
})
export type HMDiscoveryStatusOutput = z.infer<typeof HMDiscoveryStatusOutputSchema>

export const HMDiscoveryStatusRequestSchema = z.object({
  key: z.literal('DiscoveryStatus'),
  input: HMDiscoveryStatusInputSchema,
  output: HMDiscoveryStatusOutputSchema,
})
export type HMDiscoveryStatusRequest = z.infer<typeof HMDiscoveryStatusRequestSchema>

// GET request union — read-only API endpoints with URL-sized input
export const HMGetRequestSchema = z.discriminatedUnion('key', [
  HMResourceRequestSchema,
  HMResourceMetadataRequestSchema,
  HMDocumentInfoRequestSchema,
  HMAccountRequestSchema,
  HMStrictAccountRequestSchema,
  HMCommentRequestSchema,
  HMSearchRequestSchema,
  HMMentionCandidatesRequestSchema,
  HMQueryRequestSchema,
  HMQueryBlockRequestSchema,
  HMAccountContactsRequestSchema,
  HMSubjectContactsRequestSchema,
  HMListCommentsRequestSchema,
  HMListDiscussionsRequestSchema,
  HMListCommentsByReferenceRequestSchema,
  HMGetCommentReplyCountRequestSchema,
  HMListEventsRequestSchema,
  HMListAccountsRequestSchema,
  HMGetCIDRequestSchema,
  HMListCommentsByAuthorRequestSchema,
  HMListCitationsRequestSchema,
  HMListChangesRequestSchema,
  HMListCapabilitiesRequestSchema,
  HMListRefsRequestSchema,
  HMListDocumentCollaboratorsRequestSchema,
  HMInteractionSummaryRequestSchema,
  HMListCommentVersionsRequestSchema,
  HMGetDomainRequestSchema,
  HMListDomainsRequestSchema,
  HMDiscoveryStatusRequestSchema,
])
export type HMGetRequest = z.infer<typeof HMGetRequestSchema>

// POST (action) union — mutations and reads that need a request body
export const HMActionSchema = z.discriminatedUnion('key', [
  HMPublishBlobsRequestSchema,
  HMCreateRootIfAbsentRequestSchema,
  HMPrepareDocumentChangeRequestSchema,
  HMQueryDocumentsRequestSchema,
  HMBatchDocumentInfoRequestSchema,
  HMListDocumentAttributeNamesRequestSchema,
  HMListDocumentAttributeValuesRequestSchema,
])
export type HMAction = z.infer<typeof HMActionSchema>

// Combined schema — kept for backward compatibility
export const HMRequestSchema = z.discriminatedUnion('key', [
  HMResourceRequestSchema,
  HMQueryDocumentsRequestSchema,
  HMBatchDocumentInfoRequestSchema,
  HMListDocumentAttributeNamesRequestSchema,
  HMListDocumentAttributeValuesRequestSchema,
  HMResourceMetadataRequestSchema,
  HMDocumentInfoRequestSchema,
  HMAccountRequestSchema,
  HMStrictAccountRequestSchema,
  HMCommentRequestSchema,
  HMSearchRequestSchema,
  HMMentionCandidatesRequestSchema,
  HMQueryRequestSchema,
  HMQueryBlockRequestSchema,
  HMAccountContactsRequestSchema,
  HMSubjectContactsRequestSchema,
  HMListCommentsRequestSchema,
  HMListDiscussionsRequestSchema,
  HMListCommentsByReferenceRequestSchema,
  HMGetCommentReplyCountRequestSchema,
  HMListEventsRequestSchema,
  HMListAccountsRequestSchema,
  HMGetCIDRequestSchema,
  HMListCommentsByAuthorRequestSchema,
  HMListCitationsRequestSchema,
  HMListChangesRequestSchema,
  HMListCapabilitiesRequestSchema,
  HMListRefsRequestSchema,
  HMListDocumentCollaboratorsRequestSchema,
  HMInteractionSummaryRequestSchema,
  HMListCommentVersionsRequestSchema,
  HMGetDomainRequestSchema,
  HMListDomainsRequestSchema,
  HMDiscoveryStatusRequestSchema,
  HMPublishBlobsRequestSchema,
  HMCreateRootIfAbsentRequestSchema,
  HMPrepareDocumentChangeRequestSchema,
])

export type HMRequest = z.infer<typeof HMRequestSchema>

// ─── HM ID packing utilities ────────────────────────────────────────────────

export const HYPERMEDIA_SCHEME = 'hm'

export function packBaseId(uid: string, path?: string[] | null) {
  const filteredPath = path?.filter((p) => p !== '') || []
  const restPath = filteredPath.length ? `/${filteredPath.join('/')}` : ''
  return `${HYPERMEDIA_SCHEME}://${uid}${restPath}`
}

export function packHmId(hmId: UnpackedHypermediaId): string {
  const {path, version, latest, blockRef, blockRange, uid, pageParams} = hmId
  if (!uid) throw new Error('uid is required')
  let responseUrl = packBaseId(uid, path)
  responseUrl += getHMQueryString({
    version,
    latest,
    pageParams,
  })
  if (blockRef) {
    responseUrl += `#${blockRef}${serializeBlockRange(blockRange)}`
  }
  return responseUrl
}

export function getHMQueryString({
  version,
  latest,
  panel,
  pageParams,
}: {
  pageParams?: Record<string, string>
  version?: string | null
  latest?: boolean | null
  panel?: string | null
}) {
  const query: Record<string, string | null> = {}
  if (version) {
    query.v = version
  }
  if (latest && version) {
    query.l = null
  }
  if (panel) {
    query.panel = panel
  }
  const base = serializeHmQueryString(query)
  const input = pageParamsQuery(pageParams)
  return base + (input ? (base ? '&' : '?') + input : '')
}

export function serializeBlockRange(range: BlockRange | null | undefined): string {
  let res = ''
  if (range) {
    if ('expanded' in range && range.expanded) {
      res += '+'
    } else if ('start' in range) {
      res += `[${range.start}:${range.end}]`
    }
  }

  return res
}

/** Simple query string serializer for HM URLs (supports null values as bare keys). */
function serializeHmQueryString(query: Record<string, string | null>) {
  const queryString = Object.entries(query)
    .map(([key, value]) => (value === null ? key : `${key}=${value}`))
    .join('&')
  if (!queryString) return ''
  return `?${queryString}`
}

// ─── Path conversion utilities ──────────────────────────────────────────────

export function hmIdPathToEntityQueryPath(path: string[] | null) {
  const filteredPath = path?.filter((term) => !!term)
  return filteredPath?.length ? `/${filteredPath.join('/')}` : ''
}

export function entityQueryPathToHmIdPath(path: string | null | undefined): string[] {
  if (!path) return []
  if (path === '/') return []
  return path.split('/').filter(Boolean)
}

// ─── HM ID unpacking utilities ──────────────────────────────────────────────
//
// These functions were moved from @shm/shared to break the cyclic dependency
// between client and shared. The shared package re-exports them for backward
// compatibility.

/** Parsed URL components from parseCustomURL. */
type ParsedURL = {
  scheme: string | null
  path: string[]
  query: Record<string, string>
  fragment: string | null
}

/** Split a URL into scheme, path segments, query params, and fragment. */
export function parseCustomURL(url: string): ParsedURL | null {
  if (!url) return null
  const [scheme, rest] = url.split('://')
  if (!rest) return null
  const [pathAndQuery, fragment = null] = rest.split('#')
  const [path, queryString] = pathAndQuery?.split('?') || []
  const query = new URLSearchParams(queryString)
  const queryObject = Object.fromEntries(query.entries())
  return {
    scheme: scheme || null,
    path: path?.split('/') || [],
    query: queryObject,
    fragment,
  }
}

/** Parse a URL fragment like `blockId`, `blockId+`, or `blockId[start:end]`. */
export function parseFragment(input: string | null): ParsedFragment | null {
  if (!input) return null
  const regex = /^([^\+\[]+)((\+)|\[(\d+)\:(\d+)\])?$/
  const match = input.match(regex)
  if (match) {
    const blockId = match[1] || ''
    const expanded = match[3]
    const rangeStart = match[4]
    const rangeEnd = match[5]

    if (expanded === '+') {
      return {blockId, expanded: true}
    } else if (typeof rangeStart !== 'undefined' && typeof rangeEnd !== 'undefined') {
      return {blockId, start: parseInt(rangeStart), end: parseInt(rangeEnd)}
    } else {
      return {blockId, expanded: false}
    }
  } else {
    return {blockId: input, expanded: false}
  }
}

/** Special static paths that should not be treated as Hypermedia document UIDs. */
const STATIC_HM_PATHS = new Set(['download', 'connect', 'register', 'profile', 'contact'])

/** Parse a hypermedia URL string into an UnpackedHypermediaId. */
export function unpackHmId(hypermediaId?: string): UnpackedHypermediaId | null {
  if (!hypermediaId) return null
  const parsed = parseCustomURL(hypermediaId)
  if (!parsed) return null
  let uid
  let path: string[]
  let hostname = null
  if (parsed.scheme === 'https' || parsed.scheme === 'http') {
    if (parsed.path[1] !== 'hm') return null
    hostname = parsed.path[0]
    uid = parsed.path[2]
    if (uid && STATIC_HM_PATHS.has(uid)) return null
    path = parsed.path.slice(3)
  } else if (parsed.scheme === HYPERMEDIA_SCHEME || parsed.scheme === 'hm') {
    uid = parsed.path[0]
    path = parsed.path.slice(1)
  } else {
    return null
  }
  const version = parsed.query.v || null
  const fragment = parseFragment(parsed.fragment)

  const latest = parsed.query.l === null || parsed.query.l === '' || !version

  let blockRange = null
  if (fragment) {
    if ('start' in fragment) {
      blockRange = {start: fragment.start, end: fragment.end}
    } else if ('expanded' in fragment) {
      blockRange = {expanded: fragment.expanded}
    }
  }
  return {
    id: packBaseId(uid || '', path),
    uid: uid || '',
    path: path || null,
    version,
    blockRef: fragment ? fragment.blockId : null,
    blockRange,
    hostname: hostname || null,
    latest,
    scheme: parsed.scheme,
    ...(pageParamsFromUrl(hypermediaId) ? {pageParams: pageParamsFromUrl(hypermediaId)} : {}),
  }
}

// ─── Unicode utilities ──────────────────────────────────────────────────────
//
// Moved from @shm/shared to break the cyclic dependency. Used for measuring
// text length in code points (needed for annotation offsets in TEI/PDF parsing).

/** Count Unicode code points in a string, correctly handling surrogate pairs. */
export function codePointLength(entry: string) {
  let count = 0
  if (!entry) return 0
  for (let i = 0; i < entry.length; i++) {
    count++
    if (isSurrogate(entry, i)) {
      i++
    }
  }
  return count
}

/** Check if a UTF-16 code unit at index i is the start of a surrogate pair. */
export function isSurrogate(s: string, i: number) {
  const code = s.charCodeAt(i)
  return 0xd800 <= code && code <= 0xdbff
}
