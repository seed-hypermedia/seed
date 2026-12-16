import {useAppContext} from '@/app-context'
import appError from '@/errors'
import {domainResolver} from '@/grpc-client'
import {useConnectPeer} from '@/models/contacts'
import {readWebBrowserEnabled, useExperiments} from '@/models/experiments'
import {agentUrlToRoute, ipfsUrlToRoute, parseBrowserAddress} from '@/omnibar-url'
import {useSelectedAccountId} from '@/selected-account'
import {client} from '@/trpc'
import {parseDeepLink} from '@/utils/deep-links'
import {useTriggerWindowEvent} from '@/utils/window-events'
import {resolveHypermediaUrl} from '@seed-hypermedia/client'
import {SearchResult} from '@seed-hypermedia/client/editor-types'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {SearchType} from '@shm/shared/client/.generated/entities/v1alpha/entities_pb'
import {useRecents} from '@shm/shared/models/recents'
import {useSearch} from '@shm/shared/models/search'
import {createDocumentNavRoute, createInspectNavRoute, NavRoute} from '@shm/shared/routes'
import {
  extractViewTermFromUrl,
  isHypermediaScheme,
  isSiteProfileTab,
  packHmId,
  parseCustomURL,
  parseFragment,
  unpackHmId,
  viewTermToRouteKey,
} from '@shm/shared/utils/entity-id-url'
import {appRouteOfId, isHttpUrl, useNavRoute} from '@shm/shared/utils/navigation'
import {hypermediaUrlToRoute} from '@shm/shared/utils/url-to-route'
import {useDebounce} from '@shm/shared/utils/use-debounce'
import {Button} from '@shm/ui/button'
import {RecentSearchResultItem, SearchInput as SearchInputUI, SearchResultItem} from '@shm/ui/search'
import {Separator} from '@shm/ui/separator'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {useMutation} from '@tanstack/react-query'
import {forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState} from 'react'

export interface SearchInputHandle {
  handleArrowUp: () => void
  handleArrowDown: () => void
  handleEnter: () => void
}

export const SearchInput = forwardRef<
  SearchInputHandle,
  {
    onClose?: () => void
    allowWebURL?: boolean
    onSelect: ({id, route, webUrl}: {id?: UnpackedHypermediaId; route?: NavRoute; webUrl?: string}) => void
    /** When provided, use this value instead of internal state */
    externalSearch?: string
    /** Callback when search changes (for controlled mode) */
    onExternalSearchChange?: (value: string) => void
    /** Hide the input field (for when input is rendered externally) */
    hideInput?: boolean
    /** Callback when loading state changes */
    onLoadingChange?: (loading: boolean) => void
  }
