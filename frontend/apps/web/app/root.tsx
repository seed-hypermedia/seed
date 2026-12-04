import {json, LinksFunction, LoaderFunctionArgs} from '@remix-run/node'
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  useRouteLoaderData,
  useRouteError,
  useLocation,
  useMatches,
} from '@remix-run/react'
import * as Sentry from '@sentry/remix'
import {captureRemixErrorBoundaryError, withSentry} from '@sentry/remix'
import {
  ENABLE_EMAIL_NOTIFICATIONS,
  LIGHTNING_API_URL,
  NOTIFY_SERVICE_HOST,
  SEED_AGENT_SERVER_URL,
  SEED_HOST_URL,
  SEED_ASSET_HOST,
  SITE_BASE_URL,
  WEB_IDENTITY_ENABLED,
  WEB_IDENTITY_ORIGIN,
  WEB_IS_GATEWAY,
} from '@shm/shared/constants'
import {SizableText} from '@shm/ui/text'
import {FileDropGuard} from '@shm/ui/file-drop-guard'
// Eager editor document styles: the server-rendered document HTML uses the
// editor's hashed CSS-module classes, which must be styled before the lazy
// editor chunk loads (see @shm/editor/ssr-render).
import '@shm/editor/editor-styles'
import sonnerStyles from 'sonner/dist/styles.css?url'
import {MediaHintProvider, type ViewportClass} from '@shm/ui/use-media'
import {Providers, WebSiteProvider} from './providers'
import {WebResourcePage} from './web-resource-page'
import {WebCommenting} from './client-lazy'
import {getRootDocumentPayload} from './root-document-host'
import {createDocumentNavRoute} from '@shm/shared'
import {parseRequest} from './request'
import {getServiceConfig} from './site-config.server'
import {useLocalKeyPairLoaded} from './auth'
import {isOpenPath} from './require-sign-in'
import {shouldRevalidateRootRoute} from './routes/revalidation'
import {requireSignInEnabled} from './require-sign-in.server'
import {getViewportClass} from './viewport-class'
import {SignInLoading} from '@shm/ui/spinner'
import slashMenuStyles from './slash-menu.css?url'
import globalStyles from './styles.css?url'
import localTailwindStyles from './tailwind.css?url'

export const links: LinksFunction = () => {
  return [
    {rel: 'stylesheet', href: globalStyles},
    {rel: 'stylesheet', href: localTailwindStyles},
    {rel: 'stylesheet', href: sonnerStyles},
    {rel: 'stylesheet', href: slashMenuStyles},
  ]
}

// enable statistics when SEED_ENABLE_STATISTICS is "true" or "1" at build-time

