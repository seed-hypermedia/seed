import {SignInLoading} from '@shm/ui/spinner'
import {useEffect, useRef, type FormEvent} from 'react'
import {createBrowserRouter, Outlet, useLocation} from 'react-router-dom'
import {Divider} from './components/Divider'
import {ErrorMessage} from './components/ErrorMessage'
import {Header} from './components/Header'
import {PasswordInput} from './components/PasswordInput'
import {Button} from './components/ui/button'
import {Card, CardContent, CardDescription, CardHeader, CardTitle} from './components/ui/card'
import * as navigation from './navigation'
import {
  consumeSiteSignInReturn,
  getPendingFlowPath,
  markSiteSignInReturn,
  siteInviteSignInUrl,
  useActions,
  useAppState,
  VAULT_BASENAME,
} from './store'
import {AccountSettingsView} from './views/AccountSettingsView'
import {ChooseAuthView} from './views/ChooseAuthView'
import {ConnectSuccessView} from './views/ConnectSuccessView'
import {ConnectView} from './views/ConnectView'
import {CreateProfileView} from './views/CreateProfileView'
import {DelegateView} from './views/DelegateView'
import {EnterRecoveryWordsView} from './views/EnterRecoveryWordsView'
import {IdentityRecoveredView} from './views/IdentityRecoveredView'
import {IdentitySecuredView} from './views/IdentitySecuredView'
import {InvitedView} from './views/InvitedView'
import {LoginView} from './views/LoginView'
import {NoRecoveryWordsView} from './views/NoRecoveryWordsView'
import {PasswordSignInView} from './views/PasswordSignInView'
import {PreLoginView} from './views/PreLoginView'
import {SaveRecoveryWordsView} from './views/SaveRecoveryWordsView'
import {SetPasswordView} from './views/SetPasswordView'
import {SiteView} from './views/SiteView'
import {VerifyPendingView} from './views/VerifyPendingView'

/**
 * Redirects to `/` if the user is authenticated and vault keys are available.
 * Wrap auth routes that should not be visible when fully unlocked.
 */
function RedirectIfUnlocked() {
  const {session, decryptedDEK, delegationRequest, siteRequest, vaultConnectionRequest, returnToPath} = useAppState()
  const actions = useActions()
  const unlocked = !!(session?.authenticated && decryptedDEK)

  // Freeze the redirect target on the first unlocked render. The effect below
  // clears returnToPath while <HashNavigate> may still be mounted (store
  // updates notify asynchronously), and a mutable target would make the
  // Navigate re-fire toward '/' and lose the recorded return path.
  const targetRef = useRef<string | null>(null)
  if (!unlocked) {
    targetRef.current = null
  } else if (targetRef.current === null) {
    targetRef.current = getPendingFlowPath({delegationRequest, siteRequest, vaultConnectionRequest, returnToPath})
  }

  // The redirect consumes the recorded return path — clear it so it cannot
  // cause a stray redirect later in the session.
  useEffect(() => {
    if (unlocked && returnToPath) actions.setReturnToPath('')
  }, [unlocked, returnToPath, actions])

  if (unlocked && targetRef.current !== null) {
    return <navigation.HashNavigate to={targetRef.current} replace />
  }

  return <Outlet />
}

/**
 * Ensures the user is authenticated and the vault is unlocked.
 * If authenticated but locked, renders the inline lock screen.
 * If not authenticated, redirects to home.
 */
