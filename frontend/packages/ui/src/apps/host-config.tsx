/**
 * Host config, shared by apps and agents (hypermedia/build/signed-api-apps.md, "Host config"):
 * which private config fields a host has set on its server, its signing keys, and what each key
 * may write. App settings and an agent's Private config page use the same pieces.
 */
import type {HostConfigInfo, SigningIdentity} from '@seed-hypermedia/apps-protocol'
import {createCapability, keyfile} from '@seed-hypermedia/client'
import type {HMCapability, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useCapabilities} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useUniversalAppContext, useUniversalClient} from '@shm/shared/routing'
import {abbreviateUid} from '@shm/shared/utils/abbreviate'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {Download, KeyRound, Pencil, Plus, Trash2, Upload} from 'lucide-react'
import {useState} from 'react'
import {sendAgentAction} from '../agents/client'
import {EditAgentAccountDialog} from '../agents/dialogs'
import {
  isLocalAgentServer,
  useCreateSigningIdentity,
  useImportSigningIdentity,
  useLocalAgentServerUrl,
  useSigningIdentities,
} from '../agents/models'
import {SigningIdentityIcon} from '../agents/signing-identity-icon'
import {Button} from '../button'
import {useAppDialog} from '../universal-dialog'
import {AlertDialogDescription, AlertDialogFooter, AlertDialogTitle} from '../components/alert-dialog'
import {DialogDescription, DialogTitle} from '../components/dialog'
import {Input} from '../components/input'
import {OptionsDropdown} from '../options-dropdown'
import {SizableText} from '../text'
import {toast} from '../toast'
import {useAccountUid} from './running'

/** The schema kind of a private config field that names a signing key the server holds. */
export const SIGNING_KEY_KIND = 'signing-key'

/** A host's config on its server: which private fields are set, its signing keys (never values). */
export function useHostConfig(serverUrl: string | undefined, hostId: string) {
  const accountUid = useAccountUid()
  return useQuery({
    queryKey: ['host-config', serverUrl, hostId],
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
    queryFn: async () => {
      const response = (await sendAgentAction({
        serverUrl: serverUrl!,
        accountUid: accountUid!,
        action: {_: 'GetHostConfig', hostId} as never,
      })) as unknown as {config: HostConfigInfo}
      return response.config
    },
  })
}

/** Changes private config fields on the host's server: a value replaces a field, null removes it. */
export function useSetHostPrivateConfig(serverUrl: string | undefined, hostId: string) {
  const accountUid = useAccountUid()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (privateConfig: Record<string, unknown>) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and a server first')
      const response = (await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'SetHostPrivateConfig', hostId, privateConfig} as never,
      })) as unknown as {config: HostConfigInfo}
      return response.config
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({queryKey: ['host-config']})
      void queryClient.invalidateQueries({queryKey: ['app-run']})
      invalidateQueries(['agents'])
    },
  })
}

/**
 * Reads a host's private config values from its server, on request. The server answers only
 * someone who can write the host's space: whoever could have set the values can read them back.
 */
export function useReadHostPrivateConfig(serverUrl: string | undefined, hostId: string) {
  const accountUid = useAccountUid()
  return useMutation({
    mutationFn: async () => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and a server first')
      const response = (await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ReadHostPrivateConfig', hostId} as never,
      })) as unknown as {privateConfig: Record<string, unknown>}
      return response.privateConfig
    },
  })
}

/** Exports one of a host's signing keys as a key file (`.hmkey.json`), encrypted when a password is given. */
export function useExportHostSigningKey(serverUrl: string | undefined, hostId: string | undefined) {
  const accountUid = useAccountUid()
  return useMutation({
    mutationFn: async ({account, password, name}: {account: string; password?: string; name?: string}) => {
      if (!serverUrl || !accountUid || !hostId) throw new Error('Select an account and a server first')
      const response = (await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ExportHostSigningKey', hostId, account} as never,
      })) as unknown as {account: string; seed: Uint8Array; label?: string}
      const seed = new Uint8Array(response.seed)
      if (keyfile.principalStringFromSeed(seed) !== account) throw new Error('The server sent a different key')
      const profileName = response.label ?? name
      const payload = await keyfile.create({
        publicKey: account,
        key: seed,
        ...(password ? {password} : {}),
        ...(profileName ? {profile: {name: profileName}} : {}),
      })
      return {fileName: `${keyFileStem(profileName, account)}.hmkey.json`, json: JSON.stringify(payload, null, 2)}
    },
  })
}

