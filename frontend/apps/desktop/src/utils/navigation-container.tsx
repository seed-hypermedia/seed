import type {WindowNavigationCommit} from '../window-navigation-machine'
import {desktopUniversalClient} from '@/desktop-universal-client'
import {domainResolver} from '@/grpc-client'
import {type BrowserLocation} from '@/browser-navigation'
import {ipc} from '@/ipc'
import {SelectedAccountContactsProvider} from '@shm/shared/models/contacts'
import {useGatewayUrl} from '@/models/gateway-settings'
import {reportTelemetry, TelemetryStage, telemetryKeyForRoute} from '@/telemetry'
import {readWebBrowserEnabled, useExperiments} from '@/models/experiments'
import {usePushAfterAction} from '@/models/push-after-action'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {DAEMON_FILE_URL, DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import {NavRoute} from '@shm/shared/routes'
import {AppEvent, UniversalAppProvider} from '@shm/shared/routing'
import {hypermediaUrlToRoute, isCreateSpaceUrl} from '@shm/shared/utils/url-to-route'
import {getParentRoute} from '@shm/shared/utils/parent-route'
import {routeToUrl} from '@shm/shared/utils/entity-id-url'
import {isHttpUrl} from '@shm/shared/utils/navigation'
import {NavAction, NavContextProvider, NavState, navStateReducer, useNavRoute} from '@shm/shared/utils/navigation'
import {streamSelector, writeableStateStream} from '@shm/shared/utils/stream'
import {copyTextToClipboard} from '@shm/ui/copy-to-clipboard'
import {toast} from '@shm/ui/toast'
import {useStream} from '@shm/shared/use-stream'
import {ReactQueryDevtoolsPanel} from '@tanstack/react-query-devtools'
import {ReactNode, useEffect, useRef} from 'react'
import {useAppContext} from '../app-context'
import {encodeRouteToPath} from './route-encoding'
import {AppWindowEvent} from './window-events'

const [updateNavState, navState] = writeableStateStream<NavState>(window.initNavState)
let pendingCommit: number | undefined

/** Records a committed browser location in the same history as native Seed pages. */
export function commitBrowserLocation(location: BrowserLocation, requested: boolean) {
  ipc.send('navigation_request', {type: 'browserLocation', location, requested})
}

/** Converts the active website to its resolved Seed route without losing forward history. */
export function resolveBrowserRoute(url: string, route: NavRoute) {
  ipc.send('navigation_request', {type: 'resolveBrowser', url, route})
}

// Developer-only React Query devtools panel. Toggled from the DEVELOPERS section of the account dropdown.
export const [setQueryDevtoolsOpen, queryDevtoolsOpen] = writeableStateStream<boolean>(false)

const navigation = {
  dispatch(action: NavAction) {
    if (action.type === 'push' || action.type === 'replace' || action.type === 'backplace') {
      reportRouteLinkClick(action.route)
    }
    if (
      action.type === 'sidebarLocked' ||
      action.type === 'sidebarWidth' ||
      action.type === 'accessoryWidth' ||
      action.type === 'selectedIdentity'
    ) {
      updateNavState(navStateReducer(navState.get(), action))
    } else {
      ipc.send('navigation_request', action)
    }
  },
  state: navState,
  selectedIdentity: streamSelector<NavState, string | null>(navState, (state) => state.selectedIdentity || null),
}

navigation.state.subscribe(() => {
  const state = navigation.state.get()
  ipc.send('windowNavState', state)
})

// The handshake follows listener installation, so a loading window cannot lose a navigation command.
ipc
  .listen<{payload: WindowNavigationCommit}>('navigation_commit', ({payload}) => {
    pendingCommit = payload.requestId
    const current = navState.get()
    updateNavState({
      ...current,
      routes: payload.state.routes,
      routeIndex: payload.state.routeIndex,
      lastAction: payload.state.lastAction,
    })
  })
  .then(() => ipc.send('navigation_ready'))
ipc.listen<{payload: string}>('navigation_error', ({payload}) => toast.error(payload))

window.appWindowEvents?.subscribe((event: AppWindowEvent) => {
  if (event.type === 'open_web_url') {
    const route = hypermediaUrlToRoute(event.url) || {key: 'web' as const, url: event.url}
    navigation.dispatch({type: 'push', route})
  }
  if (event.type === 'external_open_refused') {
    toast.error('Seed could not open that link. Open it from the omnibar again.')
  }
  if (event.type === 'back') {
    navigation.dispatch({type: 'pop'})
  }
  if (event.type === 'forward') {
    navigation.dispatch({type: 'forward'})
  }
  if (event.type === 'go_to_parent') {
    const state = navigation.state.get()
    const current = state.routes[state.routeIndex]
    const parent = current ? getParentRoute(current) : null
    if (parent) navigation.dispatch({type: 'push', route: parent})
  }
  if (event.type === 'selectedIdentityChanged') {
    // Update the navigation state with the new selected identity
    navigation.dispatch({
      type: 'selectedIdentity',
      value: event.selectedIdentity,
    })
    console.log('Selected identity changed externally:', {
      newSelectedIdentity: event.selectedIdentity,
    })
  }
})

function reportRouteLinkClick(route: NavRoute) {
  reportTelemetry(telemetryKeyForRoute(route), TelemetryStage.LinkClick)
}

export function NavigationContainer({children}: {children: ReactNode}) {
  const committedState = useStream(navState)
  useEffect(() => {
    // Passive cleanup stops the outgoing document actor before ownership is released.
    if (pendingCommit !== undefined && navState.get() === committedState) {
      const requestId = pendingCommit
      pendingCommit = undefined
      ipc.send('navigation_ack', requestId)
    }
  }, [committedState])
  const {externalOpen, saveCidAsFile} = useAppContext()

  const gwUrl = useGatewayUrl().data || DEFAULT_GATEWAY_URL

  const experiments = useExperiments().data

  const pushAfterActionRef = useRef<ReturnType<typeof usePushAfterAction>>()

  return (
    <UniversalAppProvider
      ipfsFileUrl={DAEMON_FILE_URL}
      domainResolver={domainResolver}
      openRoute={(route: NavRoute, replace?: boolean) => {
        if (replace) {
          navigation.dispatch({type: 'replace', route})
        } else {
          navigation.dispatch({type: 'push', route})
        }
      }}
      experiments={experiments}
      openRouteNewWindow={(route: NavRoute) => {
        reportRouteLinkClick(route)
        const path = encodeRouteToPath(route)
        const currentState = navigation.state.get()
        const selectedIdentity = currentState.selectedIdentity
        const accessoryWidth = currentState.accessoryWidth
        ipc.invoke('plugin:window|open', {
          path,
          selectedIdentity,
          accessoryWidth,
        })
      }}
      openUrl={(url: string, newWindow?: boolean) => {
        if (!url) return
        if (isCreateSpaceUrl(url)) {
          ipc.send('focusedWindowAppEvent', {type: 'open_create_space'} satisfies AppWindowEvent)
          return
        }
        const route = hypermediaUrlToRoute(url)
        if (route) {
          if (newWindow) {
            reportRouteLinkClick(route)
            const path = encodeRouteToPath(route)
            const currentState = navigation.state.get()
            ipc.invoke('plugin:window|open', {
              path,
              selectedIdentity: currentState.selectedIdentity,
              accessoryWidth: currentState.accessoryWidth,
            })
          } else {
            navigation.dispatch({type: 'push', route})
          }
          return
        }
        if (isHttpUrl(url)) {
          // The main process decides, so the answer is never a stale cache from before a toggle.
          void readWebBrowserEnabled().then((browserEnabled) => {
            if (!browserEnabled) {
              externalOpen(url)
              return
            }
            const route: NavRoute = {key: 'web', url}
            if (newWindow) {
              const state = navigation.state.get()
              ipc.invoke('plugin:window|open', {
                path: encodeRouteToPath(route),
                selectedIdentity: state.selectedIdentity,
                accessoryWidth: state.accessoryWidth,
              })
            } else {
              navigation.dispatch({type: 'push', route})
            }
          })
          return
        }
        console.warn(`[openUrl] Failed to resolve route for "${url}"`)
      }}
      origin={gwUrl}
      hmUrlHref={true}
      selectedIdentity={navigation.selectedIdentity}
      setSelectedIdentity={(keyId: string | null) => {
        navigation.dispatch({type: 'selectedIdentity', value: keyId})
      }}
      universalClient={desktopUniversalClient}
      broadcastEvent={(event: AppEvent) => {
        // @ts-expect-error
        window.ipc?.broadcast(event)
      }}
      onCopyReference={async (id: UnpackedHypermediaId) => {
        const url = routeToUrl({key: 'document', id}, {hostname: gwUrl})
        if (!url) return
        await copyTextToClipboard(url)
        pushAfterActionRef.current?.({id, trigger: 'copy', onlyPushToHost: gwUrl})
      }}
      onPushReference={(id: UnpackedHypermediaId) => {
        pushAfterActionRef.current?.({id, trigger: 'copy', onlyPushToHost: gwUrl})
      }}
      onPushPublished={(id: UnpackedHypermediaId) => {
        pushAfterActionRef.current?.({id, trigger: 'publish'})
      }}
      saveCidAsFile={saveCidAsFile}
    >
      <SelectedAccountContactsProvider>
        <NavContextProvider value={navigation}>
          <PushAfterActionSetter pushAfterActionRef={pushAfterActionRef} />
          {children}
          <DevTools />
        </NavContextProvider>
      </SelectedAccountContactsProvider>
    </UniversalAppProvider>
  )
}

function PushAfterActionSetter({
  pushAfterActionRef,
}: {
  pushAfterActionRef: React.MutableRefObject<ReturnType<typeof usePushAfterAction> | undefined>
}) {
  const pushAfterAction = usePushAfterAction()
  pushAfterActionRef.current = pushAfterAction
  return null
}

function DevTools() {
  const {data: experiments} = useExperiments()
  const isOpen = useStream(queryDevtoolsOpen)
  if (!experiments?.developerTools || !isOpen) return null
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 select-none" style={{height: 400}}>
      <ReactQueryDevtoolsPanel
        isOpen
        setIsOpen={setQueryDevtoolsOpen}
        onDragStart={() => {}}
        showCloseButton
        style={{height: '100%'}}
      />
    </div>
  )
}

export function RouteDialog({input}: {input: NavRoute}) {
  return <code style={{whiteSpace: 'pre-wrap'}}>{JSON.stringify(input, null, 2)}</code>
}
