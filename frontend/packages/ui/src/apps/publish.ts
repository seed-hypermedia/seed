import {
  addAppChildOps,
  createDocumentUpdateBlobs,
  removeAppChildOps,
  TOOL_ENTRY_FILE,
} from '@seed-hypermedia/client/apps'
import {resolveCapability} from '@seed-hypermedia/client/capability'
import type {SeedClient} from '@seed-hypermedia/client/client'
import {createDocumentBlobs} from '@seed-hypermedia/client/create-document'
import type {DocumentOperation} from '@seed-hypermedia/client/change'
import {followToDocument} from '@seed-hypermedia/client/document-state'
import {directoryToIpfsBlobs, type CollectedBlob} from '@seed-hypermedia/client/file-to-ipfs'
import {
  hmIdPathToEntityQueryPath,
  type HMDocument,
  type HMSigner,
  type UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {createVersionRef} from '@seed-hypermedia/client/ref'
import {encodeDagCbor} from '@seed-hypermedia/client/signed-blob'
import {hmId, useUniversalAppContext, useUniversalClient} from '@shm/shared'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useStream} from '@shm/shared/use-stream'
import {pathNameify} from '@shm/shared/utils/path'
import {useMemo} from 'react'

/** An app with its current content: what adding or removing a child changes. */
export type AppRef = {id: UnpackedHypermediaId; document: HMDocument}

/** The free path for `name` under `parent`: its slug, or the slug with a number when taken. */
export async function freeChildId(
  client: Pick<ReturnType<typeof useUniversalClient>, 'request'>,
  parent: UnpackedHypermediaId,
  name: string,
): Promise<UnpackedHypermediaId> {
  const slug = pathNameify(name) || 'untitled'
  for (let attempt = 1; attempt < 50; attempt++) {
    const path = [...(parent.path ?? []), attempt === 1 ? slug : `${slug}-${attempt}`]
    const id = hmId(parent.uid, {path})
    const existing = await client.request('Resource', id).catch(() => null)
    if (existing?.type !== 'document') return id
  }
  throw new Error('Choose a different name')
}

/**
 * Publishing for apps and tools, signed by the selected identity. Every write that adds or deletes
 * an app's child also adds or removes its card embed on the app, in the same publish.
 */
