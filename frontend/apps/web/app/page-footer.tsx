import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {createOSProtocolUrl, routeToHmUrl, useUniversalAppContext, useUniversalClient} from '@shm/shared'
import {useTx} from '@shm/shared/translation'
import {useNavRouteOrNull} from '@shm/shared/utils/navigation'
import {Button} from '@shm/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@shm/ui/components/dialog'
import {SizableText} from '@shm/ui/text'
import {cn} from '@shm/ui/utils'
import {ExternalLink, Plus} from 'lucide-react'
import {ReactNode, useState} from 'react'
import {AccountFooterActions, useLocalKeyPair} from './auth'
import {ClientOnly} from './client-lazy'
import {createSpacePageUrl, useHasExistingSpace} from './web-create-space-dialog'

/** The footer of web pages: Powered by, account actions, Open App, and Create space. */
export function PageFooter({id, className}: {id?: UnpackedHypermediaId | null; className?: string}) {
  const tx = useTx()
  const route = useNavRouteOrNull()
  // Open the desktop app on the same screen the web page is showing: the
  // route carries the view term, open panel, reply target and pinned version
  // that a bare document id drops.
  const openAppUrl = (route && routeToHmUrl(route)) || (id ? createOSProtocolUrl(id) : null)
  return (
    <div data-page-footer="true" className={cn('border-border border-t px-3 py-2 sm:px-4 sm:py-2', className)}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SizableText size="xs" className="text-muted-foreground">
          {tx(
            'powered_by',
            ({seedLink}: {seedLink: ReactNode}) => (
              <>Powered by {seedLink}</>
            ),
            {
              seedLink: (
                <a className="text-xs" href="https://seed.hyper.media" target="_blank">
                  Seed Hypermedia
                </a>
              ),
            },
          )}
        </SizableText>
        {/* The wrapper renders on the server too, so the footer keeps its layout until the account actions load. */}
        <div>
          <ClientOnly>
            <AccountFooterActions />
          </ClientOnly>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {openAppUrl ? <OpenAppButton url={openAppUrl} /> : null}
          <ClientOnly>
            <FooterCreateSpaceButton />
          </ClientOnly>
        </div>
      </div>
    </div>
  )
}

const DOWNLOAD_URL = 'https://seed.hyper.media/hm/download'

/**
 * A web page cannot tell whether the desktop app is installed, so the link
 * hands the hm:// URL to the browser and the dialog covers the case where
 * nothing answers it. The link stays a plain anchor: the browser launches the
 * app from the click itself, and it still works before hydration.
 */
function OpenAppButton({url}: {url: string}) {
  const tx = useTx()
  const [isOpen, setIsOpen] = useState(false)
  return (
    <>
      <Button className="hidden sm:flex" size="sm" variant="outline" asChild>
        <a href={url} onClick={() => setIsOpen(true)}>
          <ExternalLink className="size-3" />
          {tx('Open App')}
        </a>
      </Button>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="w-full max-w-md" data-open-app-dialog="true">
          <DialogHeader>
            <DialogTitle>{tx('Opening Seed…')}</DialogTitle>
            <DialogDescription>
              {tx(
                'open_app_dialog_description',
                'If your browser asks, allow it to open Seed. If nothing happens, you may not have the app installed yet.',
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" asChild>
              <a href={url}>{tx('Try Again')}</a>
            </Button>
            <Button variant="default" asChild>
              <a href={DOWNLOAD_URL} target="_blank" rel="noreferrer">
                {tx('Download the App')}
              </a>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

// Shown to visitors and to signed-in accounts that have no space yet.
function FooterCreateSpaceButton() {
  const tx = useTx()
  const {isGateway} = useUniversalAppContext()
  const keyPair = useLocalKeyPair()
  const accountUid = keyPair?.delegatedAccountUid ?? keyPair?.id ?? null
  const existingSpace = useHasExistingSpace(accountUid, useUniversalClient())
  if (accountUid && (existingSpace.isLoading || existingSpace.data?.exists)) return null
  return (
    <Button size="sm" variant="default" asChild>
      <a href={createSpacePageUrl(!!isGateway)}>
        <Plus className="size-3.5" />
        {tx('Create space')}
      </a>
    </Button>
  )
}