function keyFileStem(name: string | undefined, account: string): string {
  const slug = (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug ? `${slug}-${account.slice(-8)}` : account
}

function saveTextFile(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], {type: 'application/json'}))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** A key the server holds, as a pill: its account's icon and name. */
export function SigningKeyChip({identity, account}: {identity?: SigningIdentity; account: string}) {
  const name = identity?.label || abbreviateUid(account)
  return (
    <span className="flex min-w-0 items-center gap-2">
      <SigningIdentityIcon identity={identity ?? {accountId: account}} name={name} size={20} />
      <span className="truncate text-sm font-medium">{name}</span>
    </span>
  )
}

/**
 * Gives a host a key: generated in place for it, or imported from an exported key file. Keys the
 * server already holds are deliberately not offered: picking one would quietly reuse a key that
 * may already write for another app or agent. Importing your own account key is possible but
 * warned against, since anyone who can edit the host could then act as you everywhere.
 */
export function SigningKeyPicker({
  serverUrl,
  defaultName,
  disabled,
  onPick,
}: {
  serverUrl: string | undefined
  /** The new key's name: usually the host's ("Recipe Box"). */
  defaultName: string
  disabled?: boolean
  onPick: (account: string) => void
}) {
  const accountUid = useAccountUid()
  const create = useCreateSigningIdentity(serverUrl, accountUid)
  const importIdentity = useImportSigningIdentity(serverUrl, accountUid)
  const localServerUrl = useLocalAgentServerUrl()
  const [mode, setMode] = useState<'idle' | 'generate' | 'import'>('idle')
  const [name, setName] = useState(defaultName)
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [ownKey, setOwnKey] = useState<{seed: Uint8Array; label?: string} | null>(null)
  const busy = create.isLoading || importIdentity.isLoading
  const reset = () => {
    setMode('idle')
    setFile(null)
    setPassword('')
    setOwnKey(null)
  }
  async function importKey(loaded: {seed: Uint8Array; label?: string}) {
    const identity = await importIdentity.mutateAsync(loaded)
    if (identity.accountId) onPick(identity.accountId)
    reset()
  }
  if (mode === 'generate')
    return (
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={async (event) => {
          event.preventDefault()
          try {
            const response = (await create.mutateAsync(name.trim() || defaultName)) as {identity?: SigningIdentity}
            if (response.identity?.accountId) onPick(response.identity.accountId)
            reset()
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not generate the key')
          }
        }}
      >
        <Input autoFocus className="h-8 w-56" value={name} onChange={(event) => setName(event.target.value)} />
        <Button size="sm" type="submit" disabled={busy}>
          {busy ? 'Generating…' : 'Generate'}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={reset}>
          Cancel
        </Button>
      </form>
    )
  if (mode === 'import')
    return (
      <form
        className="grid gap-2"
        onSubmit={async (event) => {
          event.preventDefault()
          try {
            if (ownKey) return await importKey(ownKey)
            if (!file) throw new Error('Choose an exported .hmkey.json file')
            const loaded = await keyfile.load(await file.text(), password || undefined)
            const key = {
              seed: loaded.seed,
              ...(loaded.payload.profile?.name ? {label: loaded.payload.profile.name} : {}),
            }
            // Your own account key: allowed, but only after you say so.
            if (loaded.publicKey === accountUid) return setOwnKey(key)
            await importKey(key)
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Could not import the key')
          }
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="file"
            accept=".json,.hmkey.json"
            aria-label="Key file"
            onChange={(event) => {
              setFile(event.currentTarget.files?.[0] ?? null)
              setOwnKey(null)
            }}
          />
          <Input
            className="h-8 w-44"
            type="password"
            placeholder="Password, if encrypted"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        {serverUrl && !isLocalAgentServer(serverUrl, localServerUrl.data) ? (
          <SizableText size="xs" color="muted">
            This sends the key to {serverHost(serverUrl)}, which keeps it and signs as this account. Whoever controls
            that server controls the account.
          </SizableText>
        ) : null}
        {ownKey ? (
          <SizableText size="xs" color="destructive">
            This is your own account key. Anyone who can edit this app or agent could then act as you, everywhere, and
            it cannot be taken back. Generate a key for it instead, unless you are sure.
          </SizableText>
        ) : null}
        <div className="flex gap-2">
          <Button size="sm" type="submit" variant={ownKey ? 'destructive' : 'default'} disabled={busy}>
            {busy ? 'Importing…' : ownKey ? 'Import anyway' : 'Import'}
          </Button>
          <Button size="sm" variant="ghost" type="button" onClick={reset}>
            Cancel
          </Button>
        </div>
      </form>
    )
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => {
          setName(defaultName)
          setMode('generate')
        }}
      >
        <KeyRound className="size-4" />
        Generate a key
      </Button>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setMode('import')}>
        <Upload className="size-4" />
        Import a key file…
      </Button>
    </div>
  )
}

