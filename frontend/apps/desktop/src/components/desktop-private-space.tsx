import {grpcClient} from '@/grpc-client'
import {useListKeys} from '@/models/daemon'
import {client} from '@/trpc'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useAccounts} from '@shm/shared/models/entity'
import {Button} from '@shm/ui/button'
import {PageMessageBox} from '@shm/ui/page-message-states'
import {useState} from 'react'
import {useDesktopAuthDialog} from './desktop-auth-dialog'

function serverUrl(value: string) {
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) return
    return url.href
  } catch {
    return undefined
  }
}

/** Show the same Profile server for the space's home and every document in it. */
export function DesktopPrivateSpace({docId, siteUrl: profileUrl}: {docId: UnpackedHypermediaId; siteUrl?: string}) {
  const keys = useListKeys()
  const accounts = keys.data?.map((key) => key.publicKey) ?? []
  const profiles = useAccounts(accounts)
  const auth = useDesktopAuthDialog()
  const [selected, setSelected] = useState<string>()
  const account = selected ?? (accounts.length === 1 ? accounts[0] : undefined)
  const [state, setState] = useState<'idle' | 'signing-in' | 'failed' | 'discovering' | 'missing'>('idle')
  const siteUrl = profileUrl && serverUrl(profileUrl)

  async function rediscover() {
    setState('discovering')
    try {
      if (await client.sync.rediscover.mutate(docId)) return
    } catch {
      // The reader can retry discovery without identifying themselves again.
    }
    setState('missing')
  }

  if (!siteUrl) {
    return (
      <PageMessageBox
        title="This space is private"
        message="This space hasn’t listed a valid sign-in server. Ask the owner for help."
      />
    )
  }

  if (state === 'discovering') {
    return <PageMessageBox title="Signed in" message="Looking for this document…" spinner />
  }

  const signingIn = state === 'signing-in'
  async function confirm() {
    if (signingIn || !siteUrl || !account || !accounts.includes(account)) return
    setSelected(account)
    setState('signing-in')
    try {
      await grpcClient.daemon.authenticateToSite({account, siteUrl})
    } catch {
      setState('failed')
      return
    }
    await rediscover()
  }

  if (state === 'missing' && selected) {
    return (
      <PageMessageBox title="Document unavailable" message="We couldn’t open this document after you signed in as:">
        <div className="text-sm break-all">
          {profiles[accounts.indexOf(selected)]?.data?.metadata?.name}
          <span className="text-muted-foreground block font-mono text-xs">{selected}</span>
          Server: <bdi dir="ltr">{siteUrl}</bdi>
        </div>
        <Button onClick={rediscover}>Retry opening document</Button>
        <Button
          variant="outline"
          onClick={() => {
            setSelected(undefined)
            setState('idle')
          }}
        >
          {accounts.length > 1 ? 'Use a different account' : 'Back to sign-in'}
        </Button>
      </PageMessageBox>
    )
  }

  return (
    <PageMessageBox title="This space is private" message="Sign in with the account the owner invited.">
      {keys.isLoading ? (
        <p role="status">Loading accounts…</p>
      ) : keys.isError ? (
        <>
          <p role="alert">Couldn’t load your accounts.</p>
          <Button onClick={() => keys.refetch()}>Try again</Button>
        </>
      ) : !accounts.length ? (
        <>
          <Button onClick={() => auth.open({})}>Add an account</Button>
          {auth.content}
        </>
      ) : (
        <>
          <fieldset disabled={signingIn} className="min-w-0">
            <legend className="mb-2 text-sm font-medium">
              {accounts.length === 1 ? 'Sign in as' : 'Choose an account'}
            </legend>
            <div className="flex max-h-[clamp(5rem,calc(100vh-23rem),16rem)] flex-col gap-2 overflow-y-auto">
              {accounts.map((id, index) => (
                <label
                  key={id}
                  className="border-border has-checked:border-primary flex cursor-pointer items-center gap-3 rounded-lg border p-3"
                >
                  <input
                    type="radio"
                    name="account"
                    checked={account === id}
                    onChange={() => {
                      setSelected(id)
                      setState('idle')
                    }}
                  />
                  <span className="min-w-0 text-sm break-all">
                    {profiles[index]?.data?.metadata?.name}
                    <span className="text-muted-foreground block font-mono text-xs">{id}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <p className="text-muted-foreground text-sm">
            Signing in shares your account ID with this server:
            <bdi dir="ltr" className="text-foreground mt-1 block font-medium break-all">
              {siteUrl}
            </bdi>
          </p>
          {state === 'failed' && (
            <p role="alert" className="text-destructive text-sm">
              Couldn’t sign in to this server. Check your connection and try again.
            </p>
          )}
          <Button loading={signingIn} disabled={!account || !accounts.includes(account)} onClick={confirm}>
            {signingIn ? 'Signing in…' : 'Sign in to this server'}
          </Button>
        </>
      )}
    </PageMessageBox>
  )
}
