import {useUniversalAppContext, useUniversalClient} from '@shm/shared'
import {useTx} from '@shm/shared/translation'
import {Button} from '@shm/ui/button'
import {SizableText} from '@shm/ui/text'
import {cn} from '@shm/ui/utils'
import {Download, Plus} from 'lucide-react'
import {ReactNode} from 'react'
import {AccountFooterActions, useLocalKeyPair} from './auth'
import {ClientOnly} from './client-lazy'
import {createSpacePageUrl, useHasExistingSpace} from './web-create-space-dialog'

// Space footer
export function PageFooter({className, hideDownloadApp}: {className?: string; hideDownloadApp?: boolean}) {
  const tx = useTx()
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
        <ClientOnly>
          <div>
            <AccountFooterActions />
          </div>
        </ClientOnly>
        <div className="ml-auto flex items-center gap-2">
          {hideDownloadApp ? null : (
            <Button size="sm" variant="outline" asChild>
              <a href="/hm/download">
                <Download className="size-3.5" />
                {tx('Download app')}
              </a>
            </Button>
          )}
          <ClientOnly>
            <FooterCreateSpaceButton />
          </ClientOnly>
        </div>
      </div>
    </div>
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