>(function SearchInput(
  {onClose, onSelect, allowWebURL, externalSearch, onExternalSearchChange, hideInput = false, onLoadingChange},
  ref,
) {
  const [internalSearch, setInternalSearch] = useState('')
  const search = externalSearch !== undefined ? externalSearch : internalSearch
  const setSearch = onExternalSearchChange || setInternalSearch
  // Trim pasted whitespace for URL handling and search; the input still shows the raw text.
  const query = search.trim()
  const debouncedSearch = useDebounce(query, 200)
  const isSearchPending = query !== debouncedSearch

  const [focusedIndex, setFocusedIndex] = useState(0)
  const [actionPromise, setActionPromise] = useState<Promise<void> | null>(null)
  const handleUrl = useURLHandler()
  const recents = useRecents()
  const selectedAccountId = useSelectedAccountId()
  const triggerWindowEvent = useTriggerWindowEvent()

  const searchResults = useSearch(debouncedSearch, {
    includeBody: true,
    contextSize: 48 - debouncedSearch.length,
    perspectiveAccountUid: selectedAccountId ?? undefined,
    searchType: debouncedSearch.length < 3 ? SearchType.SEARCH_KEYWORD : SearchType.SEARCH_HYBRID,
    pageSize: 50,
  })

  const itemRefs = useRef<(HTMLDivElement | null)[]>([])
  let queryItem: null | SearchResult = useMemo(() => {
    if (
      isHypermediaScheme(debouncedSearch) ||
      debouncedSearch.startsWith('http://') ||
      debouncedSearch.startsWith('https://') ||
      debouncedSearch.startsWith('ipfs://') ||
      debouncedSearch.includes('.')
    ) {
      return {
        key: 'mtt-link',
        title: `Query ${query}`,
        onSelect: async () => {
          const deepLinkEvent = parseDeepLink(query)
          if (deepLinkEvent) {
            onClose?.()
            triggerWindowEvent(deepLinkEvent)
            return
          }

          // ipfs:// URLs: DAG-CBOR CIDs open in the blob editor, others in the inspector.
          const ipfsRoute = ipfsUrlToRoute(query)
          if (ipfsRoute) {
            onClose?.()
            onSelect({route: ipfsRoute})
            return
          }
          // Keep view suffixes and query state through the shared route parser.
          const directRoute = hypermediaUrlToRoute(query)
          if (directRoute) {
            onClose?.()
            onSelect({route: directRoute, id: unpackHmId(extractViewTermFromUrl(query).url) ?? undefined})
          } else if (query.startsWith('http://') || query.startsWith('https://') || query.includes('.')) {
            if (allowWebURL) {
              onSelect({webUrl: query})
            }

            setActionPromise(
              handleUrl(query)
                .then((navRoute) => {
                  if (navRoute) {
                    onClose?.()
                    onSelect({route: navRoute, webUrl: query})
                  }
                })
                .catch((error) => {
                  if (!allowWebURL) {
                    appError(`Launcher Error: ${error}`, {error})
                  }
                })
                .finally(() => {
                  setActionPromise(null)
                }),
            )
          }
        },
        onFocus: () => {
          setFocusedIndex(0)
        },
        onMouseEnter: () => {
          setFocusedIndex(0)
        },
      }
    }
    return null
  }, [debouncedSearch, query, triggerWindowEvent])

  const searchItems: SearchResult[] =
    searchResults?.data?.entities
      ?.sort((a, b) => {
        // Contacts/profiles first
        const aAccount = a.type === 'contact' || a.type === 'profile'
        const bAccount = b.type === 'contact' || b.type === 'profile'
        if (aAccount !== bAccount) return aAccount ? -1 : 1
        // Latest versions first
        const aLatest = a.id.latest ? 1 : 0
        const bLatest = b.id.latest ? 1 : 0
        if (aLatest !== bLatest) return bLatest - aLatest
        // Preserve backend score order
        return 0
      })
      ?.slice(0, 50)
      ?.map((item, index) => {
        const title = item.title || item.id.uid
        const route =
          item.type === 'contact' || item.type === 'profile'
            ? ({key: 'profile', id: item.id} as NavRoute)
            : item.type === 'comment' && item.commentId
              ? ({key: 'comments', id: item.id, openComment: item.commentId} as NavRoute)
              : appRouteOfId(item.id)
        const subtitle =
          item.type === 'contact' || item.type === 'profile'
            ? 'Profile'
            : item.type === 'comment'
              ? 'Comment'
              : 'Document'
        return {
          key: item.commentId ? `${packHmId(item.id)}:comments/${item.commentId}` : packHmId(item.id),
          title,
          path: item.parentNames,
          icon: item.icon,
          onFocus: () => {
            setFocusedIndex(index)
          },
          onMouseEnter: () => {
            setFocusedIndex(index)
          },
          onSelect: () => onSelect({id: item.id, route}),
          subtitle,
          searchQuery: item.searchQuery,
          versionTime: item.versionTime || '',
        }
      })
      .filter(Boolean) ?? []

  const route = useNavRoute()
  const docRoute = route?.key === 'document' ? route : null
  const recentItems =
    recents.data
      ?.filter(({id}) => {
        return !docRoute || id.id !== docRoute.id.id
      })
      .map(({id, name}, index) => {
        return {
          key: packHmId(id),
          title: name,
          id,
          path: id.path || [],
          subtitle: 'Document',
          onFocus: () => {
            setFocusedIndex(index)
          },
          onMouseEnter: () => {
            setFocusedIndex(index)
          },
          onSelect: () => {
            if (!id) {
              toast.error('Failed to open recent: ' + id + ' ' + name)
              return
            } else {
              onSelect({id: id, route: appRouteOfId(id)})
              setTimeout(() => onClose?.(), 100)
              return
            }
          },
        }
      }) || []
  const exploreItem: SearchResult = {
    key: 'explore-results',
    title: debouncedSearch ? `Explore results for “${debouncedSearch}”` : 'Explore',
    path: [],
    onFocus: () => {},
    onMouseEnter: () => {},
    onSelect: () => {
      onSelect({
        route: {
          key: 'explore',
          context: {type: 'node'},
          q: debouncedSearch || undefined,
        },
      })
    },
  }
  const isDisplayingRecents = !debouncedSearch.length
  const resultItems = isDisplayingRecents ? recentItems : [...(queryItem ? [queryItem] : []), ...searchItems]
  const footerItems = [exploreItem]
  const activeItems = [...resultItems, ...footerItems]

  // Expose keyboard handlers via ref
  const handleArrowUp = useCallback(() => {
    setFocusedIndex((prev) => (prev - 1 + activeItems.length) % activeItems.length)
  }, [activeItems.length])

  const handleArrowDown = useCallback(() => {
    setFocusedIndex((prev) => (prev + 1) % activeItems.length)
  }, [activeItems.length])

  const handleEnter = useCallback(() => {
    const item = activeItems[focusedIndex]
    if (item) {
      onClose?.()
      item.onSelect?.()
    }
  }, [activeItems, focusedIndex, onClose])

  useImperativeHandle(
    ref,
    () => ({
      handleArrowUp,
      handleArrowDown,
      handleEnter,
    }),
    [handleArrowUp, handleArrowDown, handleEnter],
  )

  const isLoading = (isSearchPending || searchResults.isFetching) && !isDisplayingRecents

  useEffect(() => {
    onLoadingChange?.(isLoading)
  }, [isLoading, onLoadingChange])

  useEffect(() => {
    if (focusedIndex >= activeItems.length) setFocusedIndex(0)
  }, [focusedIndex, activeItems])

  useEffect(() => {
    const el = itemRefs.current[focusedIndex]
    if (el) {
      el.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      })
    }
  }, [focusedIndex])

  const content = (
    <>
      {isDisplayingRecents ? (
        <>
          {recentItems.length ? (
            <SizableText size="xs" color="muted" className="text-sans! uppercase">
              RECENT DOCUMENTS
            </SizableText>
          ) : null}
        </>
      ) : null}
      {resultItems.length ? (
        resultItems.map((item, itemIndex) => {
          const activeItemIndex = itemIndex
          const sharedProps = {
            selected: focusedIndex === activeItemIndex,
            onFocus: () => setFocusedIndex(activeItemIndex),
            onMouseEnter: () => setFocusedIndex(activeItemIndex),
          }

          return (
            <div ref={(el) => (itemRefs.current[activeItemIndex] = el)} key={item.key} className="focus:outline-none">
              {isDisplayingRecents ? (
                <RecentSearchResultItem
                  item={{
                    ...item,
                    // key: item.id ? packHmId(item.id) : item.key,
                    path: item.path || [],
                    onFocus: sharedProps.onFocus,
                    onMouseEnter: sharedProps.onMouseEnter,
                    onSelect: () => item.onSelect?.(),
                  }}
                  selected={sharedProps.selected}
                />
              ) : (
                <SearchResultItem
                  item={{
                    ...item,
                    path: item.path || [],
                    onFocus: sharedProps.onFocus,
                    onMouseEnter: sharedProps.onMouseEnter,
                  }}
                  selected={sharedProps.selected}
                />
              )}
              {itemIndex !== resultItems.length - 1 ? <Separator /> : null}
            </div>
          )
        })
      ) : !isDisplayingRecents && !isSearchPending ? (
        <div className="my-4 flex items-center justify-center">
          <p className="text-muted-foreground text-sm">No results found.</p>
        </div>
      ) : null}
    </>
  )

  const searchFooter = (
    <div className="border-border space-y-1 border-t px-1 pt-1">
      {footerItems.map((item, index) => {
        const activeItemIndex = resultItems.length + index
        return (
          <div key={item.key} ref={(el) => (itemRefs.current[activeItemIndex] = el)}>
            <Button
              variant="ghost"
              size="sm"
              className={`text-primary h-7 w-full justify-start px-2 text-xs font-medium underline-offset-4 hover:underline ${
                focusedIndex === activeItemIndex ? 'bg-muted' : ''
              }`}
              onFocus={() => setFocusedIndex(activeItemIndex)}
              onMouseEnter={() => setFocusedIndex(activeItemIndex)}
              onClick={() => {
                onClose?.()
                item.onSelect?.()
              }}
            >
              {item.title}
            </Button>
          </div>
        )
      })}
    </div>
  )

  // When hideInput is true, just render the results without the input wrapper
  if (hideInput) {
    return (
      <div className="flex h-full w-full flex-col gap-2">
        <div className="max-h-[200px] min-h-0 flex-1 overflow-y-auto">{content || <p>working…</p>}</div>
        {searchFooter}
      </div>
    )
  }

  return (
    <SearchInputUI
      searchResults={activeItems || []}
      inputProps={{
        value: search,
        onChangeText: setSearch,
        disabled: !!actionPromise,
      }}
      loading={searchResults.isLoading}
      onArrowDown={() => {
        setFocusedIndex((prev) => (prev + 1) % activeItems.length)
      }}
      onArrowUp={() => {
        setFocusedIndex((prev) => (prev - 1 + activeItems.length) % activeItems.length)
      }}
      onEscape={() => {
        onClose?.()
      }}
      onEnter={() => {
        const item = activeItems[focusedIndex]
        if (item) {
          onClose?.()
          item.onSelect?.()
        }
      }}
      focusedIndex={focusedIndex}
    >
      {content || <p>working…</p>}
      {searchFooter}
    </SearchInputUI>
  )
})

