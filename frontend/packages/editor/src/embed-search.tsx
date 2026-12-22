import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getDocumentTitle, useContainingDocumentId} from '@shm/shared'
import {getContactMetadata} from '@shm/shared/content'
import {EntityKindFilter, SearchType} from '@shm/shared/client/.generated/entities/v1alpha/entities_pb'
import {deriveDocumentType} from '@shm/shared/models/document-machine'
import {useSelectedAccountContacts} from '@shm/shared/models/contacts'
import {useAccount, useResource, useSelectedAccountId, useSpacesHomeMetadata} from '@shm/shared/models/entity'
import {useInlineMentions} from '@shm/shared/models/inline-mentions'
import {useInteractionSummary} from '@shm/shared/models/interaction-summary'
import {useSearch} from '@shm/shared/models/search'
import {hmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {useDebounce} from '@shm/shared/utils/use-debounce'
import {Button} from '@shm/ui/button'
import {HMIcon} from '@shm/ui/hm-icon'
import {AutocompleteResults} from '@shm/ui/mention-results'
import {highlightSearchMatch, SearchField} from '@shm/ui/search'
import {FileText, Grid3X3, X} from 'lucide-react'
import {type RefObject, useEffect, useId, useRef, useState} from 'react'
import type {EmbedResolveResult} from './embed-url'

type Target = {id: UnpackedHypermediaId; title: string; path?: string[]}
export type ResolveUrl = (url: string) => Promise<EmbedResolveResult>
const isUrl = (value: string) => /^(hm|https?):\/\//i.test(value.trim())

/** Resolve a preview only. A pause while entering a URL must never commit a partial address. */
function useUrlPreview(input: string, resolve: ResolveUrl) {
  const url = useDebounce(input, 200)
  const [result, setResult] = useState<{url: string; id?: UnpackedHypermediaId; error?: string}>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!url || url !== input) return
    let cancelled = false
    resolve(url)
      .then((value) => {
        if (cancelled) return
        const id = 'url' in value ? unpackHmId(value.url) : null
        setResult(
          id
            ? {url, id}
            : {
                url,
                error: value.kind === 'error' ? 'Could not reach this space.' : 'Enter a valid Seed document link.',
              },
        )
      })
      .catch(() => {
        if (!cancelled) setResult({url, error: 'Could not resolve this Seed link.'})
      })
    return () => {
      cancelled = true
    }
  }, [url, input, resolve, attempt])
  return {
    preview: input && result?.url === input ? result : undefined,
    retry() {
      setResult(undefined)
      setAttempt((n) => n + 1)
    },
  }
}

function documentDetails(children?: number) {
  return children == null ? 'Document' : `Document · ${children} sub-document${children === 1 ? '' : 's'}`
}

function DocumentIcon({collection = false}: {collection?: boolean}) {
  const Icon = collection ? Grid3X3 : FileText
  return (
    <span className="bg-brand/10 text-brand flex size-7 shrink-0 items-center justify-center rounded-md">
      <Icon className="size-4" />
    </span>
  )
}

function Suggestion({item, query, space}: {item: Target; query: string; space: boolean}) {
  const summary = useInteractionSummary(space ? undefined : item.id)
  const home = useSpacesHomeMetadata(space ? [] : [item.id.uid])
  return (
    <>
      {space ? <HMIcon id={item.id} name={item.title} size={26} /> : <DocumentIcon />}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold [&>span]:px-0">{highlightSearchMatch(item.title, query)}</span>
        <span className="text-muted-foreground truncate text-xs [&>span]:px-0">
          {space ? item.id.uid : documentDetails(summary.data?.children)}
          {!!item.path?.length && <> · {highlightSearchMatch(item.path.join(' / '), query)}</>}
        </span>
      </span>
      {!space && (
        <span className="bg-foreground/5 max-w-1/3 truncate rounded-full px-2 py-0.5 text-xs">
          {home.data[0]?.name || item.id.uid}
        </span>
      )}
    </>
  )
}