function LockedView() {
  const {session, password, loading, error, passkeySupported} = useAppState()
  const actions = useActions()
  const location = useLocation()
  const navigate = navigation.useHashNavigate()

  const showPasskey = passkeySupported && !!session?.credentials?.passkey
  const showPassword = !!session?.credentials?.password

  // Quick unlock may detour through /login (e.g. when no passkeys are
  // registered); remember where the user was (e.g. /settings opened from the
  // desktop app) so they land back here.
  function rememberReturnPath() {
    if (location.pathname !== '/') {
      actions.setReturnToPath(location.pathname)
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    actions.handleLogin()
  }

  return (
    <Card className="mx-auto max-w-lg">
      <CardHeader>
        <CardTitle className="text-left text-xl">Unlock your vault</CardTitle>
        <CardDescription className="text-left">
          {session?.email ? `Signed in as ${session.email}. ` : ''}Verify it&apos;s you to continue.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ErrorMessage message={error} />

        {showPasskey && (
          <Button
            onClick={() => {
              rememberReturnPath()
              actions.handleQuickUnlock()
            }}
            loading={loading}
            className="w-full"
          >
            Use passkey
          </Button>
        )}

        {showPassword && (
          <>
            {showPasskey && <Divider>or</Divider>}
            <form onSubmit={handleSubmit} className="space-y-4">
              {/* Hidden username field for password manager autofill. */}
              <input
                type="text"
                name="username"
                value={session?.email ?? ''}
                autoComplete="username"
                className="pointer-events-none absolute m-0 h-0 w-0 opacity-0"
                readOnly
                tabIndex={-1}
              />

              <PasswordInput
                id="password"
                label="Password"
                value={password}
                onChange={actions.setPassword}
                autoComplete="current-password"
                autoFocus={!showPasskey}
              />

              <div className="text-center">
                <Button
                  type="button"
                  variant="link"
                  className="underline"
                  onClick={() => {
                    rememberReturnPath()
                    actions.setError('')
                    navigate('/login/recover')
                  }}
                >
                  Forgot password?
                </Button>
              </div>

              <Button
                type="submit"
                variant={showPasskey ? 'secondary' : 'default'}
                loading={loading}
                className="w-full"
              >
                Unlock
              </Button>
            </form>
          </>
        )}

        <Button variant="ghost" className="mt-4 w-full" onClick={actions.handleLogout}>
          Log out
        </Button>
      </CardContent>
    </Card>
  )
}

/**
 * Ensures the user is authenticated and the vault is unlocked.
 * If authenticated but locked, renders the inline lock screen.
 * If not authenticated, redirects to home.
 */
function EnsureUnlocked() {
  const {session, decryptedDEK, sessionChecked, returnToPath} = useAppState()
  const actions = useActions()
  const location = useLocation()

  const needsAuth = sessionChecked && !session?.authenticated
  const unlocked = !!(session?.authenticated && decryptedDEK)

  // Remember where the user was headed (e.g. /settings opened from the
  // desktop app) so the sign-in flow can return here instead of the root.
  useEffect(() => {
    if (needsAuth && location.pathname !== '/') {
      actions.setReturnToPath(location.pathname)
    }
  }, [needsAuth, location.pathname, actions])

  // Destination reached while unlocked: drop the recorded return path.
  useEffect(() => {
    if (unlocked && returnToPath) actions.setReturnToPath('')
  }, [unlocked, returnToPath, actions])

  if (!sessionChecked) {
    return null // Or a loading spinner
  }

  if (!session?.authenticated) {
    return <navigation.HashNavigate to="/" replace />
  }

  if (!decryptedDEK) {
    return <LockedView />
  }

  return <Outlet />
}

/** Narrow container for auth flows. */
function NarrowLayout() {
  return (
    <div className="w-full max-w-lg">
      <Outlet />
    </div>
  )
}

/** Wide container for vault and settings views. */
function WideLayout() {
  return (
    <div className="w-full max-w-5xl">
      <Outlet />
    </div>
  )
}

function hasVaultConnectionFragment() {
  const fragment = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash
  if (!fragment) {
    return false
  }

  const params = new URLSearchParams(fragment)
  return params.has('token') || params.has('callback')
}

/** How often the unlocked vault polls the server for changes made elsewhere. */
const VAULT_REFRESH_POLL_MS = 15_000

/** Application shell shared across all vault routes. */
export function RootLayout() {
  const actions = useActions()
  const {decryptedDEK, inviteOnly, sessionChecked} = useAppState()
  const isUnlocked = !!decryptedDEK

  useEffect(() => {
    void actions.checkSession().catch((error) => {
      console.error('Session check failed:', error)
    })
    actions.parseDelegationFromUrl(window.location.href)
    actions.parseSiteRequestFromUrl(window.location.href)
    actions.parseVaultConnectionFromUrl(window.location.href)
    if (actions.parseInviteFromUrl(window.location.href)) {
      void actions.checkInvitation().catch((error) => {
        console.error('Invitation check failed:', error)
      })
    }
  }, [actions])

  // While unlocked, poll for vault data changed on other devices (e.g. desktop).
  useEffect(() => {
    if (!isUnlocked) return
    const intervalId = window.setInterval(() => {
      void actions.refreshVaultData()
    }, VAULT_REFRESH_POLL_MS)
    return () => window.clearInterval(intervalId)
  }, [isUnlocked, actions])

  if (inviteOnly && !sessionChecked) return <SignInLoading />

  return (
    <>
      <Header />
      <main className="flex flex-1 items-center justify-center p-4 md:p-8">
        <Outlet />
      </main>
    </>
  )
}

/**
 * Hands an invitation that was opened on the vault itself to the site's
 * sign-in page, which starts the delegation and comes back here with the
 * invitation attached, so the account is created and the site signed in to
 * in one flow.
 */
function InviteViaSiteSignIn() {
  const {inviteCode, inviteEmail, webBaseUrl} = useAppState()
  const target = siteInviteSignInUrl(inviteCode, inviteEmail, webBaseUrl)
  useEffect(() => {
    window.location.replace(target)
  }, [target])
  return <SignInLoading />
}

/**
 * Starts the site delegation for an enterprise vault opened directly without a
 * vault session, so that signing in also signs the person in to the site. The
 * site sends them back here once its session exists.
 */
function EnterpriseSiteSignIn() {
  const {webBaseUrl} = useAppState()
  useEffect(() => {
    const site = webBaseUrl || window.location.origin
    const target = new URL('/hm/sign-in', site)
    target.searchParams.set('next', VAULT_BASENAME)
    markSiteSignInReturn()
    window.location.replace(target.toString())
  }, [webBaseUrl])
  return <SignInLoading />
}

function RootView({returnedFromSiteSignIn}: {returnedFromSiteSignIn: boolean}) {
  const {
    session,
    decryptedDEK,
    delegationRequest,
    siteRequest,
    sessionChecked,
    vaultConnectionRequest,
    returnToPath,
    inviteCode,
    inviteStatus,
    inviteOnly,
  } = useAppState()

  if (!sessionChecked) {
    return null
  }

  // A vault session (locked or unlocked) is shown as it is on any vault. Only a
  // person without one is sent through the site, and only once: a browser that
  // the site already knows comes straight back, and must not loop.
  if (
    inviteOnly &&
    !session?.authenticated &&
    !returnedFromSiteSignIn &&
    !delegationRequest &&
    !siteRequest &&
    !vaultConnectionRequest &&
    !returnToPath &&
    !inviteCode
  ) {
    return <EnterpriseSiteSignIn />
  }

  if (session?.authenticated) {
    if (!decryptedDEK) {
      return (
        <div className="w-full max-w-lg">
          <LockedView />
        </div>
      )
    }

    const pendingFlowPath = getPendingFlowPath({delegationRequest, siteRequest, vaultConnectionRequest, returnToPath})
    if (pendingFlowPath !== '/') {
      return <navigation.HashNavigate to={pendingFlowPath} replace />
    }

    return (
      <div className="w-full max-w-5xl">
        <AccountSettingsView />
      </div>
    )
  }

  // An invitation link gets its own screen: the email is fixed by the
  // invitation and there is nothing to sign in to yet.
  if (inviteCode && inviteStatus !== 'none') {
    // On an invite-only vault the invitation belongs inside the site's
    // sign-in flow, so that creating the account also signs the person in to
    // the site. A link that came straight here (older links) is sent through
    // the site first; it comes back with a delegation request attached.
    if (inviteOnly && !delegationRequest && inviteStatus === 'valid') {
      return <InviteViaSiteSignIn />
    }
    return (
      <div className="w-full max-w-lg">
        <InvitedView />
      </div>
    )
  }

  return (
    <div className="w-full max-w-lg">
      <PreLoginView />
    </div>
  )
}

function ConnectRouteView() {
  const {session, decryptedDEK, sessionChecked, vaultConnectionRequest} = useAppState()
  // Completing the flow clears the request while this route is still mounted
  // and the navigation to /connect/success is in flight; redirecting to "/"
  // then would win the race. Only redirect when this route never had a request.
  const hadRequestRef = useRef(false)
  if (vaultConnectionRequest) {
    hadRequestRef.current = true
  }

  if (!sessionChecked) {
    return null
  }

  if (!vaultConnectionRequest && !hasVaultConnectionFragment()) {
    return hadRequestRef.current ? null : <navigation.HashNavigate to="/" replace />
  }

  if (!session?.authenticated) {
    return <PreLoginView />
  }

  if (!decryptedDEK) {
    return <LockedView />
  }

  if (!vaultConnectionRequest) {
    return hadRequestRef.current ? null : <navigation.HashNavigate to="/" replace />
  }

  return <ConnectView />
}

/** Creates the application router with all route definitions. */
export function createRouter() {
  // Read once per page load: whether the site's sign-in just sent us back here.
  const returnedFromSiteSignIn = consumeSiteSignInReturn()

  // TODO(burdiyan): some of these routes need more robust guards for checking whether session exists.
  // The current state is harmless — simply may cause confusion if the user navigates to those routes without having a session, and sees a half-baked page.

  return createBrowserRouter(
    [
      {
        element: <RootLayout />,
        children: [
          {
            path: '/',
            element: <RootView returnedFromSiteSignIn={returnedFromSiteSignIn} />,
          },
          {
            element: <NarrowLayout />,
            children: [
              {
                element: <RedirectIfUnlocked />,
                children: [
                  {
                    path: '/login',
                    element: <LoginView />,
                  },
                  {
                    path: '/login/password',
                    element: <PasswordSignInView />,
                  },
                  {
                    path: '/login/recover',
                    element: <EnterRecoveryWordsView />,
                  },
                  {
                    path: '/login/no-recovery',
                    element: <NoRecoveryWordsView />,
                  },
                  {
                    path: '/auth/choose',
                    element: <ChooseAuthView />,
                  },
                  {
                    path: '/password/set',
                    element: <SetPasswordView />,
                  },
                ],
              },
              {
                path: '/verify/pending',
                element: <VerifyPendingView />,
              },
              {
                path: '/connect',
                element: <ConnectRouteView />,
              },
              {
                path: '/connect/success',
                element: <ConnectSuccessView />,
              },
              {
                element: <EnsureUnlocked />,
                children: [
                  {
                    path: '/recovery',
                    element: <SaveRecoveryWordsView />,
                  },
                  {
                    path: '/settings/recovery-words',
                    element: <SaveRecoveryWordsView fromSettings />,
                  },
                  {
                    path: '/identity-secured',
                    element: <IdentitySecuredView />,
                  },
                  {
                    path: '/login/recovered',
                    element: <IdentityRecoveredView />,
                  },
                  {
                    path: '/profile/create',
                    element: <CreateProfileView />,
                  },
                  {
                    path: '/delegate',
                    element: <DelegateView />,
                  },
                  {
                    path: '/site',
                    element: <SiteView />,
                  },
                ],
              },
            ],
          },
          {
            element: <WideLayout />,
            children: [
              {
                element: <EnsureUnlocked />,
                children: [
                  {
                    path: '/settings',
                    element: <AccountSettingsView />,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    {basename: VAULT_BASENAME},
  )
}
