import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {ArrowRight, Lock} from 'lucide-react'
import {ReactNode} from 'react'
import {Button} from './button'
import {Spinner} from './spinner'
import {SizableText} from './text'

/**
 * Generic message box for page-level states (loading, errors, not found, etc.)
 * Used by document, feed, and directory pages.
 */
export function PageMessageBox({
  title,
  message,
  children,
  spinner,
  searching,
}: {
  title: string
  message: string
  children?: ReactNode
  spinner?: boolean
  searching?: boolean
}) {
  return (
    <div className="flex h-full w-full flex-col">
      <div className="mx-auto px-8 py-10">
        <div className="border-border bg-background relative flex w-full max-w-lg flex-none flex-col gap-4 rounded-lg border p-6 shadow-lg dark:bg-black">
          {searching ? (
            <Spinner
              className="fill-link absolute top-6 right-6 size-4"
              role="status"
              aria-label="Searching the network"
            />
          ) : null}
          {spinner ? (
            <div className="flex items-center justify-start">
              <Spinner className="fill-link size-6" />
            </div>
          ) : null}
          <SizableText size="2xl" weight="bold">
            {title}
          </SizableText>

          <SizableText asChild className="text-muted-foreground">
            <p>{message}</p>
          </SizableText>
          {children}
        </div>
      </div>
    </div>
  )
}

/**
 * Shown when a document has been redirected to a new location.
 */
export function PageRedirected({
  redirectTarget,
  onNavigate,
}: {
  docId?: UnpackedHypermediaId
  redirectTarget: UnpackedHypermediaId
  onNavigate: (target: UnpackedHypermediaId) => void
}) {
  return (
    <PageMessageBox title="Redirected" message="This document has been redirected to a new location.">
      <Button
        variant="ghost"
        onClick={() => {
          onNavigate(redirectTarget)
        }}
      >
        <ArrowRight className="size-4" />
        Go to New Location
      </Button>
    </PageMessageBox>
  )
}

/**
 * Shown when discovering/loading a document or profile from the network.
 */
export function PageDiscovery({entityType = 'document'}: {entityType?: 'document' | 'profile'}) {
  const labels = {
    document: {
      title: 'Looking for this document…',
      message: 'This document is not on your node yet. Now finding a peer who can provide it.',
    },
    profile: {
      title: 'Looking for this profile…',
      message: 'This profile is not on your node yet. Now finding a peer who can provide it.',
    },
  }
  const {title, message} = labels[entityType]
  return <PageMessageBox title={title} spinner message={message} />
}

/**
 * Shown when a document or profile is not found.
 */
export function PageNotFound({
  entityType = 'document',
  searching = false,
}: {
  entityType?: 'document' | 'profile'
  searching?: boolean
}) {
  const labels = {
    document: {title: 'Document Not Found', message: 'This document could not be found on the network.'},
    profile: {title: 'Profile Not Found', message: 'This profile could not be found on the network.'},
  }
  const {title, message} = labels[entityType]
  return <PageMessageBox title={title} message={message} searching={searching} />
}

/**
 * Shown when a document or comment has been deleted (tombstone).
 */
export function PageDeleted({entityType = 'document'}: {entityType?: 'document' | 'comment'}) {
  const labels = {
    document: {title: 'Document Deleted', message: 'This document has been deleted by its owner.'},
    comment: {title: 'Comment Deleted', message: 'This comment has been deleted by its author.'},
  }
  const {title, message} = labels[entityType]
  return <PageMessageBox title={title} message={message} />
}

/**
 * Shown when a document is private and the current user doesn't have access.
 */
/** Shown for a private space the viewer can't read. */
export function PagePrivateSpace() {
  return (
    <PageMessageBox
      title="This space is private"
      message="You don't have access to this space. Ask the owner to invite you."
    >
      <div className="bg-muted flex size-16 items-center justify-center rounded-full">
        <Lock className="size-6" />
      </div>
    </PageMessageBox>
  )
}

export function PagePrivate() {
  return (
    <PageMessageBox title="Private Document" message="This document is private. You don't have permission to view it.">
      <div className="text-muted-foreground flex items-center gap-2">
        <Lock className="size-4" />
        <SizableText size="sm">Contact the document owner to request access.</SizableText>
      </div>
    </PageMessageBox>
  )
}