/**
 * Apply view term to a resolved route (e.g., /:directory -> open Directory page)
 */
function applyViewTermToRoute(
  route: NavRoute,
  routeKey: ReturnType<typeof viewTermToRouteKey>,
  commentId?: string,
  accountUid?: string,
  activityFilter?: string,
  isInspect?: boolean,
  replyCommentId?: string,
  attributeKey?: string,
): NavRoute {
  if (route.key !== 'document') return route
  if (isInspect) {
    return createInspectNavRoute(
      route.id,
      routeKey,
      routeKey === 'activity' && activityFilter ? `activity/${activityFilter}` : null,
      commentId,
      accountUid,
    )
  }
  if (!routeKey) return route
  if (routeKey === 'comments' && commentId) {
    // On comment permalinks, ?v pins the comment version, not the document version
    return {
      key: 'comments',
      id: {...route.id, version: null, latest: true},
      openComment: commentId,
      openCommentVersion: route.id.version || undefined,
      replyCommentId,
    }
  }
  if (isSiteProfileTab(routeKey)) {
    return {key: 'site-profile', id: route.id, accountUid: accountUid || undefined, tab: routeKey}
  }
  if (routeKey === 'explore') {
    return {key: 'explore', context: {type: 'site', id: route.id}}
  }
  if (routeKey === 'metadata') {
    return {key: 'metadata', id: route.id, ...(attributeKey ? {attribute: attributeKey} : {})}
  }
  return {key: routeKey, id: route.id}
}

