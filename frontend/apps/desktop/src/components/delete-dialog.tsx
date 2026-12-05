import {isToolHostType} from '@seed-hypermedia/client/apps'
import {roleCanWrite, useSelectedAccountCapability} from '@/models/access-control'
import {useListSite} from '@/models/documents'

import {hmId} from '@shm/shared'
import {getDocumentTitle, getMetadataName} from '@shm/shared/content'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'

import {useResource} from '@shm/shared/models/entity'
import {useMountedAgentDeletion} from '@shm/ui/agents/delete-mounted-agent'
import {useAppsPublisher, type AppRef} from '@shm/ui/apps/publish'
import {appResourceKind} from '@shm/ui/apps/tabs'
import {parentDocumentId} from '@seed-hypermedia/client/apps'
import {DeleteDocumentDialog as SharedDeleteDocumentDialog} from '@shm/ui/delete-document-dialog'
import {Spinner} from '@shm/ui/spinner'
import {Text} from '@shm/ui/text'
import {useAppDialog} from '@shm/ui/universal-dialog'
import React from 'react'
import {useDeleteEntities} from '../models/entities'

export function useDeleteDialog() {
  return useAppDialog(DeleteDocumentDialog, {isAlert: true})
}

export function DeleteDocumentDialog({
  input: {id, onSuccess, onMoveChildren},
  onClose,
}: {
  input: {id: UnpackedHypermediaId; onSuccess?: () => void; onMoveChildren?: () => void}
  onClose?: () => void
}) {
  const list = useListSite(id)
  const parentPath = id.path ?? []
  const childDocs =
    list.data?.filter((item) => {
      if (!item.path?.length) return false
      if (parentPath.length === item.path.length) return false
      return parentPath.every((segment, index) => item.path[index] === segment)
    }) || []
  const deleteEntity = useDeleteEntities({})
  const cap = useSelectedAccountCapability(id)
  const doc = useResource(id)
  const parentId = parentDocumentId(id)
  const parent = useResource(parentId)
  const appsPublisher = useAppsPublisher()
  // A mounted agent goes with its document; the app environment call is signed by the same account.
  const agentDeletion = useMountedAgentDeletion(
    id,
    doc.data?.type === 'document' ? doc.data.document.metadata : undefined,
    cap?.accountUid,
  )

  if (doc.isLoading)
    return (
      <div className="flex items-center justify-center">
        <Spinner />
      </div>
    )

  if (doc.isError || doc.data?.type !== 'document')
    return <Text className="text-destructive text-sm">{doc.error ? String(doc.error) : 'Could not load document'}</Text>

  const childDocIds = childDocs.map((item) => hmId(id.uid, {path: item.path}))
  const document = doc.data.document
  const kind = appResourceKind(document.metadata.type)
  // A deleted tool, trigger or page also leaves the list of the app or agent it belongs to.
  const listingApp: AppRef | undefined =
    parentId && parent.data?.type === 'document' && isToolHostType(parent.data.document.metadata.type)
      ? {id: parentId, document: parent.data.document}
      : undefined

  return (
    <SharedDeleteDocumentDialog
      document={{
        key: id.id,
        title: getDocumentTitle(document),
        path: id.path,
      }}
      childDocuments={childDocs.map((item) => ({
        key: item.id.id,
        title: getMetadataName(item.metadata),
        path: item.path,
      }))}
      canDelete={!!cap && roleCanWrite(cap.role)}
      subject={agentDeletion.isAgent ? 'agent' : kind ?? 'document'}
      onConfirm={async () => {
        await agentDeletion.deleteAgent()
        await deleteEntity.mutateAsync({
          ids: [id, ...childDocIds],
          signingAccountUid: cap!.accountUid,
          capabilityId: cap!.capabilityId,
        })
        if (listingApp) await appsPublisher.removeFromApp(listingApp, id)
      }}
      onMoveChildren={onMoveChildren}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  )
}
