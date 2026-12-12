import {
  invalidateVaultDependentQueries,
  useMyAccountIds,
  useStartVaultConnection,
  useVaultStatus,
} from '@/models/daemon'
import {useGatewayUrl} from '@/models/gateway-settings'
import {useOpenUrl} from '@/open-url'
import {client} from '@/trpc'
import {syncRemoteSignInSiteHomes} from '@/utils/create-site'
import {buildVaultConnectionURL, normalizeVaultOriginURL} from '@/utils/vault-connection'
import {useUniversalAppContext} from '@shm/shared'
import {VaultConnectionStatus} from '@shm/shared/client/.generated/daemon/v1alpha/daemon_pb'
import {DAEMON_HTTP_URL, DEFAULT_DESKTOP_VAULT_URL, DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import {useStream} from '@shm/shared/use-stream'
import {Button} from '@shm/ui/button'
import {AccountProfileForm, type AccountProfileFormValues} from '@shm/ui/components/account-profile-form'
import {DialogDescription, DialogTitle} from '@shm/ui/components/dialog'
import {CreateAccountDialogContent, type CreateAccountDialogSubmit} from '@shm/ui/create-account-dialog'
import {toast} from '@shm/ui/toast'
import {useAppDialog} from '@shm/ui/universal-dialog'
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import {useCreateAccount, useCreateAccountDialog} from './create-account'

// Where a new identity is created.
type RegisterStep = 'choose' | 'local-profile'

type DesktopAuthDialogInput = {
  initialSubmit?: CreateAccountDialogSubmit
  initialStep?: 'main' | 'custom-identity'
  onReady?: (accountUid: string) => void | Promise<void>
  title?: string
  introDescription?: string
  siteName?: string
  connectOnly?: boolean
}

/** Turns a raw daemon Vault Connect error into user-facing recovery guidance. */
function connectErrorGuidance(error: string) {
  if (error.includes('expired')) {
    return 'The sign-in request expired before setup finished in the browser. Your account is safe — try again and complete the browser steps to connect this app.'
  }
  return 'Something went wrong while connecting to the identity server. Your account is safe — try again to restart the sign-in in your browser.'
}

function DesktopAuthDialogContent({
  input,
  onClose,
  setDialogCloseProtection,
}: {
  input: DesktopAuthDialogInput
  onClose: () => void
  setDialogCloseProtection?: (state: {preventClose: boolean; showCloseButton: boolean}) => void
}) {
  const gatewayUrl = useGatewayUrl()
  const startVaultConnection = useStartVaultConnection()
  const openUrl = useOpenUrl()
  const {selectedIdentity, setSelectedIdentity} = useUniversalAppContext()
  const selectedIdentityValue = useStream(selectedIdentity)
  const [browserUrl, setBrowserUrl] = useState('')
  const vaultStatus = useVaultStatus({
    refetchInterval: browserUrl ? 2_000 : 10_000,
  })
  const accountIds = useMyAccountIds()
  const defaultVaultUrl = DEFAULT_DESKTOP_VAULT_URL || `${gatewayUrl.data || DEFAULT_GATEWAY_URL}/vault`
  const isConnected = vaultStatus.data?.connectionStatus === VaultConnectionStatus.CONNECTED
  const hasAccounts = !!accountIds.data?.length
  const isReady = isConnected && hasAccounts
  // The daemon reports why the last connect attempt died (it clears this when a
  // new attempt starts); only meaningful once this dialog has started a flow.
  const connectError = browserUrl && !isReady ? vaultStatus.data?.lastConnectError || '' : ''
  const handledReadyRef = useRef(false)
  const handledInitialSubmitRef = useRef(false)
  const lastSubmitRef = useRef<CreateAccountDialogSubmit | null>(null)
  const isRegister = input.initialSubmit?.type === 'register'
  const [registerStep, setRegisterStep] = useState<RegisterStep | null>(isRegister ? 'choose' : null)
  const {createAccount, isCreating: isCreatingLocalAccount} = useCreateAccount()
  // Only while identities are stored on this device is there a choice to keep a new one here.
  const asksWhereToSave = !input.connectOnly && !isConnected
  // Sign-in requests open the browser right away. Registration waits for the user's choice.
  const autoSubmit = isRegister && asksWhereToSave ? undefined : input.initialSubmit
  // Moving this device's identities to the identity server: it brings them in on connect, so a
  // new account there should not ask for a profile and add one more identity.
  const bringsLocalAccounts = !!input.connectOnly && !isConnected && hasAccounts

  useLayoutEffect(() => {
    const preventClose = (!!autoSubmit || !!browserUrl || isCreatingLocalAccount) && !connectError
    setDialogCloseProtection?.({preventClose, showCloseButton: !preventClose})
  }, [autoSubmit, browserUrl, connectError, isCreatingLocalAccount, setDialogCloseProtection])

  useEffect(() => {
    if (!browserUrl || isReady) return
    vaultStatus.refetch()
    accountIds.refetch()
    const interval = setInterval(() => {
      vaultStatus.refetch()
      accountIds.refetch()
    }, 500)
    return () => clearInterval(interval)
  }, [browserUrl, isReady, vaultStatus.refetch, accountIds.refetch])

  useEffect(() => {
    if (!isConnected) return
    invalidateVaultDependentQueries()
  }, [isConnected])

  useEffect(() => {
    const firstAccountId = accountIds.data?.[0]
    if (!isReady || !firstAccountId || handledReadyRef.current) return
    handledReadyRef.current = true
    const readyAccountId = firstAccountId

    async function finishRemoteSignIn() {
      onClose()
      if (browserUrl && accountIds.data?.length) {
        const toastId = toast.loading('Preparing your account…')
        try {
          await syncRemoteSignInSiteHomes(accountIds.data)
          toast.dismiss(toastId)
        } catch (error) {
          toast.error('Could not sync your content. Connect to the internet and try again.', {id: toastId})
          throw error
        }
      }
      if (!selectedIdentityValue) {
        setSelectedIdentity?.(readyAccountId)
      }
      client.selectIdentityForWindowsWithoutAccount.mutate(readyAccountId).catch((error) => {
        console.error('Failed to select remote vault account for windows', error)
      })
      await input.onReady?.(readyAccountId)
      if (!input.onReady) toast.success('Authenticated')
    }

    finishRemoteSignIn().catch((error) => {
      handledReadyRef.current = false
      console.error('Failed to finish remote vault sign-in', error)
    })
  }, [accountIds.data, browserUrl, input, isReady, onClose, selectedIdentityValue, setSelectedIdentity])

  const handleSubmit = useCallback(
    async (submit: CreateAccountDialogSubmit) => {
      // Once a sign-in starts, the request the dialog opened with is handled.
      handledInitialSubmitRef.current = true
      lastSubmitRef.current = submit
      const rawVaultUrl = submit.type === 'custom-id-server' ? submit.url : defaultVaultUrl
      let normalizedVaultUrl = ''
      try {
        normalizedVaultUrl = normalizeVaultOriginURL(rawVaultUrl, 'identity server URL')
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Invalid identity server URL')
        return
      }

      try {
        const vaultConnect = await startVaultConnection.mutateAsync({
          vaultUrl: normalizedVaultUrl,
          force: true,
        })
        const nextBrowserUrl = buildVaultConnectionURL(
          vaultConnect.vaultUrl,
          vaultConnect.connectToken,
          DAEMON_HTTP_URL,
          {
            siteName: input.siteName,
            hasLocalAccounts: bringsLocalAccounts,
          },
        )
        setBrowserUrl(nextBrowserUrl)
        openUrl(nextBrowserUrl)
      } catch (error) {
        toast.error('Failed to start identity sign-in: ' + (error instanceof Error ? error.message : String(error)))
      }
    },
    [bringsLocalAccounts, defaultVaultUrl, input.siteName, openUrl, startVaultConnection],
  )

  useEffect(() => {
    if (!autoSubmit || handledInitialSubmitRef.current) return
    handledInitialSubmitRef.current = true
    handleSubmit(autoSubmit)
  }, [handleSubmit, autoSubmit])

  const handleCreateLocalAccount = useCallback(
    async (values: AccountProfileFormValues) => {
      const createdAccount = await createAccount({
        name: values.name,
        icon: values.imageFile ?? null,
        description: '',
      })
      if (!createdAccount) return
      client.selectIdentityForWindowsWithoutAccount.mutate(createdAccount.accountId).catch((error) => {
        console.error('Failed to select local account for windows', error)
      })
      onClose()
      try {
        await input.onReady?.(createdAccount.accountId)
      } catch (error) {
        console.error('Failed to continue after local account creation', error)
      }
    },
    [createAccount, input, onClose],
  )

  if (isReady) return null

  if (browserUrl && connectError) {
    return (
      <>
        <DialogTitle className="max-sm:text-base">Sign-in could not be completed</DialogTitle>
        <DialogDescription className="max-sm:text-sm">{connectErrorGuidance(connectError)}</DialogDescription>
        <p className="text-muted-foreground text-xs break-words">{connectError}</p>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="outline" size="lg" className="font-semibold" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            size="lg"
            className="font-semibold"
            onClick={() => {
              const lastSubmit = lastSubmitRef.current
              if (lastSubmit) handleSubmit(lastSubmit)
            }}
          >
            Try Again
          </Button>
        </div>
      </>
    )
  }

  if (browserUrl) {
    return (
      <>
        <DialogTitle className="max-sm:text-base">Your browser will open to finish setup</DialogTitle>
        <DialogDescription className="max-sm:text-sm">
          Complete your identity creation there, then come back to Seed app.
        </DialogDescription>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="outline" size="lg" className="font-semibold" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="default" size="lg" className="font-semibold" onClick={() => openUrl(browserUrl)}>
            Ok, open browser
          </Button>
        </div>
      </>
    )
  }

  if (registerStep === 'local-profile') {
    return (
      <>
        <DialogTitle className="max-sm:text-base">Create Account</DialogTitle>
        <DialogDescription className="max-sm:text-sm">
          Your identity will be stored only on this device. You can save it to use on other devices later, in Identity
          Settings.
        </DialogDescription>
        <AccountProfileForm
          showDescription={false}
          submitLabel={isCreatingLocalAccount ? 'Creating…' : 'Create Account'}
          loading={isCreatingLocalAccount}
          onCancel={onClose}
          onSubmit={handleCreateLocalAccount}
        />
      </>
    )
  }

  if (registerStep === 'choose' && asksWhereToSave) {
    return (
      <>
        <DialogTitle className="max-sm:text-base">Create identity</DialogTitle>
        <DialogDescription className="max-sm:text-sm">
          Save your identity now and access Hypermedia from your phone or browser too. Your email is all you need.
        </DialogDescription>
        <div className="flex flex-col gap-2">
          <Button
            variant="default"
            size="lg"
            className="w-full"
            loading={startVaultConnection.isPending}
            onClick={() => handleSubmit({type: 'register'})}
          >
            Yes, save my identity
          </Button>
          <Button
            variant="outline"
            size="lg"
            className="w-full border-emerald-600 text-emerald-700 hover:bg-emerald-50 hover:text-emerald-700 dark:border-emerald-500 dark:text-emerald-300 dark:hover:bg-emerald-950 dark:hover:text-emerald-300"
            disabled={startVaultConnection.isPending}
            onClick={() => setRegisterStep('local-profile')}
          >
            No — just this device for now
          </Button>
        </div>
      </>
    )
  }

  if (autoSubmit && !browserUrl) {
    return (
      <>
        <DialogTitle>Opening identity sign-in</DialogTitle>
        <DialogDescription>Opening your browser to continue.</DialogDescription>
      </>
    )
  }

  return (
    <CreateAccountDialogContent
      header={input.title ? 'Hypermedia' : undefined}
      title={input.title ?? 'Your Hypermedia Identity'}
      introDescription={input.introDescription}
      localAccountTitle="Create Account"
      localAccountDescription="Hypermedia accounts use public key cryptography."
      defaultCustomIdentityUrl={defaultVaultUrl}
      customIdentityPlaceholder={defaultVaultUrl}
      initialStep={input.initialStep}
      onSubmit={(submit) => {
        if (submit.type === 'register' && asksWhereToSave) setRegisterStep('choose')
        else handleSubmit(submit)
      }}
    />
  )
}

/** Returns the shared desktop identity auth dialog used by onboarding and account menus. */
export function useDesktopAuthDialog() {
  return useAppDialog(DesktopAuthDialogContent, {
    className: 'w-full sm:max-w-xl',
    showCloseButton: (input) => !input.initialSubmit || input.initialSubmit.type === 'register',
    preventClose: (input) => !!input.initialSubmit && input.initialSubmit.type !== 'register',
  })
}

/** Opens account creation with local/remote selection */
export function useCreateIdentityDialog() {
  const vaultStatus = useVaultStatus()
  const authDialog = useDesktopAuthDialog()
  const profileDialog = useCreateAccountDialog()
  const isConnected = vaultStatus.data?.connectionStatus === VaultConnectionStatus.CONNECTED
  return {
    open: () => (isConnected ? profileDialog.open({}) : authDialog.open({initialSubmit: {type: 'register'}})),
    content: (
      <>
        {authDialog.content}
        {profileDialog.content}
      </>
    ),
  }
}