/** The server's hostname, for the import warning; the raw URL when it does not parse. */
function serverHost(serverUrl: string): string {
  try {
    return new URL(serverUrl).host
  } catch {
    return serverUrl
  }
}

/** Where a key's account may write in a space: the capabilities granted to it there. */
export function keyWriteScopes(capabilities: HMCapability[] | undefined, account: string, space: string) {
  return (capabilities ?? [])
    .filter(
      (cap) =>
        cap.accountUid === account && cap.grantId.uid === space && (cap.role === 'writer' || cap.role === 'agent'),
    )
    .map((cap) => (cap.role === 'agent' ? [] : cap.grantId.path ?? []))
}

/**
 * What a key may write in the host's space, and Add access for the space's owner. A key is an
 * account, so its reach is the capabilities granted to it; anyone who can edit the host can act
 * as its keys, which is why the default grants are narrow (the host's own places).
 */
export function SigningKeyAccess({
  account,
  space,
  places,
}: {
  account: string
  space: string
  /** Where this key would usually need to write (the host's collections), offered first. */
  places: {label: string; id: UnpackedHypermediaId}[]
}) {
  const accountUid = useAccountUid()
  const client = useUniversalClient()
  const {onPushPublished} = useUniversalAppContext()
  const capabilities = useCapabilities(hmId(space))
  const scopes = keyWriteScopes(capabilities.data, account, space)
  const covers = (path: string[]) =>
    scopes.some((scope) => scope.length <= path.length && scope.every((segment, index) => path[index] === segment))
  const grant = useMutation({
    mutationFn: async (id: UnpackedHypermediaId) => {
      if (accountUid !== space) throw new Error('Only the owner of this space can grant write access here')
      if (!client.getSigner) throw new Error('Signing is unavailable')
      const path = id.path?.length ? '/' + id.path.join('/') : undefined
      await client.publish(
        await createCapability(
          {delegateUid: account, role: 'WRITER', path, label: 'Host key access'},
          client.getSigner(space),
        ),
      )
      invalidateQueries([queryKeys.CAPABILITIES, space])
      onPushPublished?.(hmId(space))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Could not grant access'),
  })
  const label = (path: string[]) =>
    path.length
      ? places.find((place) => (place.id.path ?? []).join('/') === path.join('/'))?.label ?? `/${path.join('/')}`
      : 'The whole space'
  const offered = places.filter((place) => !covers(place.id.path ?? []))
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <SizableText size="xs" color="muted">
        Can write:
      </SizableText>
      {capabilities.isLoading ? (
        <SizableText size="xs" color="muted">
          …
        </SizableText>
      ) : scopes.length ? (
        scopes.map((scope) => (
          <span key={scope.join('/') || '/'} className="bg-muted rounded-full px-2 py-0.5">
            {label(scope)}
          </span>
        ))
      ) : (
        <SizableText size="xs" color="muted">
          nothing yet
        </SizableText>
      )}
      {accountUid === space && offered.length ? (
        <OptionsDropdown
          ariaLabel="Add write access"
          button={
            <Button variant="ghost" size="xs" disabled={grant.isLoading}>
              <Plus className="size-3.5" />
              Add access
            </Button>
          }
          menuItems={offered.map((place) => ({
            key: place.id.id,
            label: place.label,
            icon: <Plus className="size-4" />,
            onClick: () => grant.mutate(place.id),
          }))}
        />
      ) : null}
    </div>
  )
}

/**
 * A host's key: who it is, what it may write, and what its holder can do with it. The key belongs
 * to this host alone, so there is no taking it off to use elsewhere: the holder renames it, or
 * deletes it from the server for good (`onDelete` removes it from the host, and the server then
 * deletes the key). Anyone who can write the host can export the key as a key file (`exportFrom`).
 */
