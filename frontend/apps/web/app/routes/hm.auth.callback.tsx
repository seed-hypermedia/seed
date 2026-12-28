import {json} from '@remix-run/node'
import {requireSignInEnabled} from '@/require-sign-in.server'
import {safeNextPath, SIGN_IN_PATH} from '@/require-sign-in'
import {keyPairStore} from '@/auth'
import * as authSession from '@/auth-session'
import {
  AUTH_STATE_DELEGATION_RETURN_URL,
  AUTH_STATE_DELEGATION_VAULT_URL,
  AUTH_STATE_SESSION_ALIAS,
  deleteAuthState,
  getAuthState,
  setAuthState,
  writeLocalKeys,
} from '@/local-db'
import {queryAPI} from '@/models'
import {saveWebDomainReturn, setWebDomainRequest, takeWebDomainReturn} from '@/models/domain-publishing'
import {getSiteMembershipStatus, processPendingIntent, type SiteMembershipStatus} from '@/pending-intent'
import {ensureDaemonAuth, webUniversalClient} from '@/universal-client'
import {useLoaderData, useNavigate} from '@remix-run/react'
import {createSeedClient} from '@seed-hypermedia/client'
import {useUniversalAppContext} from '@shm/shared'
import * as blobs from '@shm/shared/blobs'
import {WEB_IDENTITY_ORIGIN} from '@shm/shared/constants'
import {Button} from '@shm/ui/button'
import {SignInLoading, Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {XCircle} from 'lucide-react'
import {useEffect, useState} from 'react'

const inFlightAuthCallbacks = new Map<string, Promise<void>>()
const completedAuthCallbacks = new Set<string>()

/** Exposes only the deployment mode needed to preserve the public callback UI. */
export function loader() {
  return json({requireSignIn: requireSignInEnabled()})
}

export default function AuthCallbackRoute() {
  const {requireSignIn} = useLoaderData<typeof loader>()
  const [error, setError] = useState<string | null>(null)
  const navigate = useNavigate()
  const {origin, originHomeId} = useUniversalAppContext()

  useEffect(() => {
    const callbackUrl = new URL(window.location.href)
    callbackUrl.hash = ''
    const callbackKey = callbackUrl.toString()
    if (completedAuthCallbacks.has(callbackKey) || inFlightAuthCallbacks.has(callbackKey)) {
      console.log('[auth-callback] Skipping duplicate callback handling')
      return
    }

    async function handleAuth() {
      const vaultUrl = (await getAuthState(AUTH_STATE_DELEGATION_VAULT_URL)) || `${origin}/vault/delegate`
      const returnUrl = (await getAuthState(AUTH_STATE_DELEGATION_RETURN_URL)) || '/'

      try {
        const result = await authSession.handleCallback({vaultUrl})
        if (!result) {
          await saveWebDomainReturn()
          setError('No authentication data received.')
          return
        }

        // handleCallback already verified signatures, coherence, and built EncodedBlobs.

        let hadExistingAccountAtOrigin = false
        queryAPI<{type?: string}>(`/api/Account?id=${encodeURIComponent(result.accountPrincipal)}`)
          .then((accountResult) => {
            hadExistingAccountAtOrigin = accountResult?.type === 'account'
          })
          .catch(() => {})
        let membershipStatus = null as SiteMembershipStatus | null
        if (originHomeId?.uid) {
          getSiteMembershipStatus(originHomeId.uid, result.accountPrincipal)
            .then((status) => {
              membershipStatus = status
            })
            .catch(() => {})
        }

        // Build the session Signer for creating reverse blobs.
        const sessionSigner = new blobs.WebCryptoKeyPair(result.session.keyPair, result.session.publicKeyRaw)

        const accountPrincipal = blobs.principalFromString(result.accountPrincipal)
        const ts = Date.now()

        // Reverse Capability: session key delegates to vault account.
        const reverseCap = await blobs.createCapability(sessionSigner, accountPrincipal, 'AGENT', ts)

        // Document activity names the signing key. Its own alias lets readers resolve the vault profile.
        const sessionAlias = await blobs.createProfileAlias(sessionSigner, accountPrincipal, ts)
        const publishBlobs = [
          {cid: result.capability.cid.toString(), data: result.capability.data},
          {cid: reverseCap.cid.toString(), data: reverseCap.data},
          {cid: sessionAlias.cid.toString(), data: sessionAlias.data},
        ]

        if (result.profile) {
          publishBlobs.push({cid: result.profile.cid.toString(), data: result.profile.data})
        }

        console.log('[auth-callback] Publishing delegation blobs via client.publish', {
          blobCids: publishBlobs.map((b) => b.cid),
          account: result.accountPrincipal,
        })

        // Identity origin failure is non-fatal, so it doesn't hold the redirect.
        if (WEB_IDENTITY_ORIGIN && WEB_IDENTITY_ORIGIN !== origin) {
          createSeedClient(WEB_IDENTITY_ORIGIN)
            .publish({blobs: publishBlobs})
            .then((res) => {
              console.log('[auth-callback] Published delegation blobs to identity origin', res)
            })
            .catch((e) => {
              console.warn('Identity origin save failed, continuing anyway', e)
            })
        }

        // Current origin must succeed before the session counts as secured.
        const res = await webUniversalClient.publish({blobs: publishBlobs})
        console.log('[auth-callback] Published delegation blobs to current origin', res)

        // Store the session key pair as the active local keys with delegation info.
        await setAuthState(AUTH_STATE_SESSION_ALIAS, result.session.principal)
        await writeLocalKeys(sessionSigner.keyPair, {
          delegatedAccountUid: result.accountPrincipal,
          capabilityCid: result.capability.cid.toString(),
          // Kept locally so delegated signing (e.g. app environments) can prove the delegation
          // without refetching the published blob.
          capabilityBlob: result.capability.data,
          vaultUrl,
          notifyServerUrl: result.notifyServerUrl,
          emailPrevalidation: result.emailPrevalidation,
        })
        keyPairStore.set({
          ...sessionSigner.keyPair,
          id: result.session.principal,
          delegatedAccountUid: result.accountPrincipal,
          capabilityCid: result.capability.cid.toString(),
          vaultUrl,
          notifyServerUrl: result.notifyServerUrl,
          emailPrevalidation: result.emailPrevalidation,
        })

        // Wait for the site cookie before loading any protected destination.
        await ensureDaemonAuth()

        // Cleanup delegation markers.
        await deleteAuthState(AUTH_STATE_DELEGATION_VAULT_URL)
        await deleteAuthState(AUTH_STATE_DELEGATION_RETURN_URL)

        const hostingReturn = await takeWebDomainReturn(result.accountPrincipal)
        const intentResult = await processPendingIntent(originHomeId)

        let targetUrl = returnUrl
        let successVariant: 'comment' | 'join' | 'login' | 'welcome-back' | 'publish-draft' | 'space-exists' | null =
          'login'
        let existingSpaceUrl: string | null = null
        let existingSpaceDraftId: string | null = null

        if (intentResult.type === 'comment') {
          targetUrl = intentResult.commentUrl
          successVariant = 'comment'
        } else if (intentResult.type === 'publish-draft') {
          targetUrl = intentResult.spaceUrl
          successVariant = 'publish-draft'
        } else if (intentResult.type === 'publish-draft-failed') {
          targetUrl = intentResult.retryUrl
          successVariant = null
        } else if (intentResult.type === 'publish-draft-existing-space') {
          successVariant = 'space-exists'
          existingSpaceUrl = intentResult.spaceUrl
          existingSpaceDraftId = intentResult.draftId
        } else if (intentResult.type === 'join') {
          successVariant = intentResult.joinStatus === 'joined' ? 'join' : 'welcome-back'
        } else {
          // Read whichever toast lookups have settled. An unknown membership
          // counts as not a member, which keeps the default login wording.
          const isReturning =
            hadExistingAccountAtOrigin || (membershipStatus !== null && membershipStatus !== 'not-member')
          successVariant = isReturning ? 'welcome-back' : 'login'
        }

        let nextUrl = new URL(targetUrl, window.location.origin)
        // Also finish requests started before direct enterprise return URLs were introduced.
        if (requireSignIn && !hostingReturn && intentResult.type === 'none' && nextUrl.pathname === SIGN_IN_PATH) {
          nextUrl = new URL(safeNextPath(nextUrl.searchParams.get('next')), window.location.origin)
        }
        if (hostingReturn) {
          setWebDomainRequest(hostingReturn)
          successVariant = null
        }
        if (successVariant) nextUrl.searchParams.set('vault_success', successVariant)
        if (existingSpaceUrl) nextUrl.searchParams.set('vault_space_url', existingSpaceUrl)
        if (existingSpaceDraftId) nextUrl.searchParams.set('vault_draft_id', existingSpaceDraftId)
        const destination = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
        if (hostingReturn || intentResult.type !== 'none') {
          // Pending workflows can carry dialogs, optimistic results, or publication prompts in memory.
          navigate(destination, {
            replace: true,
            state: intentResult.type === 'comment' ? {submittedComment: intentResult.comment} : undefined,
          })
        } else {
          // Ordinary sign-in starts with the persisted identity and a fresh query cache.
          // A client transition can retain the signed-out header/account queries.
          window.location.replace(destination)
        }
      } catch (err) {
        await saveWebDomainReturn()
        const message = err instanceof Error ? err.message : String(err)
        console.error('[auth-callback] Sign-in failed', err)
        setError(message)
        authSession.clearSession(vaultUrl).catch(console.error)
        deleteAuthState(AUTH_STATE_DELEGATION_VAULT_URL).catch(console.error)
        deleteAuthState(AUTH_STATE_DELEGATION_RETURN_URL).catch(console.error)
      }
    }

    const authPromise = handleAuth().finally(() => {
      inFlightAuthCallbacks.delete(callbackKey)
      completedAuthCallbacks.add(callbackKey)
    })
    inFlightAuthCallbacks.set(callbackKey, authPromise)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin, navigate, requireSignIn])

  if (requireSignIn && !error) return <SignInLoading />

  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4">
      {error ? (
        <div className="bg-card text-card-foreground flex w-full max-w-sm flex-col items-center gap-6 rounded-xl border p-8 shadow-sm">
          <div className="flex size-12 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/30">
            <XCircle className="size-6 text-red-600 dark:text-red-400" />
          </div>
          <div className="flex flex-col gap-2 text-center">
            <SizableText size="lg" weight="bold">
              We couldn't sign you in
            </SizableText>
            <SizableText color="muted" size="sm">
              Your sign-in may have expired or been started in a different browser or tab. Please try signing in again
              from the space.
            </SizableText>
          </div>
          <div className="flex w-full flex-col gap-2">
            <Button variant="ghost" onClick={() => navigate('/', {replace: true})} className="w-full">
              Return Home
            </Button>
            <Button variant="outline" onClick={() => window.location.reload()} className="w-full">
              Try Again
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4 text-center">
          <Spinner />
          <div className="flex flex-col gap-1">
            <SizableText weight="bold">Signing you in…</SizableText>
            <SizableText color="muted" size="sm">
              This only takes a moment. Please don't close this tab.
            </SizableText>
          </div>
        </div>
      )}
    </div>
  )
}
