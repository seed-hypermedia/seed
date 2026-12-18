import {ErrorMessage} from '@/frontend/components/ErrorMessage'
import {Button} from '@/frontend/components/ui/button'
import {Card, CardContent, CardDescription, CardHeader, CardTitle} from '@/frontend/components/ui/card'
import * as navigation from '@/frontend/navigation'
import {getProfileDisplayName} from '@/frontend/profile'
import {useActions, useAppState} from '@/frontend/store'
import * as blobs from '@shm/shared/blobs'
import * as hmauth from '@shm/shared/hmauth'
import {useEffect, useRef} from 'react'
import {useSearchParams} from 'react-router-dom'

/**
 * Consent screen for a site that asks to set the web address of a space.
 * Only the account's own key can sign its Profile, which is where the address lives,
 * so the vault signs it here and returns it to the requesting site.
 */
export function SiteView() {
  const {siteRequest, vaultData, loading, error, profiles, profileLoadStates} = useAppState()
  const actions = useActions()
  const [searchParams] = useSearchParams()

  // Clearing the completed request must not start a competing SPA navigation
  // while the browser is loading the callback at the site.
  const hadRequest = useRef(false)
  if (siteRequest) hadRequest.current = true

  const account = siteRequest
    ? vaultData?.accounts.find(
        (candidate) =>
          blobs.principalToString(blobs.nobleKeyPairFromSeed(candidate.seed).principal) === siteRequest.account,
      )
    : undefined

  useEffect(() => {
    if (account && siteRequest) actions.ensureProfileLoaded(siteRequest.account)
  }, [account, siteRequest, actions])

  if (!siteRequest && !searchParams.has(hmauth.PARAM_ACCOUNT)) {
    return hadRequest.current ? null : <navigation.HashNavigate to="/" replace />
  }

  // URL has params but store hasn't synced yet — wait for the effect, or show why it failed.
  if (!siteRequest) {
    return error ? <ErrorMessage message={error} /> : null
  }

  const requester = new URL(siteRequest.redirectUri).origin
  const profile = profiles[siteRequest.account]
  const spaceName = getProfileDisplayName(profile, profileLoadStates[siteRequest.account])
  const site = new URL(siteRequest.siteUrl)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-left text-xl">Set your web address</CardTitle>
        <CardDescription className="text-left">
          {!vaultData ? null : !account ? (
            <>This space belongs to an account that is not in your vault.</>
          ) : (
            <>
              People who visit <span className="text-foreground font-medium">{spaceName}</span> will be sent to{' '}
              <span className="text-foreground font-medium wrap-anywhere">{site.origin}</span>.
              <span className="text-foreground mt-3 block">
                The server at <strong className="wrap-anywhere">{site.host}</strong> will be able to read all private
                documents in this space. Only continue if you trust this server.
              </span>
            </>
          )}
          {/* The request comes from this site; show its real origin. */}
          <span className="text-muted-foreground mt-3 block text-xs break-all">Requested by {requester}</span>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <ErrorMessage message={error} />

        <div className="flex flex-col gap-2">
          <Button className="w-full" loading={loading} disabled={!account} onClick={actions.completeSiteRequest}>
            Set web address
          </Button>
          <Button variant="ghost" className="w-full" disabled={loading} onClick={actions.cancelSiteRequest}>
            Cancel
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