function Picker({
  field,
  inputRef,
  value,
  query,
  space,
  known,
  urlItem,
  urlError,
  retryUrl,
  onChange,
  onSelect,
  autoFocus,
}: {
  field: 'space' | 'document' | 'account'
  inputRef: RefObject<HTMLInputElement>
  value: string
  query: string
  space?: string
  known?: Target[]
  urlItem?: Target
  urlError?: string
  retryUrl: () => void
  onChange: (value: string) => void
  onSelect: (item: Target) => void
  autoFocus?: boolean
}) {
  const spaces = field === 'space'
  const accounts = field === 'account'
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(0)
  const listId = useId()
  const account = useSelectedAccountId()
  const text = query.trim()
  const keyword = useDebounce(text, 200)
  const url = !accounts && isUrl(text)
  const search = useSearch(keyword, {
    enabled: open && !accounts && !!keyword && !isUrl(keyword),
    iriFilter: !spaces && space ? `hm://${space}*` : undefined,
    includeBody: !spaces,
    perspectiveAccountUid: account ?? undefined,
    searchType: SearchType.SEARCH_KEYWORD,
    entityKindFilter: spaces
      ? [EntityKindFilter.ENTITY_KIND_SPACE]
      : [EntityKindFilter.ENTITY_KIND_DOCUMENT, EntityKindFilter.ENTITY_KIND_SPACE],
    pageSize: 50,
  })
  const mentions = useInlineMentions(accounts ? keyword : '', {
    enabled: open && (accounts || (!spaces && !text)),
    mode: accounts ? 'account' : 'document',
    siteUid: space || undefined,
    perspectiveAccountUid: account,
  })
  const loading = accounts
    ? keyword !== text || mentions.isFetching
    : url
      ? !urlItem && !urlError
      : text
        ? keyword !== text || search.isLoading
        : !spaces && mentions.isFetching
  const error = accounts ? mentions.isError : url ? !!urlError : text ? search.isError : !spaces && mentions.isError
  const items = new Map<string, Target>()
  if (accounts) {
    for (const item of mentions.suggestions) {
      if (item.type !== 'account') continue
      const id = hmId(item.id.uid, {path: [':profile']})
      items.set(id.uid, {id, title: item.title || id.uid})
    }
  } else if (url) {
    if (urlItem) items.set(urlItem.id.id, urlItem)
  } else {
    for (const item of known ?? []) {
      if ((item.title + ' ' + item.id.uid).toLowerCase().includes(text.toLowerCase()))
        items.set(spaces ? item.id.uid : item.id.id, item)
    }
    const candidates = text ? (keyword === text ? search.data?.entities : []) : spaces ? [] : mentions.suggestions
    for (const item of candidates ?? []) {
      // Search classifies a home document's title as a profile. Its UID
      // identifies the space, even when it isn't in our subscriptions.
      if (item.type !== 'document' && item.type !== 'profile') continue
      if (spaces && item.id.path?.length) continue
      if (!spaces && space && item.id.uid !== space) continue
      // Body search hits select the whole document. Only explicit URLs target a fragment.
      const id = hmId(item.id.uid, {path: item.id.path})
      const key = spaces ? id.uid : id.id
      if (!items.has(key)) items.set(key, {id, title: item.title || id.uid, path: item.parentNames})
    }
  }
  const results = Array.from(items.values())
  const active = Math.min(index, results.length - 1)
  function select(item: Target) {
    setOpen(false)
    onSelect(item)
  }
  function change(next: string) {
    setIndex(0)
    setOpen(true)
    onChange(next)
  }
  return (
    <div className="min-w-0">
      <SearchField
        loading={open && loading}
        inputProps={{
          id: listId + '-input',
          ref: inputRef,
          role: 'combobox',
          autoComplete: 'off',
          autoFocus,
          'aria-label': accounts ? 'Account' : spaces ? 'From' : 'Search documents',
          'aria-expanded': open,
          'aria-controls': open ? listId : undefined,
          'aria-activedescendant': open && !loading && active >= 0 ? `${listId}-${active}` : undefined,
          'aria-autocomplete': 'list',
          placeholder: accounts
            ? 'Search accounts'
            : spaces
              ? 'Search spaces or paste a link'
              : 'Search documents or paste a link',
          value,
          onChangeText: change,
          className: 'bg-muted h-11 rounded-lg md:text-base',
          onFocus: (event) => {
            if ((accounts || spaces) && !query) event.currentTarget.select()
            else setOpen(true)
          },
          onClick: (event) => {
            if ((accounts || spaces) && !query) event.currentTarget.select()
            setOpen(true)
          },
          onBlur: (event) => {
            if (!event.relatedTarget?.closest('[role=listbox]')) setOpen(false)
          },
          onKeyDown: (event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setOpen(true)
              const count = results.length
              if (count)
                setIndex(
                  !open && event.key === 'ArrowDown'
                    ? 0
                    : (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count,
                )
            } else if (event.key === 'Enter' && open) {
              event.preventDefault()
              if (!loading && !error && results[active]) select(results[active])
            }
          },
        }}
      >
        {value && (
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-1"
            aria-label={accounts ? 'Clear account' : spaces ? 'Clear space' : 'Clear search'}
            onClick={() => {
              change('')
              inputRef.current?.focus()
            }}
          >
            <X />
          </Button>
        )}
      </SearchField>
      {open && (
        <AutocompleteResults
          id={listId}
          label={accounts ? 'Accounts' : spaces ? 'Spaces' : 'Documents'}
          suggestions={results}
          selected={active}
          loading={loading}
          error={error}
          errorText={urlError || 'Could not load suggestions.'}
          onRetry={url ? retryUrl : () => void (text && !accounts ? search.refetch() : mentions.refetch())}
          onHighlight={setIndex}
          onSelect={select}
          className="mt-1 max-h-[min(12rem,26dvh)] w-full overscroll-contain rounded-lg shadow-none [&>button]:shrink-0"
          renderItem={(item) => (
            <Suggestion item={item} query={url ? '' : text} space={accounts || (spaces && !item.id.path?.length)} />
          )}
        />
      )}
    </div>
  )
}

