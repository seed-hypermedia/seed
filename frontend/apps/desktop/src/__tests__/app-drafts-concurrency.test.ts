import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import type {EditorBlock} from '@seed-hypermedia/client/editor-types'
import {createDefaultCollectionQueryBlock} from '@shm/shared/models/document-machine'
import {compareBlocksWithMap} from '@shm/shared/utils/document-changes'
import {mkdtemp, rm, readdir, readFile, writeFile} from 'fs/promises'
import {tmpdir} from 'os'
import {join} from 'path'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'

let directory: string
let drafts: typeof import('../app-drafts')
vi.mock('../app-paths', () => ({
  get userDataPath() {
    return directory
  },
}))
vi.mock('../app-invalidation', () => ({appInvalidateQueries: vi.fn()}))
vi.mock('../grpc-client', () => ({grpcClient: {}}))

beforeEach(async () => {
  vi.resetModules()
  directory = await mkdtemp(join(tmpdir(), 'seed-draft-cas-'))
  drafts = await import('../app-drafts')
  await drafts.initDrafts()
})
afterEach(async () => {
  await rm(directory, {recursive: true, force: true})
})

const initial = {
  id: 'draft12345',
  editUid: 'account',
  editPath: ['parent'],
  metadata: {name: 'Parent'},
  content: [],
  deps: ['v1'],
  visibility: 'DEFAULT' as const,
}

const initialBlocks = [
  createDefaultCollectionQueryBlock('query'),
  {
    id: 'parent',
    type: 'paragraph',
    props: {},
    content: [{type: 'text', text: 'Selected text', styles: {bold: true}}],
    children: [{id: 'child', type: 'paragraph', props: {}, content: [], children: []}],
  },
] satisfies EditorBlock[]

it('publishes an untouched draft saved by an older desktop release in published-block format', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write({...initial, content: initialBlocks})
  const file = join(directory, 'drafts', `${initial.id}.json`)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({...saved, content: editorBlocksToHMBlockNodes(initialBlocks)}))
  await drafts.initDrafts()

  const recovered = await api.get(initial.id)
  expect(recovered?.deps).toEqual(initial.deps)
  expect(compareBlocksWithMap({}, recovered!.content, '').changes).toMatchObject(
    compareBlocksWithMap({}, initialBlocks, '').changes,
  )
})

it('rejects published blocks on new writes without replacing editor content', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write({...initial, content: initialBlocks})
  await expect(
    api.write({...initial, content: editorBlocksToHMBlockNodes(initialBlocks) as unknown as EditorBlock[]}),
  ).rejects.toThrow('editor blocks')
  expect((await api.get(initial.id))?.content).toEqual(initialBlocks)
})

it('creates a browser archive as an editable, account-listed draft with source metadata', async () => {
  const {prepareBrowserArchive} = await import('../app-browser-agent')
  const archive = await prepareBrowserArchive({
    url: 'https://example.com/article',
    title: 'Article',
    metadata: {author: 'Original author'},
    html: '<p>Saved article content.</p>',
  })
  const created = await drafts.createBrowserArchiveDraft(archive, 'account')
  const api = drafts.draftsApi.createCaller({})
  expect(await api.get(created.id)).toMatchObject({
    id: created.id,
    metadata: {name: 'Article', sourceUrl: 'https://example.com/article', sourceAuthor: 'Original author'},
    deps: [],
  })
  expect((await api.listAccount('account')).map((draft) => draft.id)).toContain(created.id)
  expect(JSON.stringify((await api.get(created.id))?.content)).toContain('Saved article content.')
})

it('forgets a draft whose file was removed behind the app, so its document is not left waiting for it', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  expect((await api.listAccount('account')).map((draft) => draft.id)).toEqual([initial.id])
  // The CLI removes the draft's file while the app runs. The app's list still names it.
  for (const file of await readdir(join(directory, 'drafts')))
    if (file.startsWith(initial.id)) await rm(join(directory, 'drafts', file))
  // Asked for it, the app finds no file: there is no draft, and the list stops naming one.
  expect(await api.get(initial.id)).toBeNull()
  expect(await api.listAccount('account')).toEqual([])
  expect(JSON.parse(await readFile(join(directory, 'drafts', 'index.json'), 'utf-8'))).toEqual([])
  // A draft can be written for that document again.
  await api.write({...initial, id: 'draft67890', metadata: {name: 'Again'}})
  expect((await api.get('draft67890'))?.metadata.name).toBe('Again')
})

it('CAS rejects a concurrent edit without losing the new content', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  await api.write({...initial, metadata: {name: 'Unsaved title'}})
  expect(await drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']})).toBe(false)
  expect((await api.get(initial.id))?.metadata.name).toBe('Unsaved title')
})

it('rejects stale autosave after maintenance but allows an intentional later rebase', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  expect(await drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']})).toBe(true)
  await expect(api.write({...initial, metadata: {name: 'Stale'}})).rejects.toThrow('baseline')
  expect((await api.get(initial.id))?.deps).toEqual(['v2'])
  await api.write({...initial, deps: ['v3'], maintenanceRevision: 1})
  await expect(api.write(initial)).rejects.toThrow('baseline')
})

it('serializes two maintenance attempts against the same snapshot', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  const results = await Promise.all([
    drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']}),
    drafts.compareAndSwapDraft(expected, {...expected, deps: ['v3']}),
  ])
  expect(results).toEqual([true, false])
})

it('keeps obsolete baseline protection after restarting the store', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  await drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']})
  await drafts.initDrafts()
  await expect(api.write(initial)).rejects.toThrow('baseline')
})

it('does not resurrect a deleted draft during maintenance', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  await api.delete(initial.id)
  expect(await drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']})).toBe(false)
  expect(await api.get(initial.id)).toBeNull()
})

it('preserves rejected stale autosave content and metadata in history without replacing the corrected draft', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  await drafts.compareAndSwapDraft(expected, {...expected, deps: ['v2']})
  const attempted = {
    ...initial,
    metadata: {name: 'Unsaved title'},
    content: [
      {
        id: 'new-paragraph',
        type: 'paragraph',
        content: [{type: 'text', text: 'Unsaved text', styles: {}}],
        props: {},
        children: [],
      },
    ] satisfies EditorBlock[],
  }
  await expect(api.write(attempted)).rejects.toThrow('baseline')
  const history = join(directory, 'drafts', '.history')
  const names = await readdir(history)
  const rejected = names.filter((name) => name.includes('rejected-baseline'))
  expect(rejected).toHaveLength(1)
  const backup = JSON.parse(await readFile(join(history, rejected[0]!), 'utf-8'))
  expect(backup).toMatchObject({metadata: attempted.metadata, content: attempted.content, deps: ['v1']})
  expect(await api.get(initial.id)).toMatchObject({metadata: initial.metadata, content: [], deps: ['v2']})
})

it('rejects stale content after maintenance even when the published heads did not change', async () => {
  const api = drafts.draftsApi.createCaller({})
  await api.write(initial)
  const expected = (await api.get(initial.id))!
  await drafts.compareAndSwapDraft(expected, {...expected, metadata: {name: 'Corrected'}})
  await expect(api.write({...initial, metadata: {name: 'Stale editor'}})).rejects.toThrow('baseline')
  expect(await api.get(initial.id)).toMatchObject({metadata: {name: 'Corrected'}, maintenanceRevision: 1})
})
