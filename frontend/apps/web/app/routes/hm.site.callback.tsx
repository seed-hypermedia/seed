import {setWebDomainRequest} from '@/models/domain-publishing'
import {completeSiteRequest} from '@/models/site'
import {useNavigate} from '@remix-run/react'
import {Button} from '@shm/ui/button'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {XCircle} from 'lucide-react'
import {useEffect, useRef, useState} from 'react'

/** Where the vault returns the Profile that names the site of a space, signed by the space's own key. */
export default function SiteCallbackRoute() {
  const [error, setError] = useState<string | null>(null)
  const handled = useRef<string | null>(null)
  const navigate = useNavigate()

  useEffect(() => {
    const href = window.location.href
    // A request is consumed once; React may run this effect twice.
    if (handled.current === href) return
    handled.current = href
    completeSiteRequest(href)
      .then(({returnUrl, hosting, siteUrl}) => {
        if (siteUrl === null) toast('The web address was not changed.')
        else toast.success('Published the signed profile')
        setWebDomainRequest(hosting)
        // A client transition keeps the reopened hosting dialog, which lives in memory.
        navigate(returnUrl, {replace: true})
      })
      .catch((cause) => {
        console.error('[site-callback] Web address change failed', cause)
        setError(cause instanceof Error ? cause.message : String(cause))
      })
  }, [navigate])

  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4">
      {error ? (
        <div className="bg-card text-card-foreground flex w-full max-w-sm flex-col items-center gap-6 rounded-xl border p-8 shadow-sm">
          <div className="flex size-12 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/30">
            <XCircle className="size-6 text-red-600 dark:text-red-400" />
          </div>
          <div className="flex flex-col gap-2 text-center">
            <SizableText size="lg" weight="bold">
              We couldn't update the web address
            </SizableText>
            <SizableText color="muted" size="sm" role="alert">
              {error}
            </SizableText>
          </div>
          <Button variant="ghost" onClick={() => navigate('/', {replace: true})} className="w-full">
            Return Home
          </Button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4 text-center">
          <Spinner />
          <SizableText weight="bold">Updating the web address…</SizableText>
        </div>
      )}
    </div>
  )
}