export function SigningKeyRow({
  account,
  identity,
  serverUrl,
  space,
  places,
  badge,
  actions,
  onDelete,
  exportFrom,
}: {
  account: string
  /** The key among the keys the viewer holds on the server; looked up when not given. */
  identity?: SigningIdentity
  serverUrl: string | undefined
  space: string
  places: {label: string; id: UnpackedHypermediaId}[]
  badge?: string
  actions?: React.ReactNode
  /** Deletes the key. Offered only to its holder; absent when the viewer may not delete it. */
  onDelete?: () => void
  /** The host this key signs for, when the viewer can write it and so may export the key. */
  exportFrom?: string
}) {
  const accountUid = useAccountUid()
  const held = useSigningIdentities(serverUrl, accountUid)
  const mine = identity ?? held.data?.find((candidate) => candidate.accountId === account)
  const editDialog = useAppDialog(EditAgentAccountDialog)
  const exportDialog = useAppDialog(ExportSigningKeyDialog)
  const deleteDialog = useAppDialog(DeleteSigningKeyDialog, {isAlert: true})
  const keyName = mine?.label || abbreviateUid(account)
  return (
    <div className="group/key border-border bg-card grid gap-2 rounded-xl border px-4 py-3">
      {editDialog.content}
      {exportDialog.content}
      {deleteDialog.content}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <SigningKeyChip identity={mine} account={account} />
        </div>
        {badge ? (
          <span className="bg-primary/10 text-primary shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase">
            {badge}
          </span>
        ) : null}
        {actions}
        {mine ? (
          <Button
            variant="ghost"
            size="iconSm"
            className="text-muted-foreground"
            aria-label="Rename this key or change its picture"
            onClick={() => editDialog.open({serverUrl, selectedAccountId: accountUid, identity: mine})}
          >
            <Pencil className="size-3.5" />
          </Button>
        ) : null}
        {exportFrom ? (
          <Button
            variant="ghost"
            size="iconSm"
            className="text-muted-foreground"
            aria-label="Export this key"
            onClick={() => exportDialog.open({serverUrl, hostId: exportFrom, account, name: mine?.label, keyName})}
          >
            <Download className="size-3.5" />
          </Button>
        ) : null}
        {mine && onDelete ? (
          <Button
            variant="ghost"
            size="iconSm"
            className="text-muted-foreground hover:text-destructive"
            aria-label="Delete this key"
            onClick={() => deleteDialog.open({keyName, onConfirm: onDelete})}
          >
            <Trash2 className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <SigningKeyAccess account={account} space={space} places={places} />
    </div>
  )
}

/**
 * Exports a host's key as a key file, with an optional password that encrypts it. The file saves
 * from here, and the dialog closes once it has.
 */
export function ExportSigningKeyDialog({
  input,
  onClose,
}: {
  input: {serverUrl: string | undefined; hostId: string; account: string; name?: string; keyName: string}
  onClose: () => void
}) {
  const [password, setPassword] = useState('')
  const exportKey = useExportHostSigningKey(input.serverUrl, input.hostId)
  return (
    <form
      className="grid gap-4"
      data-testid="export-signing-key"
      onSubmit={async (event) => {
        event.preventDefault()
        try {
          const file = await exportKey.mutateAsync({
            account: input.account,
            password: password || undefined,
            name: input.name,
          })
          saveTextFile(file.fileName, file.json)
          onClose()
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Could not export the key')
        }
      }}
    >
      <DialogTitle>Export “{input.keyName}”</DialogTitle>
      <DialogDescription>
        The key file is the account: whoever has it can publish as this account from anywhere, so keep it somewhere
        safe. The server keeps its copy and goes on signing with it.
      </DialogDescription>
      <label className="grid gap-1.5">
        <SizableText size="sm" weight="medium">
          Password
        </SizableText>
        <Input
          type="password"
          autoComplete="new-password"
          autoFocus
          placeholder="Password to encrypt the file"
          aria-label="Password to encrypt the key file"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <SizableText size="xs" color="muted">
          {password
            ? 'The file can only be opened with this password.'
            : 'Without a password, anyone who gets the file can use the key.'}
        </SizableText>
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="default" disabled={exportKey.isLoading}>
          {exportKey.isLoading ? 'Exporting…' : password ? 'Export key file' : 'Export without a password'}
        </Button>
      </div>
    </form>
  )
}

/** Confirms deleting a host's key. Used with `useAppDialog(…, {isAlert: true})`: it renders inside
 * an AlertDialog root, so it uses the AlertDialog parts. */
export function DeleteSigningKeyDialog({
  input,
  onClose,
}: {
  input: {keyName: string; onConfirm: () => void}
  onClose: () => void
}) {
  return (
    <div className="grid gap-4" data-testid="delete-signing-key">
      <AlertDialogTitle>Delete “{input.keyName}”?</AlertDialogTitle>
      <AlertDialogDescription>
        The server deletes this key for good: nothing can publish as this account again, unless you kept an exported key
        file. What it already published stays.
      </AlertDialogDescription>
      <AlertDialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          onClick={() => {
            input.onConfirm()
            onClose()
          }}
        >
          Delete key
        </Button>
      </AlertDialogFooter>
    </div>
  )
}