export function useEmbedTarget(
  initialId: UnpackedHypermediaId | null,
  resolveUrl: ResolveUrl,
  allowCurrent = false,
  onChoose: () => void,
  initialAccountUid?: string | null,
) {
  const container = useContainingDocumentId()
  const current = container?.uid
  const account = useSelectedAccountId()
  const contacts = useSelectedAccountContacts()
  const [space, setSpace] = useState(initialId?.uid ?? current ?? account ?? '')
  const [fromText, setFromText] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [selection, setSelection] = useState<Target | null>(initialId ? {id: initialId, title: ''} : null)
  const fromUrl = isUrl(fromText ?? '')
  const address = initialAccountUid ? '' : fromUrl ? fromText! : isUrl(text) ? text : ''
  const {preview, retry} = useUrlPreview(address.trim(), resolveUrl)
  const profile = useAccount(initialAccountUid)
  const resource = useResource(initialAccountUid ? null : address ? preview?.id : selection?.id)
  const doc = resource.data?.type === 'document' ? resource.data.document : undefined
  const urlItem = preview?.id
    ? {
        id: preview.id,
        title: (doc && getDocumentTitle(doc)) || preview.id.path?.at(-1) || preview.id.uid,
        path: preview.id.path?.slice(0, -1),
      }
    : undefined
  const target = initialAccountUid ? selection : fromText && !fromUrl ? null : address ? urlItem : selection
  const title =
    (doc && getDocumentTitle(doc)) ||
    target?.title ||
    (initialAccountUid && getContactMetadata(initialAccountUid, profile.data?.metadata, contacts.data).name) ||
    target?.id.path?.at(-1) ||
    target?.id.uid ||
    ''
  const uids = Array.from(
    new Set(
      [
        current,
        account,
        space,
        target?.id.uid,
        ...(contacts.data ?? []).filter((c) => c.subscribe?.site).map((c) => c.subject),
      ].filter((uid): uid is string => !!uid),
    ),
  )
  const metadata = useSpacesHomeMetadata(initialAccountUid ? [] : uids)
  const known = uids.map((uid, i) => ({id: hmId(uid), title: metadata.data[i]?.name || uid}))
  const from = useRef<HTMLInputElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [focusSearch, setFocusSearch] = useState(false)
  const summary = useInteractionSummary(initialAccountUid ? undefined : selection?.id)
  const viewSelector = useRef<HTMLDivElement>(null)
  const isComment = resource.data?.type === 'comment'
  const isCollection = !!doc && !!target && deriveDocumentType(doc.content, target.id) === 'collection'
  const children = summary.data?.children
  const collectionLabel =
    children == null ? 'Collection' : 'Collection · ' + children + (children === 1 ? ' document' : ' documents')

  function chooseDocument(item: Target) {
    onChoose()
    setSelection(item)
    setFocusSearch(false)
    setText('')
    setFromText(null)
    if (space || fromUrl) setSpace(item.id.uid)
    viewSelector.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus()
  }

  const fields = initialAccountUid ? (
    <div className="space-y-1">
      <div>Account</div>
      <Picker
        field="account"
        inputRef={from}
        value={selection ? title : text}
        query={text}
        retryUrl={retry}
        onChange={(value) => {
          setSelection(null)
          setText(value)
        }}
        onSelect={chooseDocument}
      />
    </div>
  ) : (
    <>
      <div className="space-y-1">
        <div>From</div>
        <Picker
          field="space"
          inputRef={from}
          known={known}
          query={fromText ?? ''}
          value={fromText ?? known.find((item) => item.id.uid === (urlItem?.id.uid ?? space))?.title ?? ''}
          urlItem={fromUrl ? urlItem : undefined}
          urlError={preview?.error}
          retryUrl={retry}
          onChange={(value) => {
            setFromText(value)
            if (isUrl(value)) {
              setSelection(null)
              setText('')
            }
            if (!value) setSpace('')
          }}
          onSelect={(item) => {
            if (fromUrl && (item.id.path?.length || item.id.blockRef)) return chooseDocument(item)
            setSpace(item.id.uid)
            setFromText(null)
            if (selection?.id.uid === item.id.uid) return
            setSelection(null)
            setText(fromUrl ? fromText!.trim() : '')
            setFocusSearch(true)
            search.current?.focus()
          }}
        />
      </div>
      {selection ? (
        <div className="bg-muted flex min-h-12 items-center gap-3 rounded-lg border px-3 py-1.5">
          <DocumentIcon collection={isCollection} />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5 sm:flex-row sm:items-center sm:gap-2">
            <span className="max-w-full flex-1 truncate text-base font-semibold">{title}</span>
            <span className="text-muted-foreground sm:bg-popover max-w-full truncate text-xs sm:rounded-full sm:border sm:px-2.5 sm:py-0.5">
              {isComment ? 'Comment' : isCollection ? collectionLabel : documentDetails(children)}
            </span>
          </div>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Clear document"
            onClick={() => {
              setSelection(null)
              setFocusSearch(true)
            }}
          >
            <X />
          </Button>
        </div>
      ) : (
        <Picker
          field="document"
          known={
            allowCurrent && container && (!space || space === current)
              ? [{id: hmId(container.uid, {path: container.path}), title: 'This document'}]
              : undefined
          }
          inputRef={search}
          space={space}
          value={text}
          query={text}
          urlItem={!fromUrl ? urlItem : undefined}
          urlError={preview?.error}
          retryUrl={retry}
          autoFocus={focusSearch}
          onChange={(value) => {
            setFromText(null)
            setText(value)
          }}
          onSelect={chooseDocument}
        />
      )}
    </>
  )
  return {
    fields,
    pendingUrl: !!address,
    from,
    viewSelector,
    target,
    title,
    isComment,
    isCollection,
    version: doc?.version,
    loading: resource.isInitialLoading,
    chooseDocument,
  }
}
