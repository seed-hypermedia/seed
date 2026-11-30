import type {CreateAgent} from '@seed-hypermedia/apps-protocol'
import type {DocumentDestinationSubmitInput} from '../document-destination-dialog'
import {AgentMountDestination, findFreeAgentMountPath, prepareAgentMount, type PreparedAgentMount} from './mount'
import {type AgentModelRef, type ModelProviderType, type SigningIdentity} from './client'
import {
  prefetchAgentDetail,
  useAgentServerHealth,
  useCreateAgent,
  useCreateSigningIdentity,
  useDeleteModelProvider,
  useDeleteSigningIdentity,
  useModelProviders,
  useProviderModels,
  useRefreshProviderModels,
  useSaveModelProvider,
  useRememberAgentServer,
  useUpdateSigningIdentity,
} from './models'
import {useNavigate} from './navigation'
import {CreateServerChoice, useCreateServerChoice} from './server-picker'
import {AgentWriteScopePicker, grantAgentWriteAccess, type AgentWriteScope} from './write-access'
import type {HMBlockNode, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {getDocumentTitle} from '@shm/shared/content'
import {useResource} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useQueryClient} from '@shm/shared/models/query-client'
import {useUniversalAppContext, useUniversalClient} from '@shm/shared/routing'
import {Button} from '@shm/ui/button'
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@shm/ui/components/alert-dialog'
import {DialogDescription, DialogTitle} from '@shm/ui/components/dialog'
import {Input} from '@shm/ui/components/input'
import {SigningIdentityIcon} from './signing-identity-icon'
import {AVATAR_IMAGE_POLICY, IMAGE_FILE_ACCEPT, processImage} from '@shm/ui/image-processing'
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from '@shm/ui/select-dropdown'
import {Spinner} from '@shm/ui/spinner'
import {Notice} from '@shm/ui/notice'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {useAppDialog} from '@shm/ui/universal-dialog'
import {Camera, ChevronDown, ChevronRight, Copy, Plus, RefreshCw, Trash2} from 'lucide-react'
import {useEffect, useRef, useState} from 'react'
import {generateAgentName} from './agent-name'
import {DEFAULT_AGENT_TOOLS} from './agent-tools'
import {ProviderModelSelect} from './provider-model-select'
import {curateProviderModels, modelLabel, pickDefaultEnabledModels, pickDefaultProviderModel} from './model-utils'
import {describeAgentError} from './errors'
import {promptBlocksForRequest} from './prompt-editor'
import {ProviderIcon} from './provider-icons'
import {isSubscriptionSignInAvailable, SubscriptionSignIn} from './provider-oauth'
import {PROVIDER_METADATA, PROVIDER_TYPE_ORDER, providerLabel} from './provider-registry'

/**
 * A new agent's default system prompt is a single Embed of the Agent Guide rather than inline text, so every new
 * agent picks up the current published guidance. The app environment names the guide (`defaultPromptUrl` in health).
 */
export function defaultAgentSystemPrompt(url: string): HMBlockNode[] {
  return [
    {
      block: {
        id: 'default-skill',
        type: 'Embed',
        text: '',
        link: url,
        attributes: {childrenType: 'Group', view: 'Content'},
        annotations: [],
      },
    },
  ]
}

