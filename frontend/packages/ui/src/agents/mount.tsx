import {loadProfile} from '@seed-hypermedia/client/profile'
import {encode, principalToString} from '@seed-hypermedia/client/blobs'
import {createDocumentBlobs} from '@seed-hypermedia/client'
import {isMountableAgentServerUrl, type CreateAgent} from '@seed-hypermedia/apps-protocol'
import {encodeDagCbor} from '@seed-hypermedia/client/signed-blob'
import type {HMBlockNode, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {replaceContentOps} from '@seed-hypermedia/client/apps'
import {hmId, useUniversalClient, useUniversalAppContext} from '@shm/shared'
import {useResources} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {canUseDocumentDestination} from '@shm/shared/utils/document-actions'
import {pathNameify} from '@shm/shared/utils/path'
import {useQuery} from '@tanstack/react-query'
import {base58btc} from 'multiformats/bases/base58'
import {useRef, useState} from 'react'
import {Button} from '../button'
import {DocumentDestinationDialog, type DocumentDestinationSubmitInput} from '../document-destination-dialog'

type PrivateGrant = (to: UnpackedHypermediaId, name: string) => Promise<{cid: string; data: Uint8Array}>

/** A document published for an agent mount, retained across retries so a retry reuses the same signed blobs. */
export type PreparedAgentMount = {id: string; blobs: {cid: string; data: Uint8Array}[]}

/**
 * Both creation paths check the current space before publishing. A grant for a
 * private space covers the mount. A private parent in a public space is different:
 * a new child would be public even though its parent is private.
 */
export async function checkAgentMountDestination(
  client: ReturnType<typeof useUniversalClient>,
  parent: UnpackedHypermediaId,
  isLocalEnvironment: boolean,
) {
  const account = await client.request('StrictAccount', parent.uid)
  if (account.type !== 'account') throw new Error('Unable to check the space’s privacy. Try again.')
  if (account.isPrivate || isLocalEnvironment) return account
  const destination = await client.request('Resource', hmId(parent.uid, {path: parent.path}))
  if (destination.type === 'document' && destination.document.visibility === 'PRIVATE') {
    throw new Error(
      'A hosted agent would have a public document here. Choose the Local app environment in Seed Desktop, or choose a public location.',
    )
  }
  if (destination.type === 'error') {
    throw new Error('Could not check access to this location. Check your access and try again.')
  }
  return account
}

/**
 * Signs the agent mount document at `to` without publishing it: a document whose `type` and
 * `agentServerUrl` attributes name the mount and whose body is the agent's instructions (its system
 * prompt), plus the writer capability when `to` is outside the signer's own space. Throws when the location is taken or the signer cannot write there.
 */
export async function prepareAgentMount({
  client,
  space,
  accountUid,
  serverUrl,
  to,
  name,
  content,
  privateGrant,
}: {
  client: ReturnType<typeof useUniversalClient>
  space: Awaited<ReturnType<typeof checkAgentMountDestination>>
  accountUid: string
  serverUrl: string
  to: UnpackedHypermediaId
  name: string
  /** The agent's instructions: its document is its system prompt (by default, an embed of the Agent Guide). */
  content?: HMBlockNode[]
  privateGrant: PrivateGrant
}): Promise<PreparedAgentMount> {
  if (!isMountableAgentServerUrl(serverUrl))
    throw new Error('Use an HTTP or HTTPS app environment address without credentials')
  if (!client.getSigner) throw new Error('Signing is unavailable')
  const existing = await client.request('Resource', to)
  if (!canUseDocumentDestination(existing)) throw new Error('A document already exists here. Choose a different path.')
  const signer = client.getSigner(accountUid)
  const signerUid = base58btc.encode(new Uint8Array(await signer.getPublicKey()))
  const path = '/' + to.path!.join('/')
  const grants = to.uid === signerUid ? [] : (await client.request('ListCapabilities', {targetId: to})).capabilities
  const capability = grants.find((cap) => cap.delegate === signerUid && (cap.role === 'WRITER' || cap.role === 'AGENT'))
    ?.id
  if (to.uid !== signerUid && !capability) throw new Error('Your signing identity needs write access to this location')
  const document = await createDocumentBlobs(signer, {
    space: to.uid,
    path,
    capability,
    ops: [
      {
        type: 'SetAttributes',
        attrs: [
          {key: ['name'], value: name},
          {key: ['type'], value: 'hm://hyper.media/agent'},
          {key: ['agentServerUrl'], value: serverUrl},
        ],
      },
      ...(content?.length ? replaceContentOps([], content) : []),
    ],
  })
  const blobs = document.blobs.map((blob) => ({...blob, cid: blob.cid!}))
  if (capability) {
    const {data} = await encodeDagCbor((await client.request('GetCID', {cid: capability})).value)
    // Preserve the grant's hash algorithm; the receiving node verifies its CID and signature.
    blobs.unshift({cid: capability, data})
  }
  if (space.isPrivate) {
    // Membership must come from the actual owner key. Acting for that account is not membership.
    if (signerUid !== to.uid || accountUid !== to.uid)
      throw new Error('Use the private space owner’s key to give this agent access.')
    const profile = await loadProfile(client, to.uid)
    if (!space.profileVersion || !profile?.private || principalToString(profile.signer) !== to.uid)
      throw new Error('Unable to load the signed private space profile. Try again.')
    const {data} = encode(profile)
    // The hosted node may never have seen this space. Install privacy and membership in the
    // same StoreBlobs transaction as the mount, before the first authenticated read.
    blobs.unshift({cid: space.profileVersion, data}, await privateGrant(to, name))
  }
  return {id: to.id, blobs}
}

/**
 * Finds a free child path under `parent` for an agent named `name`: its slug, or the slug with a
 * numeric suffix when that document already exists.
 */
export async function findFreeAgentMountPath(
  client: ReturnType<typeof useUniversalClient>,
  parent: UnpackedHypermediaId,
  name: string,
): Promise<UnpackedHypermediaId> {
  const slug = pathNameify(name) || 'agent'
  for (let attempt = 1; attempt <= 50; attempt++) {
    const id = hmId(parent.uid, {path: [...(parent.path || []), attempt === 1 ? slug : `${slug}-${attempt}`]})
    if (canUseDocumentDestination(await client.request('Resource', id))) return id
  }
  throw new Error(`Too many documents named "${slug}" already exist here. Choose another name.`)
}

/** Chooses and publishes a document before creating an agent at that location. */
export function AgentMountDestination({
  accountUid,
  serverUrl,
  isLocalEnvironment,
  name,
  content,
  privateGrant,
  onClose,
  onSubmit,
  onSuccess,
}: {
  accountUid: string
  serverUrl: string
  isLocalEnvironment: boolean
  name: string
  /** The document's starting body: the agent's instructions. */
  content?: HMBlockNode[]
  privateGrant: PrivateGrant
  onClose: () => void
  onSubmit: (destination: DocumentDestinationSubmitInput, mount: NonNullable<CreateAgent['mount']>) => Promise<void>
  onSuccess: (destination: DocumentDestinationSubmitInput) => void
}) {
  const client = useUniversalClient()
  const {onPushPublished} = useUniversalAppContext()
  const [resumableDestination, setResumableDestination] = useState<string>()
  const prepared = useRef<PreparedAgentMount | null>(null)
  const locations = useQuery({
    queryKey: ['agent-mount-locations', accountUid],
    queryFn: async () => {
      if (!client.listWritableLocations) throw new Error('Writable locations are unavailable')
      if (!client.getSigner) throw new Error('Signing is unavailable')
      const signer = client.getSigner(accountUid)
      const signerUid = base58btc.encode(new Uint8Array(await signer.getPublicKey()))
      const roots = await client.listWritableLocations(signerUid)
      return roots.filter((root, index) => roots.findIndex((other) => other.id === root.id) === index)
    },
  })
  const resources = useResources(locations.data || [])
  async function mount(destination: DocumentDestinationSubmitInput) {
    const {to, name: documentName} = destination
    if (prepared.current?.id !== to.id) {
      const parent = hmId(to.uid, {path: to.path?.slice(0, -1)})
      const space = await checkAgentMountDestination(client, parent, isLocalEnvironment)
      prepared.current = await prepareAgentMount({
        client,
        space,
        accountUid,
        serverUrl,
        to,
        name: documentName || name,
        content,
        privateGrant,
      })
    }
    // Publish to the user's node and the agent's node. Retain the exact signed blobs for retries.
    await client.publish({blobs: prepared.current.blobs})
    setResumableDestination(to.id)
    invalidateQueries([queryKeys.ENTITY, to.id])
    invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, to.uid])
    onPushPublished?.(to)
    await onSubmit(destination, {documentId: to.id, blobs: prepared.current.blobs})
  }
  if (locations.isError)
    return (
      <p role="alert">
        Could not load writable locations.{' '}
        <Button variant="ghost" onClick={() => locations.refetch()}>
          Retry
        </Button>
      </p>
    )
  return (
    <DocumentDestinationDialog
      input={{id: hmId(accountUid), mode: 'create-agent', mountName: name}}
      onClose={onClose}
      selectedAccountUid={accountUid}
      enabledModes={['create-agent']}
      resumableDestination={resumableDestination}
      writableDocuments={(locations.data || []).map((id, index) => ({
        id,
        accountsWithWrite: [accountUid],
        document: resources[index]?.data?.type === 'document' ? resources[index]!.data!.document : null,
      }))}
      onSubmit={mount}
      onSuccess={onSuccess}
    />
  )
}