function getBaseDomain(host: string) {
  if (!host || host === 'localhost' || /^[0-9.]+$/.test(host)) return host
  const parts = host.split('.')
  if (parts.length <= 2) return host

  const twoLevel = new Set(['co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'net.uk', 'sch.uk'])
  const lastTwo = parts.slice(-2).join('.')
  if (twoLevel.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return lastTwo
}

export async function loader({request}: LoaderFunctionArgs) {
  const {url, hostname} = parseRequest(request)
  const serviceConfig = await getServiceConfig()
  const isGateway = WEB_IS_GATEWAY && (!serviceConfig || hostname === serviceConfig.rootHostname)
  const runtimeDomain = getBaseDomain(url.hostname)

  // Gate everything on the server so no client env access is needed
  const isProd = process.env.NODE_ENV === 'production'

  const enableStats = process.env.SEED_ENABLE_STATISTICS === 'true' || process.env.SEED_ENABLE_STATISTICS === '1'

  const domain = process.env.MONITORING_DOMAIN || runtimeDomain

  // Get siteHost for window.ENV injection
  const siteHost = url.hostname

  const seedHostUrl =
    process.env.SEED_HOST_URL ||
    process.env.VITE_SEED_HOST_URL ||
    (isProd ? 'https://host.seed.hyper.media' : SEED_HOST_URL)
  const viewportClass: ViewportClass = getViewportClass(request.headers)
  const result = {
    isProd,
    enableStats,
    domain,
    siteHost,
    seedHostUrl,
    isGateway,
    requireSignIn: requireSignInEnabled(),
    viewportClass,
  }

  return json(result)
}

/** Keeps client-side navigations from refetching root data that only depends on the host. */
export function shouldRevalidate(args: Parameters<typeof shouldRevalidateRootRoute>[0]) {
  return shouldRevalidateRootRoute(args)
}

export function Layout({children}: {children: React.ReactNode}) {
  const data = useRouteLoaderData<typeof loader>('root')
  const {isProd = false, enableStats = false, domain = '', siteHost = '', seedHostUrl = SEED_HOST_URL} = data || {}
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        {/* Blocking script to apply dark mode class before first paint */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{if(matchMedia('(prefers-color-scheme:dark)').matches)document.documentElement.classList.add('dark')}catch(e){}})()`,
          }}
        />
        <Meta />
        {/* Inject environment variables BEFORE JS bundles load */}
        <script
          dangerouslySetInnerHTML={{
            __html: `window.ENV = ${JSON.stringify({
              LIGHTNING_API_URL,
              SITE_BASE_URL: siteHost || SITE_BASE_URL,
              WEB_IDENTITY_ORIGIN,
              WEB_IDENTITY_ENABLED,
              WEB_IS_GATEWAY,
              ENABLE_EMAIL_NOTIFICATIONS,
              SEED_ASSET_HOST,
              NOTIFY_SERVICE_HOST,
              // Empty (not absent) so the client keeps "no app environment" instead of its default.
              SEED_AGENT_SERVER_URL: SEED_AGENT_SERVER_URL ?? '',
              SEED_HOST_URL: seedHostUrl,
            })}`,
          }}
        />
        <Links />
        {/* Put Plausible in <head> so it loads ASAP */}
        {isProd && enableStats ? (
          <script
            defer
            data-domain={domain}
            {...{'file-types': 'rpm,deb,dmg,exe'}}
            src="https://plausible.io/js/script.file-downloads.hash.outbound-links.pageview-props.revenue.tagged-events.js"
          />
        ) : null}
      </head>
      <body className="bg-muted min-h-screen font-sans antialiased">
        <FileDropGuard />
        <MediaHintProvider viewport={data?.viewportClass ?? 'desktop'}>
          <Providers>{children}</Providers>
        </MediaHintProvider>

        {/* Note: Removed Remix's <ScrollRestoration /> because it interferes with
            hash-based scrolling. We use a custom useScrollRestoration hook in
            document.tsx that handles scroll restoration with hash support. */}
        <Scripts />
      </body>
    </html>
  )
}

export function ErrorBoundary({}: {}) {
  const error = useRouteError()

  let errorMessage = 'Unknown Error'
  if (isRouteErrorResponse(error)) {
    errorMessage = error.data.message
  } else if (error instanceof Error) {
    errorMessage = error.message
  }

  Sentry.withScope((scope) => {
    scope.setTag('boundary', 'root')
    if (isRouteErrorResponse(error)) {
      scope.setTag('http.status', String(error.status))
      scope.setContext('route_error', {
        status: error.status,
        statusText: error.statusText,
        data: error.data,
      })
    }
    captureRemixErrorBoundaryError(error)
  })

  return (
    <html lang="en">
      <head>
        <title>Oops! Something went wrong</title>
      </head>
      <body>
        <div className="flex h-screen w-screen flex-col">
          <div className="flex flex-1 items-start justify-center px-4 py-12">
            <div className="border-border dark:bg-background flex w-full max-w-lg flex-1 flex-col gap-4 rounded-lg border bg-white p-6 shadow-lg">
              <SizableText size="5xl">🤕</SizableText>
              <SizableText size="2xl" weight="bold">
                Uh oh, it's not you, it's us...
              </SizableText>

              <SizableText asChild>
                <p>Looks like something didn't go as planned on our end. Don't worry, it's not your fault!</p>
              </SizableText>
              <SizableText asChild>
                <p>
                  Give it a quick refresh or come back in a bit, and we'll have things sorted. If it keeps happening,
                  just reach out to support and we'll make it right in no time!
                </p>
              </SizableText>
            </div>
          </div>
        </div>
        <Scripts />
      </body>
    </html>
  )
}

// Sentry HOC is safe here - withSentry returns a component, doesn't invoke hooks
// The wrapped component will be used by Remix for routing
export default withSentry(function App() {
  const data = useRouteLoaderData<typeof loader>('root')
  const {pathname} = useLocation()
  const identityLoaded = useLocalKeyPairLoaded()
  const matches = useMatches()
  // Private pages must not paint a signed-out header or start account queries
  // before the persisted identity is ready after the callback's full navigation.
  if (data?.requireSignIn && !isOpenPath(pathname) && !identityLoaded) return <SignInLoading />
  // Keep document chrome above both index and splat routes on custom hosts.
  const payload = getRootDocumentPayload(matches)
  if (payload) {
    return (
      <WebSiteProvider
        origin={payload.origin}
        originHomeId={payload.originHomeId}
        siteHost={payload.siteHost}
        dehydratedState={payload.dehydratedState}
        initialRoute={createDocumentNavRoute(
          payload.id,
          null,
          payload.panelParam,
          payload.openComment,
          payload.accountUid,
          payload.commentVersion,
          payload.replyCommentId,
        )}
      >
        <WebResourcePage docId={payload.id} CommentEditor={WebCommenting} ssrContentHTML={payload.ssrContentHTML} />
      </WebSiteProvider>
    )
  }
  return <Outlet />
})
