/**
 * Design fixture seeding shared by the design-capture and layout-shift suites.
 *
 * `seedDesignInventory` and `seedDesignComments` publish the design/article, design/reference,
 * design/notes (Table style), and the four design/notes/<slug> children used by every web
 * capture/audit run. `seedCollectionStyleVariants` publishes two extra collection docs
 * (`design/notes-list`, `design/notes-cards`) so the List and Card Query styles can be loaded
 * directly without mutating `design/notes` between runs.
 */
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

import {commentRecordIdFromBlob, createComment, createSeedClient, unpackHmId} from '@seed-hypermedia/client'

import {createDocumentUpdate, type TestAccount} from '../../frontend/apps/cli/src/test/account-helpers'
import {FIXTURE_ACCOUNT, FIXTURE_ACCOUNT_ID} from '../../frontend/apps/cli/src/test/fixture-seed'
import {createSignerFromKey} from '../../frontend/apps/cli/src/utils/signer'
import {
  FIXTURE_DESIGN_INVENTORY_MARKDOWN,
  FIXTURE_DESIGN_INVENTORY_PATH,
  FIXTURE_DESIGN_INVENTORY_TITLE,
} from '../../test-fixtures/minimal-fixtures'
import {flattenToOperations, parseMarkdown} from '../../frontend/apps/cli/src/utils/markdown'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const TEST_IMAGE = path.join(ROOT, 'test-fixtures/design-image.png')

/**
 * Publish the design inventory: design/reference, design/notes (Table style), the four
 * design/notes/<slug> children, and the design/article markdown fixture.
 */
export async function seedDesignInventory(serverUrl: string, account: TestAccount): Promise<void> {
  const referenceOps = [
    {type: 'SetAttributes' as const, attrs: [{key: ['name'], value: 'Design reference'}]},
    {
      type: 'ReplaceBlock' as const,
      block: {
        id: 'reference-intro',
        type: 'Paragraph',
        text: 'A compact reference for the visual language used throughout this baseline.',
        annotations: [],
        link: '',
      },
    },
    {type: 'MoveBlocks' as const, blocks: ['reference-intro'], parent: ''},
  ]
  await createDocumentUpdate(serverUrl, account, 'design/reference', referenceOps)

  const notesOps = [
    {type: 'SetAttributes' as const, attrs: [{key: ['name'], value: 'Design notes'}]},
    {
      type: 'ReplaceBlock' as const,
      block: {
        id: 'notes-query',
        type: 'Query',
        text: '',
        annotations: [],
        link: '',
        query: {
          includes: [{space: '', path: '', mode: 'Children'}],
          sort: [{term: 'UpdateTime', reverse: false}],
        },
        style: 'Table',
        columnCount: 3,
        banner: false,
      },
    },
    {type: 'MoveBlocks' as const, blocks: ['notes-query'], parent: ''},
  ]
  await createDocumentUpdate(serverUrl, account, 'design/notes', notesOps)

  const notes: [string, string, string][] = [
    ['01-hierarchy', 'A useful hierarchy', 'Start with a clear title, a useful summary, and one obvious next step.'],
    ['02-color', 'Color with intent', 'Use semantic color tokens and verify contrast in light and dark themes.'],
    [
      '03-motion',
      'Motion with purpose',
      'Keep movement brief, reversible, and respectful of reduced-motion preferences.',
    ],
    [
      '04-responsive',
      'Responsive by default',
      'Let content reflow naturally before adding breakpoint-specific exceptions.',
    ],
  ]
  for (const [slug, name, text] of notes) {
    const blockId = `note-${slug}`
    await createDocumentUpdate(serverUrl, account, `design/notes/${slug}`, [
      {
        type: 'SetAttributes',
        attrs: [
          {key: ['name'], value: name},
          {key: ['summary'], value: text},
        ],
      },
      {
        type: 'ReplaceBlock',
        block: {id: blockId, type: 'Paragraph', text, annotations: [], link: ''},
      },
      {type: 'MoveBlocks', blocks: [blockId], parent: ''},
    ])
  }

  const image = `data:image/png;base64,${readFileSync(TEST_IMAGE).toString('base64')}`
  const markdown = FIXTURE_DESIGN_INVENTORY_MARKDOWN.replaceAll('{{ACCOUNT_ID}}', FIXTURE_ACCOUNT_ID).replace(
    './design-image.png',
    image,
  )
  const {tree} = parseMarkdown(markdown)
  const articleOps = [
    {
      type: 'SetAttributes' as const,
      attrs: [
        {key: ['name'], value: FIXTURE_DESIGN_INVENTORY_TITLE},
        {
          key: ['summary'],
          value: 'A field guide to content structure, shared patterns, and visual consistency.',
        },
      ],
    },
    ...flattenToOperations(tree),
  ]
  await createDocumentUpdate(serverUrl, account, FIXTURE_DESIGN_INVENTORY_PATH, articleOps)
}