export function useAppsPublisher() {
  const client = useUniversalClient()
  const {selectedIdentity, onPushPublished} = useUniversalAppContext()
  const accountUid = useStream(selectedIdentity) ?? null
  return useMemo(() => {
    const signer: HMSigner | null = accountUid && client.getSigner ? client.getSigner(accountUid) : null
    // The universal client's `request` is the SDK client's under a differently written signature.
    const requestClient = client as unknown as Pick<SeedClient, 'request'>

    /**
     * The writer capability `id` needs (undefined in the account's own space) and the blob that carries it.
     * Access is granted to the selected account, which is not always the key that signs: a browser
     * session signs with its own key on the account's behalf, and no grant names that key.
     */
    async function writeAccess(id: UnpackedHypermediaId) {
      if (!signer || !accountUid) throw new Error('Select an account to sign with')
      const capability = await resolveCapability(client, id.uid, accountUid, hmIdPathToEntityQueryPath(id.path))
      if (id.uid !== accountUid && !capability) throw new Error('Your account cannot write here')
      if (!capability) return {capability: undefined, blobs: [] as CollectedBlob[]}
      // Publish the grant beside the change, as the agent mount does, so the receiving node can verify it.
      const {data} = await encodeDagCbor((await client.request('GetCID', {cid: capability})).value)
      return {capability, blobs: [{cid: capability, data}]}
    }

    async function appChildBlobs(app: AppRef, child: UnpackedHypermediaId, change: 'add' | 'remove') {
      const ops =
        change === 'add'
          ? addAppChildOps(app.id, app.document.content, child)
          : removeAppChildOps(app.id, app.document.content, child)
      if (!ops.length) return []
      const access = await writeAccess(app.id)
      const update = await createDocumentUpdateBlobs({
        client: requestClient,
        signer: signer!,
        id: app.id,
        ops,
        capability: access.capability,
      })
      // The daemon found the list already reads this way: nothing to publish.
      if (!update.changed) return []
      return [...access.blobs, ...update.blobs]
    }

    async function publish(blobs: CollectedBlob[], touched: UnpackedHypermediaId[]) {
      await client.publish({blobs})
      for (const id of touched) {
        invalidateQueries([queryKeys.ENTITY, id.id])
        invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, id.uid])
        onPushPublished?.(id)
      }
    }

    return {
      canSign: !!signer,

      /** Creates a document; when `app` is given, the new document joins the app's list. */
      async create(id: UnpackedHypermediaId, ops: DocumentOperation[], app?: AppRef, extraBlobs: CollectedBlob[] = []) {
        if (!signer) throw new Error('Select an account to sign with')
        const existing = await client.request('Resource', id).catch(() => null)
        if (existing?.type === 'document') throw new Error('A document already exists here. Choose another name.')
        const access = await writeAccess(id)
        const created = await createDocumentBlobs(signer, {
          space: id.uid,
          path: hmIdPathToEntityQueryPath(id.path),
          ops,
          capability: access.capability,
        })
        const appBlobs = app ? await appChildBlobs(app, id, 'add') : []
        await publish(
          [
            ...access.blobs,
            ...created.blobs.map((blob) => ({cid: blob.cid!, data: blob.data})),
            ...extraBlobs,
            ...appBlobs,
          ],
          app ? [id, app.id] : [id],
        )
      },

      /** Publishes `ops` (and blobs they reference, such as a code folder) as the document's next version. */
      async update(id: UnpackedHypermediaId, ops: DocumentOperation[], extraBlobs: CollectedBlob[] = []) {
        if (!signer) throw new Error('Select an account to sign with')
        const access = await writeAccess(id)
        const update = await createDocumentUpdateBlobs({
          client: requestClient,
          signer,
          id,
          ops,
          capability: access.capability,
          extraBlobs,
        })
        // A change the document already holds leaves nothing to publish but the extra blobs.
        if (!update.blobs.length) return
        await publish([...access.blobs, ...update.blobs], [id])
      },

      /** Takes `child` off `app`'s list, after the child is deleted. */
      async removeFromApp(app: AppRef, child: UnpackedHypermediaId) {
        const blobs = await appChildBlobs(app, child, 'remove')
        if (blobs.length) await publish(blobs, [app.id])
      },

      /**
       * Puts a copy of the document at `source` directly under `app`, lists it there, and resolves
       * to the copy's id. The copy starts as the version of `source` that was read (the one its id
       * names, or its latest) and is a document of its own from then on: nothing published at
       * `source` later reaches it. It keeps the last segment of the source's path, with a number
       * added when that name is taken.
       */
      async copyInto(app: AppRef, source: UnpackedHypermediaId): Promise<UnpackedHypermediaId> {
        if (!signer) throw new Error('Select an account to sign with')
        const {document} = await followToDocument(requestClient, source)
        const id = await freeChildId(client, app.id, source.path?.at(-1) ?? document.metadata.name ?? '')
        const access = await writeAccess(id)
        const ref = await createVersionRef(
          {
            space: id.uid,
            path: hmIdPathToEntityQueryPath(id.path),
            genesis: document.generationInfo?.genesis ?? document.genesis,
            version: document.version,
            generation: Date.now(),
            capability: access.capability,
          },
          signer,
        )
        const appBlobs = await appChildBlobs(app, id, 'add')
        await publish(
          [...access.blobs, ...ref.blobs.map((blob) => ({cid: blob.cid!, data: blob.data})), ...appBlobs],
          [id, app.id],
        )
        return id
      },

      /** Lists `child` on `app`, for children that exist under the app but are not listed. */
      async addToApp(app: AppRef, child: UnpackedHypermediaId) {
        const blobs = await appChildBlobs(app, child, 'add')
        if (blobs.length) await publish(blobs, [app.id])
      },
    }
  }, [accountUid, client, onPushPublished])
}

/** A tool's code as the UnixFS folder its `code` attribute points at. */
export async function toolCodeFolder(source: string): Promise<{code: string; blobs: CollectedBlob[]}> {
  const folder = await directoryToIpfsBlobs([{path: TOOL_ENTRY_FILE, content: new TextEncoder().encode(source)}])
  return {code: `ipfs://${folder.cid}`, blobs: folder.blobs}
}

/** One metadata attribute change, `null` removing it. */
export function setAttribute(key: string, value: string | null): DocumentOperation {
  return {type: 'SetAttributes', attrs: [{key: [key], value}]}
}