function useURLHandler() {
  const experiments = useExperiments()
  const {externalOpen} = useAppContext()
  const webQuery = useMutation({
    mutationFn: (input: {webUrl: string}) => client.webQuery.mutate(input),
  })
  const connect = useConnectPeer({
    onSuccess: () => {},
    onError: (err) => {
      console.error('Peer Connect Error:', err)
    },
  })

  const routeFromResolvedUrl = useCallback(
    (cleanUrl: string, result: Awaited<ReturnType<typeof resolveHypermediaUrl>>) => {
      const parsedUrl = parseCustomURL(cleanUrl)
      const fragment = parseFragment(parsedUrl?.fragment || '')
      const idFragment = {
        blockRef: fragment?.blockId || null,
        blockRange:
          fragment?.start !== undefined && fragment?.end !== undefined
            ? {start: fragment.start, end: fragment.end}
            : null,
      }

      if (!result) {
        return null
      }

      if (result.type === 'Comment' && result.target && result.hmId && result.hmId.path) {
        return {
          key: 'document',
          id: result.target,
          panel: {
            key: 'comments',
            id: result.target,
            openComment: `${result.hmId.uid}/${result.hmId.path.join('/')}`,
            ...idFragment,
          },
        } satisfies NavRoute
      }

      if (!result.hmId) {
        return null
      }

      if (result.panel) {
        return createDocumentNavRoute(
          {...result.hmId, ...idFragment},
          null,
          result.panel,
          null,
          null,
          null,
          parsedUrl?.query.reply,
        )
      }

      return appRouteOfId({...result.hmId, ...idFragment})
    },
    [],
  )

  return async (search: string): Promise<NavRoute | null> => {
    const httpSearch = isHttpUrl(search) ? search : `https://${search}`
    const existingRoute = hypermediaUrlToRoute(search) || hypermediaUrlToRoute(httpSearch)
    if (existingRoute) {
      return existingRoute
    }

    const agentRoute = agentUrlToRoute(httpSearch)
    if (agentRoute) {
      return agentRoute
    }

    // Extract view term (e.g., /:activity) before making request
    const {
      url: cleanUrl,
      isInspect,
      viewTerm,
      activityFilter,
      commentId,
      attributeKey,
      accountUid,
      agentView,
      agentSessionId,
      agentRunId,
      agentTriggerId,
      settingsTab,
    } = extractViewTermFromUrl(httpSearch)
    const routeKey = viewTermToRouteKey(viewTerm)
    const replyCommentId = parseCustomURL(cleanUrl)?.query.reply

    connect.mutate(cleanUrl)

    const directResult = await resolveHypermediaUrl(cleanUrl, {domainResolver}).catch(() => null)
    const directRoute = routeFromResolvedUrl(cleanUrl, directResult)
    if (directRoute) {
      if (
        directRoute.key === 'document' &&
        (agentView || (viewTerm === ':settings' && directRoute.id.path?.length && !settingsTab))
      ) {
        const query = new URL(httpSearch).searchParams
        return {
          ...directRoute,
          agentView: agentView || 'settings',
          agentSessionId,
          agentRunId,
          agentTriggerId: agentTriggerId || query.get('trigger') || undefined,
          agentMemoryPath: query.get('file') || undefined,
        }
      }
      return applyViewTermToRoute(
        directRoute,
        routeKey,
        commentId,
        accountUid,
        activityFilter,
        isInspect,
        replyCommentId,
        attributeKey,
      )
    }

    if (experiments.data?.webImporting) {
      const webResult = await webQuery.mutateAsync({webUrl: cleanUrl})
      if (webResult.hypermedia) {
        const resolvedWebRoute = routeFromResolvedUrl(
          webResult.hypermedia.url,
          await resolveHypermediaUrl(webResult.hypermedia.url, {domainResolver}),
        )
        if (resolvedWebRoute) {
          return applyViewTermToRoute(
            resolvedWebRoute,
            routeKey,
            commentId,
            accountUid,
            activityFilter,
            isInspect,
            replyCommentId,
            attributeKey,
          )
        }
        console.log('Failed to open this hypermedia content', webResult.hypermedia)
        toast.error('Failed to open this hypermedia content')
        return null
      }
      toast('Importing from the web')
    } else {
      // Not a Hypermedia document: an ordinary website opens the way any web link does.
      const webAddress = parseBrowserAddress(cleanUrl)
      if (!webAddress) {
        toast.error('Failed to fetch web link')
        return null
      }
      if (await readWebBrowserEnabled()) return {key: 'web', url: webAddress}
      externalOpen(webAddress)
      return null
    }
    throw new Error('Failed to fetch web link')
  }
}