/**
 * Publish two extra collection docs (`design/notes-list`, `design/notes-cards`) that point at
 * the design/notes children with List and Card Query styles, so all three styles can be loaded
 * directly without mutating `design/notes` between runs.
 */
export async function seedCollectionStyleVariants(serverUrl: string, account: TestAccount): Promise<void> {
  for (const [docPath, style] of [['design/notes-list', 'List'] as const, ['design/notes-cards', 'Card'] as const]) {
    const queryOps = [
      {type: 'SetAttributes' as const, attrs: [{key: ['name'], value: `Design notes (${style})`}]},
      {
        type: 'ReplaceBlock' as const,
        block: {
          id: 'notes-query',
          type: 'Query',
          text: '',
          annotations: [],
          link: '',
          query: {
            includes: [{space: FIXTURE_ACCOUNT_ID, path: '/design/notes', mode: 'Children'}],
            sort: [{term: 'UpdateTime', reverse: false}],
          },
          style,
          columnCount: 3,
          banner: false,
        },
      },
      {type: 'MoveBlocks' as const, blocks: ['notes-query'], parent: ''},
    ]
    await createDocumentUpdate(serverUrl, account, docPath, queryOps)
  }
}

/**
 * Publish three comments on design/article (one top-level, one reply, one follow-up) so the
 * discussion panel and the article-comments page have content to render.
 */
export async function seedDesignComments(serverUrl: string, account: TestAccount): Promise<void> {
  const target = `hm://${account.accountId}/design/article`
  const docId = unpackHmId(target)
  if (!docId) throw new Error('Design article URL could not be parsed')
  const client = createSeedClient(serverUrl)
  const resource = await client.request('Resource', docId)
  if (resource.type !== 'document' || !resource.document.version) {
    throw new Error('Design article was not available for comment seeding')
  }
  const signer = createSignerFromKey(account.keyPair)
  const publish = async (text: string, replyTo?: string): Promise<string> => {
    const comment = await createComment(
      {
        content: [
          {block: {id: `comment-${Date.now()}`, type: 'Paragraph', text, annotations: []}, children: []},
        ] as any,
        docId,
        docVersion: resource.document.version,
        blobs: [],
        replyCommentVersion: replyTo,
        rootReplyCommentVersion: replyTo,
      } as any,
      signer,
    )
    const blob = comment.blobs[0]?.data
    if (!blob) throw new Error('Comment has no publishable blob')
    const commentId = await commentRecordIdFromBlob(blob)
    await client.publish(comment)
    return commentId
  }
  const firstCommentId = await publish('A clear visual hierarchy makes this article easy to scan.')
  const firstComment = await client.request('Comment', firstCommentId)
  const firstCommentVersion = firstComment.version || firstComment.id
  if (!firstCommentVersion) throw new Error('First design comment has no version')
  await publish('The light and dark examples are both helpful.', firstCommentVersion)
  await publish('The spacing between sections feels consistent.')
}

export {FIXTURE_ACCOUNT}