export function ModelProvidersDialog({
  input,
}: {
  input: {serverUrl: string; selectedAccountId: string | null | undefined}
  onClose: () => void
}) {
  const providers = useModelProviders(input.serverUrl, input.selectedAccountId)
  const deleteProvider = useDeleteModelProvider(input.serverUrl, input.selectedAccountId)
  const health = useAgentServerHealth(input.serverUrl)
  const addProviderDialog = useAppDialog(AddModelProviderDialog)

  async function handleDeleteProvider(name: string) {
    try {
      const result = await deleteProvider.mutateAsync(name)
      if (result._ !== 'DeleteModelProviderResponse') throw new Error('Unexpected delete response')
      toast.success('Model provider key deleted')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not delete model provider key')
    }
  }

  return (
    <div className="flex flex-col gap-5 sm:min-w-[460px]">
      <div className="flex flex-col gap-3">
        <DialogTitle>Model providers</DialogTitle>
        <DialogDescription>
          Model providers connect your agents to AI models like Claude, GPT, and Gemini. Add a provider to make its
          models available when configuring agents.
        </DialogDescription>
      </div>
      <div className="grid gap-3">
        {providers.data?.map((provider) => (
          <div key={provider.id} className="border-border flex flex-col gap-2 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <ProviderIcon type={provider.type as ModelProviderType} className="text-muted-foreground size-5" />
                <div className="flex flex-col gap-1.5">
                  <SizableText weight="bold">{provider.name}</SizableText>
                  <SizableText size="sm" color="muted">
                    {provider.authMode === 'subscription'
                      ? `${provider.type} · ${
                          PROVIDER_METADATA[provider.type as ModelProviderType]?.subscription?.label ?? 'subscription'
                        }`
                      : provider.type}
                  </SizableText>
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Delete ${provider.name} provider key`}
                onClick={() => void handleDeleteProvider(provider.name)}
                disabled={deleteProvider.isLoading}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
            {provider.authMode === 'subscription' && provider.authStatus === 'needs-login' ? (
              <div className="flex flex-col gap-2">
                <Notice size="sm" tone="warning" title="Sign-in expired">
                  Sign in again to keep using this provider.
                </Notice>
                {isSubscriptionSignInAvailable(provider.type as ModelProviderType, health.data) ? (
                  <SubscriptionSignIn
                    serverUrl={input.serverUrl}
                    selectedAccountId={input.selectedAccountId}
                    providerType={provider.type as ModelProviderType}
                    onConnected={() => toast.success('Signed in again')}
                  />
                ) : health.data?.subscriptionAuth === true ? (
                  <SizableText size="sm" color="muted">
                    Subscription sign-in is only available from the desktop app. Sign in again there, or delete this
                    provider and use an API key instead.
                  </SizableText>
                ) : (
                  <SizableText size="sm" color="muted">
                    This server no longer offers subscription sign-in. Delete this provider and use an API key instead.
                  </SizableText>
                )}
              </div>
            ) : null}
            <ProviderModelsDetails
              serverUrl={input.serverUrl}
              selectedAccountId={input.selectedAccountId}
              providerName={provider.name}
              providerType={provider.type}
            />
          </div>
        ))}
        {!providers.data?.length ? <SizableText color="muted">No providers configured yet.</SizableText> : null}
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => addProviderDialog.open(input)}>
          <Plus className="size-4" />
          Add provider
        </Button>
      </div>
      {addProviderDialog.content}
    </div>
  )
}

/**
 * The models a provider currently offers, as every model dropdown sees them, with
 * a refresh that bypasses both the client cache and the server's own caches (the
 * looked-up Codex client version, for subscription providers).
 */
function ProviderModelsDetails({
  serverUrl,
  selectedAccountId,
  providerName,
  providerType,
}: {
  serverUrl: string
  selectedAccountId: string | null | undefined
  providerName: string
  providerType: string
}) {
  const [expanded, setExpanded] = useState(false)
  const models = useProviderModels(serverUrl, selectedAccountId, providerName)
  const refresh = useRefreshProviderModels(serverUrl, selectedAccountId)
  const chatModels = curateProviderModels(models.data, providerType).all
  const error = refresh.error ?? models.error
  const notice = error ? describeAgentError(error, {failed: 'Couldn’t load models'}) : null

  async function handleRefresh() {
    try {
      const fresh = await refresh.mutateAsync(providerName)
      toast.success(`${providerName}: ${fresh.length} model${fresh.length === 1 ? '' : 's'} available`)
    } catch {
      // Shown inline below.
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {models.isLoading
            ? 'Loading models…'
            : models.data
              ? `${chatModels.length} model${chatModels.length === 1 ? '' : 's'} available`
              : 'Models'}
        </button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Refresh ${providerName} models`}
          onClick={() => void handleRefresh()}
          disabled={refresh.isLoading}
        >
          {refresh.isLoading ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </Button>
      </div>
      {notice && !refresh.isLoading ? (
        <Notice size="sm" tone={notice.tone} title={notice.title}>
          {notice.detail}
        </Notice>
      ) : null}
      {expanded && chatModels.length ? (
        <ul className="flex flex-col gap-0.5 pl-5">
          {chatModels.map((model) => (
            <li key={model.id}>
              <SizableText size="xs" color="muted">
                {modelLabel(model)}
              </SizableText>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function AddModelProviderDialog({
  input,
  onClose,
}: {
  input: {
    serverUrl: string
    selectedAccountId: string | null | undefined
    /** Called with the saved provider's name so openers (e.g. a provider dropdown) can auto-select it. */
    onSaved?: (providerName: string) => void
  }
  onClose: () => void
}) {
  return (
    <div className="flex flex-col gap-5 sm:min-w-[420px]">
      <div className="flex flex-col gap-3">
        <DialogTitle>Add model provider</DialogTitle>
        <DialogDescription>
          Connect with an API key (stored as an encrypted server-side secret) or a provider subscription sign-in.
        </DialogDescription>
      </div>
      <AddModelProviderForm
        serverUrl={input.serverUrl}
        selectedAccountId={input.selectedAccountId}
        onSaved={(providerName) => {
          input.onSaved?.(providerName)
          onClose()
        }}
        onCancel={onClose}
      />
    </div>
  )
}

/**
 * Provider type/name/API-key fields plus save logic, shared by the standalone
 * "Add model provider" dialog and the inline provider step of agent creation.
 */
function AddModelProviderForm({
  serverUrl,
  selectedAccountId,
  onSaved,
  onCancel,
  submitLabel = 'Save provider',
}: {
  serverUrl: string
  selectedAccountId: string | null | undefined
  /** Called with the saved provider's name (as stored, i.e. trimmed). */
  onSaved?: (providerName: string) => void
  onCancel?: () => void
  submitLabel?: string
}) {
  const activeQueryClient = useQueryClient()
  const saveProvider = useSaveModelProvider(serverUrl, selectedAccountId)
  const health = useAgentServerHealth(serverUrl)
  const [type, setType] = useState<ModelProviderType>('openai')
  const [name, setName] = useState(providerLabel('openai'))
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(PROVIDER_METADATA.openai.defaultBaseUrl)
  const [authMode, setAuthMode] = useState<'api-key' | 'subscription'>('api-key')
  const [oauthSecretName, setOauthSecretName] = useState<string | null>(null)

  const metadata = PROVIDER_METADATA[type]
  // Server opt-in *and* a platform that can catch the provider's localhost
  // redirect (desktop only) — see isSubscriptionSignInAvailable.
  const subscriptionAvailable = isSubscriptionSignInAvailable(type, health.data)
  const subscriptionMode = authMode === 'subscription' && subscriptionAvailable

  useEffect(() => {
    setName(providerLabel(type))
    setBaseUrl(PROVIDER_METADATA[type].defaultBaseUrl)
    setAuthMode('api-key')
    setOauthSecretName(null)
  }, [type])

  // Self-hosted/custom providers may run without a key; a custom endpoint must still
  // supply a base URL since it has no sensible default. Subscription mode needs a
  // completed sign-in instead of a key.
  const apiKeyOk = subscriptionMode ? Boolean(oauthSecretName) : !metadata.requiresApiKey || apiKey.trim().length > 0
  const baseUrlOk = subscriptionMode || !metadata.showBaseUrlField || baseUrl.trim().length > 0
  const canSubmit = !saveProvider.isLoading && apiKeyOk && baseUrlOk

  async function handleSave() {
    const providerName = name.trim()
    try {
      await saveProvider.mutateAsync({
        type,
        name,
        apiKey: subscriptionMode ? '' : apiKey,
        baseUrl: !subscriptionMode && metadata.showBaseUrlField ? baseUrl.trim() : undefined,
        oauthSecretName: subscriptionMode && oauthSecretName ? oauthSecretName : undefined,
      })
      setApiKey('')
      // Refetch provider lists before reporting the save: callers auto-select the
      // new provider, and their stale-selection resets would otherwise clobber a
      // name the (still stale) list doesn't contain yet.
      await activeQueryClient.refetchQueries({queryKey: ['agents', 'providers']}).catch(() => {})
      toast.success('Model provider saved')
      onSaved?.(providerName)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save model provider')
    }
  }

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (!canSubmit) return
        void handleSave()
      }}
    >
      <label className="flex flex-col gap-1">
        <SizableText size="sm" weight="bold">
          Provider
        </SizableText>
        <Select value={type} onValueChange={(value) => setType(value as ModelProviderType)}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PROVIDER_TYPE_ORDER.map((providerType) => (
              <SelectItem key={providerType} value={providerType}>
                <span className="flex items-center gap-2">
                  <ProviderIcon type={providerType} className="size-4" />
                  {PROVIDER_METADATA[providerType].label}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1">
        <SizableText size="sm" weight="bold">
          Provider Label
        </SizableText>
        <Input value={name} onChange={(event) => setName(event.target.value)} placeholder={metadata.label} />
      </label>
      {metadata.subscription && subscriptionAvailable ? (
        <div className="flex flex-col gap-1">
          <SizableText size="sm" weight="bold">
            Authentication
          </SizableText>
          <div className="border-border flex gap-1 self-start rounded-lg border p-1" role="radiogroup">
            <Button
              type="button"
              size="sm"
              variant={authMode === 'api-key' ? 'secondary' : 'ghost'}
              aria-checked={authMode === 'api-key'}
              role="radio"
              onClick={() => setAuthMode('api-key')}
            >
              API key
            </Button>
            <Button
              type="button"
              size="sm"
              variant={authMode === 'subscription' ? 'secondary' : 'ghost'}
              aria-checked={authMode === 'subscription'}
              role="radio"
              onClick={() => setAuthMode('subscription')}
            >
              {metadata.subscription.label}
            </Button>
          </div>
        </div>
      ) : null}
      {!subscriptionMode && metadata.showBaseUrlField ? (
        <label className="flex flex-col gap-1">
          <SizableText size="sm" weight="bold">
            Base URL
          </SizableText>
          <Input
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={metadata.defaultBaseUrl || 'https://my-llm.example.com/v1'}
          />
        </label>
      ) : null}
      {subscriptionMode ? (
        <SubscriptionSignIn
          serverUrl={serverUrl}
          selectedAccountId={selectedAccountId}
          providerType={type}
          connectedSecretName={oauthSecretName ?? undefined}
          onConnected={setOauthSecretName}
        />
      ) : (
        <label className="flex flex-col gap-1">
          <SizableText size="sm" weight="bold">
            {metadata.requiresApiKey ? 'API key' : 'API key (optional)'}
          </SizableText>
          <Input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
        </label>
      )}
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button variant="default" type="submit" disabled={!canSubmit}>
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}

/** Renames a single agent account and/or uploads a new profile photo. */
export function EditAgentAccountDialog({
  onClose,
  input,
}: {
  onClose: () => void
  input: {serverUrl: string | undefined; selectedAccountId: string | null | undefined; identity: SigningIdentity}
}) {
  const {identity} = input
  const updateIdentity = useUpdateSigningIdentity(input.serverUrl, input.selectedAccountId)
  const [label, setLabel] = useState(identity.label || identity.accountId || identity.name)
  const [iconFile, setIconFile] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [processingIcon, setProcessingIcon] = useState(false)
  // Release the object URL when the dialog unmounts or the preview is replaced.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  async function handleSave() {
    if (processingIcon) return
    const nextLabel = label.trim()
    if (!nextLabel) {
      toast.error('Account name is required')
      return
    }
    try {
      const icon = iconFile
        ? {
            data: new Uint8Array(await iconFile.arrayBuffer()),
            mimeType: iconFile.type || undefined,
            fileName: iconFile.name,
          }
        : undefined
      const result = await updateIdentity.mutateAsync({name: identity.name, label: nextLabel, icon})
      if (result._ !== 'UpdateSigningIdentityResponse') throw new Error('Unexpected update response')
      toast.success('Agent account updated')
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not update agent account')
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      <DialogTitle>Edit agent account</DialogTitle>
      <div className="flex items-center gap-3">
        <label
          className="group/icon relative shrink-0 cursor-pointer overflow-hidden rounded-full"
          style={{width: 48, height: 48}}
          aria-label="Upload account photo"
        >
          <input
            type="file"
            accept={IMAGE_FILE_ACCEPT}
            disabled={updateIdentity.isLoading || processingIcon}
            className="absolute inset-0 z-10 cursor-pointer opacity-0 disabled:cursor-default"
            onChange={async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                setProcessingIcon(true)
                try {
                  const icon = await processImage(file, AVATAR_IMAGE_POLICY)
                  setIconFile(icon)
                  setPreviewUrl(URL.createObjectURL(icon))
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : 'Could not process account icon')
                } finally {
                  setProcessingIcon(false)
                }
              }
            }}
          />
          <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center bg-black/40 opacity-0 group-hover/icon:opacity-100">
            <Camera className="size-4 text-white" />
          </div>
          {previewUrl ? (
            <img src={previewUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <SigningIdentityIcon identity={identity} name={label} size={48} />
          )}
        </label>
        <Input
          autoFocus
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Account name"
          onKeyDown={(event) => {
            if (event.key === 'Enter') void handleSave()
          }}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="default"
          onClick={() => void handleSave()}
          disabled={updateIdentity.isLoading || processingIcon || !label.trim()}
        >
          {updateIdentity.isLoading ? <Spinner /> : null}
          Save
        </Button>
      </div>
    </div>
  )
}

/** Confirms deleting a key from the server for good. */
export function DeleteAgentAccountDialog({
  onClose,
  input,
}: {
  onClose: () => void
  input: {serverUrl: string; selectedAccountId: string | null | undefined; name: string; label: string}
}) {
  const deleteIdentity = useDeleteSigningIdentity(input.serverUrl, input.selectedAccountId)

  async function handleConfirm() {
    try {
      const result = await deleteIdentity.mutateAsync(input.name)
      if (result._ !== 'DeleteSigningIdentityResponse') throw new Error('Unexpected delete response')
      toast.success('Key deleted')
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not delete the key')
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      <AlertDialogTitle>Delete the key “{input.label}”?</AlertDialogTitle>
      <AlertDialogDescription>
        The server deletes this key for good. Nothing can publish as this account again, unless you kept an exported key
        file. What it already published stays.
      </AlertDialogDescription>
      <div className="flex justify-end gap-2">
        <AlertDialogCancel asChild>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          disabled={deleteIdentity.isLoading}
          onClick={() => void handleConfirm()}
        >
          Delete account
        </AlertDialogAction>
      </div>
    </div>
  )
}

export function CreateAgentDialog({
  input,
  onClose,
}: {
  input: {
    /** Servers offered by name (see `useAgentServerOptions`); any other can be entered by URL. */
    serverUrls: string[]
    selectedAccountId: string | null | undefined
    /**
     * Parent document the agent is created under, when opened from a document's New menu or the
     * file browser. The agent's path is derived from its name. Without a location (the Agents
     * page, the assistant sidebar) the dialog asks for one before creating.
     */
    location?: UnpackedHypermediaId
    /**
     * Where to land after creation. The default navigates to the new agent's full page; the
     * assistant sidebar passes a handler that selects the agent in place instead, so creating an
     * agent from the sidebar keeps the user in the sidebar.
     */
    onCreated?: (created: {serverUrl: string; agentId: string}) => void
  }
  onClose: () => void
}) {
  const preparedMount = useRef<{to: UnpackedHypermediaId; mount: PreparedAgentMount} | null>(null)
  // A published mount document names its server; a late-resolving default must not move it.
  const {serverUrl: selectedServerUrl, setServerUrl: setSelectedServerUrl} = useCreateServerChoice(
    input.serverUrls,
    !!preparedMount.current,
  )
  const rememberServer = useRememberAgentServer()
  const providers = useModelProviders(selectedServerUrl, input.selectedAccountId)
  const createAgent = useCreateAgent(selectedServerUrl, input.selectedAccountId)
  const createSigningIdentity = useCreateSigningIdentity(selectedServerUrl, input.selectedAccountId)
  const navigate = useNavigate()
  const client = useUniversalClient()
  const {onPushPublished} = useUniversalAppContext()
  const [providerName, setProviderName] = useState('')
  const providerModels = useProviderModels(selectedServerUrl, input.selectedAccountId, providerName)
  const selectedProviderType = providers.data?.find((provider) => provider.name === providerName)?.type
  const addProviderDialog = useAppDialog(AddModelProviderDialog)
  const [name, setName] = useState(generateAgentName)
  const [model, setModel] = useState('')
  const [enabledModels, setEnabledModels] = useState<AgentModelRef[]>([])
  const health = useAgentServerHealth(selectedServerUrl)
  // Servers from before `defaultPromptUrl` resolve this address to their docs space.
  const defaultPromptUrl = health.data?.defaultPromptUrl ?? 'hm://hyper.media/agent/guide'
  const [choosingLocation, setChoosingLocation] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const location = useResource(input.location)
  const locationTitle =
    location.data?.type === 'document' ? getDocumentTitle(location.data.document) : input.location?.path?.at(-1)
  const signingKey = useRef<string>()
  const signingAccountId = useRef<string>()
  // What the agent may write where its document lives; granted as a WRITER capability once created.
  const [writeScope, setWriteScope] = useState<AgentWriteScope>('document')
  // Only the space owner can grant; a location elsewhere (or one chosen later) leaves it to them.
  const canGrantWrite = !input.location || input.location.uid === input.selectedAccountId
  const pendingCreation = useRef<Omit<CreateAgent, '_'>>()
  // The dialog focuses its first control when it opens; the name is what to type first.
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const timer = setTimeout(() => nameInput.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])

  // Checked quick-switch entries name providers on one server; a server switch drops them.
  useEffect(() => {
    setEnabledModels([])
  }, [selectedServerUrl])

  useEffect(() => {
    // A refetching list may be stale (e.g. right after adding a provider that was just
    // auto-selected), so only a settled list may override the current selection.
    if (providers.isFetching) return
    const firstProvider = providers.data?.[0]?.name || ''
    if (!providers.data?.some((provider) => provider.name === providerName)) {
      setProviderName(firstProvider)
      setModel('')
    }
  }, [providerName, providers.data, providers.isFetching])

  useEffect(() => {
    const defaultModel = pickDefaultProviderModel(providerModels.data, selectedProviderType)?.id || ''
    const modelIsDiscovered = providerModels.data?.some((providerModel) => providerModel.id === model)
    if (model && (selectedProviderType === 'custom' || modelIsDiscovered)) return
    setModel(defaultModel)
    // Applying the provider's default also checks its preferred quick-switch models (e.g. the
    // ChatGPT subscription's Astra and Luna beside Sol); anything already checked stays.
    const defaults = pickDefaultEnabledModels(providerModels.data, selectedProviderType)
    if (!defaults.length || !providerName) return
    setEnabledModels((current) => [
      ...current,
      ...defaults
        .filter((entry) => !current.some((item) => item.provider === providerName && item.model === entry.id))
        .map((entry) => ({provider: providerName, model: entry.id})),
    ])
  }, [model, providerModels.data, providerName, selectedProviderType])

  async function handleCreateAgent(
    destination: Pick<DocumentDestinationSubmitInput, 'to' | 'name'>,
    mount: NonNullable<CreateAgent['mount']>,
  ) {
    if (pendingCreation.current && pendingCreation.current.mount?.documentId !== mount.documentId) {
      throw new Error('Retry at the original location to finish creating this agent.')
    }
    const agentName = destination.name?.trim() || name.trim()
    if (!agentName) throw new Error('Agent name is required')
    if (!signingKey.current) {
      const identity = await createSigningIdentity.mutateAsync(agentName)
      if (identity._ !== 'CreateSigningIdentityResponse') throw new Error('Unexpected account response')
      signingKey.current = identity.identity.name
      signingAccountId.current = identity.identity.accountId
    }
    // Retain the exact request and identity across retries, including a lost success response.
    // Deleting the key on a transport error could break an agent the server already created.
    // Reasoning and thoroughness stay at the server defaults; the agent's Settings tab adjusts them.
    pendingCreation.current ??= {
      definition: {
        name: agentName,
        systemPrompt: promptBlocksForRequest(defaultAgentSystemPrompt(defaultPromptUrl)),
        modelProvider: providerName,
        model,
        ...(enabledModels.length ? {enabledModels} : {}),
        tools: DEFAULT_AGENT_TOOLS,
        signingKey: signingKey.current,
        signingKeys: [signingKey.current],
        metadata: {createdFrom: 'desktop-agents-page'},
      },
      mount,
      clientRequestId: crypto.randomUUID(),
    }
    const result = await createAgent.mutateAsync(pendingCreation.current)
    if (result._ !== 'CreateAgentResponse' || result.agentId !== mount.documentId) {
      throw new Error('This app environment must be updated to support creating mounted agents.')
    }
    // The agent now lives there: keep listing that server, and offer it first next time.
    rememberServer.mutate(selectedServerUrl)
    await grantChosenWriteAccess(destination.to)
    await prefetchAgentDetail(selectedServerUrl, input.selectedAccountId, result.agentId).catch(() => {})
  }

  /** Grants the chosen write scope at the agent's document. The agent exists either way, so a failure only warns. */
  async function grantChosenWriteAccess(to: UnpackedHypermediaId) {
    const agentAccountId = signingAccountId.current
    const ownerUid = input.selectedAccountId
    if (writeScope === 'none' || !agentAccountId || !ownerUid) return
    if (ownerUid !== to.uid) {
      toast.info('Only the owner of this space can give the agent write access. Ask them from its People tab.')
      return
    }
    try {
      await grantAgentWriteAccess({client, ownerUid, agentAccountId, docId: to, scope: writeScope})
      onPushPublished?.(hmId(to.uid))
    } catch (error) {
      toast.error(
        `The agent was created, but write access was not granted: ${
          error instanceof Error ? error.message : String(error)
        }. Grant it from its People tab.`,
      )
    }
  }

  function finishCreation(to: UnpackedHypermediaId) {
    onClose()
    if (input.onCreated) input.onCreated({serverUrl: selectedServerUrl, agentId: to.id})
    // A new agent opens on its Home: its document, with the box to start the first session.
    else navigate({key: 'document', id: to})
  }

  /** Creates the agent under `input.location` at a path derived from its name, retrying in place on failure. */
  async function createAtLocation() {
    const parent = input.location
    const accountUid = input.selectedAccountId
    if (!parent || !accountUid) return
    setCreating(true)
    setCreateError(null)
    try {
      // The first attempt fixes the path; a retry after a failed server action reuses the same
      // published document rather than publishing a second one.
      if (!preparedMount.current) {
        const to = await findFreeAgentMountPath(client, parent, name.trim())
        // The agent's document is its system prompt: it starts as an embed of the Agent Guide.
        const mount = await prepareAgentMount({
          client,
          accountUid,
          serverUrl: selectedServerUrl,
          to,
          name: name.trim(),
          content: defaultAgentSystemPrompt(defaultPromptUrl),
        })
        preparedMount.current = {to, mount}
      }
      const {to, mount} = preparedMount.current
      await client.publish({blobs: mount.blobs})
      invalidateQueries([queryKeys.ENTITY, to.id])
      invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, to.uid])
      onPushPublished?.(to)
      await handleCreateAgent({to, name: name.trim()}, {documentId: to.id, blobs: mount.blobs})
      toast.success('Agent created')
      finishCreation(to)
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'Could not create agent')
    } finally {
      setCreating(false)
    }
  }

  if (choosingLocation && input.selectedAccountId) {
    return (
      <AgentMountDestination
        accountUid={input.selectedAccountId}
        serverUrl={selectedServerUrl}
        name={name}
        content={defaultAgentSystemPrompt(defaultPromptUrl)}
        onClose={onClose}
        onSubmit={handleCreateAgent}
        onSuccess={({to}) => finishCreation(to)}
      />
    )
  }

  const serverSelector = (
    <CreateServerChoice
      options={input.serverUrls}
      value={selectedServerUrl}
      onChange={setSelectedServerUrl}
      // The published document names this server; a retry must create the agent there.
      locked={!!preparedMount.current}
    >
      {selectedServerUrl && health.isError ? (
        <Notice size="sm" tone="warning">
          Can’t reach this server right now.
        </Notice>
      ) : null}
    </CreateServerChoice>
  )

  // Force provider setup before agent creation when the selected server has
  // none configured. Saving one refetches `providers`, which transitions this
  // dialog to the regular agent creation form automatically.
  // A server that does not answer has no provider list to judge; the notice above says so instead.
  const needsProvider = !!selectedServerUrl && !providers.isLoading && !providers.isError && !providers.data?.length

  if (needsProvider) {
    return (
      <div className="flex flex-col gap-5 sm:min-w-[520px]">
        <DialogTitle>Create Agent</DialogTitle>
        {serverSelector}
        <div className="border-border bg-muted flex flex-col gap-4 rounded-lg border p-4">
          <DialogDescription>Add a model provider on this server before creating an agent.</DialogDescription>
          <AddModelProviderForm
            serverUrl={selectedServerUrl}
            selectedAccountId={input.selectedAccountId}
            onSaved={setProviderName}
            submitLabel="Add provider"
          />
        </div>
      </div>
    )
  }

  const canSubmit = !!input.selectedAccountId && !!selectedServerUrl && !!name.trim() && !!providerName && !!model

  return (
    <div className="flex flex-col gap-5 sm:min-w-[520px]">
      <div className="flex flex-col gap-3">
        <DialogTitle>Create Agent</DialogTitle>
        <DialogDescription>
          {input.location
            ? `The agent gets its own document in ${
                locationTitle ? `"${locationTitle}"` : 'this location'
              } and an account named after it, so it can publish Seed content.`
            : 'Configure your agent, then choose where its document will live. An account named after the agent is created automatically so it can publish Seed content.'}
        </DialogDescription>
      </div>
      {serverSelector}
      <label className="flex flex-col gap-1">
        <SizableText size="sm" weight="bold">
          Name
        </SizableText>
        <Input
          ref={nameInput}
          value={name}
          disabled={!!preparedMount.current}
          // The suggested name is selected, so typing replaces it.
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1">
        <SizableText size="sm" weight="bold">
          Model
        </SizableText>
        <ProviderModelSelect
          serverUrl={selectedServerUrl}
          accountUid={input.selectedAccountId}
          value={{provider: providerName, model}}
          onChange={(entry) => {
            setProviderName(entry.provider)
            setModel(entry.model)
            // Selecting implicitly checks the model, so anything the agent has used
            // stays in the header switcher until explicitly unchecked.
            setEnabledModels((current) =>
              current.some((item) => item.provider === entry.provider && item.model === entry.model)
                ? current
                : [...current, entry],
            )
          }}
          enabledModels={enabledModels}
          onToggleModel={(entry, enabled) =>
            setEnabledModels((current) => [
              ...current.filter((item) => !(item.provider === entry.provider && item.model === entry.model)),
              ...(enabled ? [entry] : []),
            ])
          }
          onAddProvider={() =>
            addProviderDialog.open({
              serverUrl: selectedServerUrl,
              selectedAccountId: input.selectedAccountId,
              onSaved: (nextProviderName) => {
                setProviderName(nextProviderName)
                setModel('')
              },
            })
          }
        />
      </label>
      <div className="flex flex-col gap-2">
        <SizableText size="sm" weight="bold">
          What can it write?
        </SizableText>
        <AgentWriteScopePicker value={writeScope} onChange={setWriteScope} disabled={!canGrantWrite || creating} />
        <SizableText size="xs" color="muted">
          {canGrantWrite
            ? 'You can give it more later from its People tab, but not take access back.'
            : 'Only the owner of this space can give the agent write access here.'}
        </SizableText>
      </div>
      {addProviderDialog.content}
      {createError ? <Notice tone="error">{createError}</Notice> : null}
      <div className="flex justify-end gap-2">
        {input.location ? (
          <Button variant="default" onClick={() => void createAtLocation()} disabled={!canSubmit || creating}>
            {creating ? <Spinner /> : null}
            {preparedMount.current ? 'Retry' : 'Create Agent'}
          </Button>
        ) : (
          <Button variant="ghost" onClick={() => setChoosingLocation(true)} disabled={!canSubmit}>
            Choose location
          </Button>
        )}
      </div>
    </div>
  )
}

/** Describes how the agent's account relates to the rename so the dialog can explain what happens. */
export type AgentAccountRenameStatus =
  | {kind: 'own'} // a dedicated account that will be renamed alongside the agent
  | {kind: 'shared'} // an account used by other agents, left untouched
  | {kind: 'none'} // no signing account linked

export function EditAgentNameDialog({
  input,
  onClose,
}: {
  input: {currentName: string; accountStatus: AgentAccountRenameStatus; onRename: (name: string) => Promise<void>}
  onClose: () => void
}) {
  const [name, setName] = useState(input.currentName)
  const [saving, setSaving] = useState(false)

  async function handleSave() {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('Agent name is required')
      return
    }
    setSaving(true)
    try {
      await input.onRename(trimmed)
      toast.success('Agent renamed')
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not rename agent')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-5 sm:min-w-[420px]"
      onSubmit={(event) => {
        event.preventDefault()
        if (saving) return
        void handleSave()
      }}
    >
      <div className="flex flex-col gap-3">
        <DialogTitle>Rename agent</DialogTitle>
        <DialogDescription>
          {input.accountStatus.kind === 'own'
            ? "The agent's account is renamed to match."
            : input.accountStatus.kind === 'shared'
              ? 'This agent shares its account with other agents, so the account keeps its name. Rename it separately from Manage accounts.'
              : 'This agent has no linked account to rename.'}
        </DialogDescription>
      </div>
      <label className="flex flex-col gap-1">
        <SizableText size="sm" weight="bold">
          Name
        </SizableText>
        <Input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Agent" />
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="default" type="submit" disabled={saving || !name.trim()}>
          Save
        </Button>
      </div>
    </form>
  )
}

const WHP_ENABLE_COMMAND = 'Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform'

/**
 * Shown when a Windows user tries to enable execute_code while the Windows Hypervisor Platform
 * feature is off (health codeExecReasonCode 'whp-disabled' from the local server). Explains the
 * one-time setup; after the required restart the tool unlocks on its own, so there is no
 * recheck button.
 */
export function EnableWindowsHypervisorDialog({onClose}: {input: Record<string, never>; onClose: () => void}) {
  async function copyCommand() {
    await navigator.clipboard.writeText(WHP_ENABLE_COMMAND)
    toast.success('Command copied')
  }

  return (
    <div className="flex max-w-lg flex-col gap-4">
      <div className="flex flex-col gap-2">
        <DialogTitle>Turn on Windows Hypervisor Platform</DialogTitle>
        <DialogDescription>
          Code execution runs this agent’s code inside an isolated virtual machine. That needs a built-in Windows
          feature that is currently turned off. Enabling it takes about two minutes and one restart.
        </DialogDescription>
      </div>

      <ol className="flex list-decimal flex-col gap-2 pl-5">
        <li>
          <SizableText size="sm">
            Press the Windows key and search for{' '}
            <SizableText size="sm" weight="bold" asChild>
              <span>Turn Windows features on or off</span>
            </SizableText>
            .
          </SizableText>
        </li>
        <li>
          <SizableText size="sm">
            Check{' '}
            <SizableText size="sm" weight="bold" asChild>
              <span>Windows Hypervisor Platform</span>
            </SizableText>{' '}
            in the list and click OK.
          </SizableText>
        </li>
        <li>
          <SizableText size="sm">Restart your PC — code execution unlocks automatically afterwards.</SizableText>
        </li>
      </ol>

      <div className="flex flex-col gap-1.5">
        <SizableText size="sm" color="muted">
          Prefer the terminal? Run this in PowerShell as Administrator, then restart:
        </SizableText>
        <div className="border-border bg-muted/40 flex items-center gap-2 rounded-lg border px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-xs">{WHP_ENABLE_COMMAND}</code>
          <Button variant="ghost" size="iconSm" aria-label="Copy command" onClick={() => void copyCommand()}>
            <Copy className="size-3.5" />
          </Button>
        </div>
      </div>

      <SizableText size="xs" color="muted">
        If the feature is greyed out or missing, first enable hardware virtualization (Intel VT-x or AMD-V) in your PC’s
        BIOS/UEFI settings.
      </SizableText>

      <div className="flex justify-end">
        <Button variant="ghost" onClick={onClose}>
          Got it
        </Button>
      </div>
    </div>
  )
}
