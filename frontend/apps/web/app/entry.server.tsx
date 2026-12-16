// we import configDotenv first so that it gets applied before contants.ts in shared
import configDotenv from './config-dotenv'

import {PassThrough} from 'node:stream'

import type {AppLoadContext, EntryContext} from '@remix-run/node'
import {createReadableStreamFromReadable, redirect} from '@remix-run/node'
import {RemixServer} from '@remix-run/react'
import {omitSSRContentHTML} from './ssr-content-handoff'
import {HMDocument} from '@seed-hypermedia/client/hm-types'
import {commentIdToHmId, getCommentTargetId, hmId} from '@shm/shared'
import {
  DAEMON_HTTP_URL,
  SITE_BASE_URL,
  WEB_IDENTITY_ENABLED,
  WEB_IDENTITY_ORIGIN,
  WEB_SIGNING_ENABLED,
} from '@shm/shared/constants'
import * as isbotModule from 'isbot'
import {renderToPipeableStream} from 'react-dom/server'
import {grpcClient} from './client.server'
import {getDaemonAuthToken, withDaemonAuthToken} from './daemon-auth.server'
import {
  clearRequestInstrumentationContext,
  endSpan,
  getRequestInstrumentationContext,
  printInstrumentationSummary,
  startSpan,
} from './instrumentation.server'
import {getRequestResourceIds} from './hypermedia-id'
import {createResourceMetadata, metadataToHeaders} from './hypermedia-metadata'
import {getComment, resolveResource} from './loaders'
import {logDebug} from './logger'
import {ParsedRequest, parseRequest} from './request'
import {gateDocumentRequest, requireSignInEnabled} from './require-sign-in.server'
import {extractCommentId, parseResourceExportPath} from './resource-export-path'
import {
  ALLOWED_CORS_REQUEST_HEADERS,
  EXPOSED_HYPERMEDIA_HEADERS,
  handleResourceExportRequest,
} from './resource-export.server'
import {getOrCreateServerSignerAccountUid} from './server-signing'
import {applyConfigSubscriptions, getConfig} from './site-config.server'
import {getWebSession} from './web-session.server'

configDotenv() // we need this so dotenv config stays in the imports.

const ABORT_DELAY = 5_000

async function initializeServer() {
  if (WEB_SIGNING_ENABLED) {
    await getOrCreateServerSignerAccountUid()
      .then((signerAccountUid) => {
        console.log('Web signing key ready', signerAccountUid)
      })
      .catch((e) => {
        console.error('Failed to initialize web signing key', e)
      })
  }
  await applyConfigSubscriptions()
    .then(() => {
      console.log('Config subscriptions applied')
    })
    .catch((e) => {
      console.error('Error applying config subscriptions', e)
    })
  console.log('Connecting to the WEB_IDENTITY_ORIGIN server')
  await connectToWebIdentityOrigin()
  setInterval(connectToWebIdentityOrigin, 1000 * 60 * 5) // every 5 minutes, make sure we are connected to the WEB_IDENTITY_ORIGIN server
}

// if we are configured for web identity, we rely on another server to sign content.
// this is to ensure that we are connected to the WEB_IDENTITY_ORIGIN server
async function connectToWebIdentityOrigin() {
  if (WEB_SIGNING_ENABLED || !WEB_IDENTITY_ENABLED) {
    // We are only expected to connect if we have identity enabled and if we don't have our own signing enabled
    return
  }
  try {
    const peers = (await grpcClient.networking.listPeers({})).peers
    const identityOriginInfoReq = await fetch(`${WEB_IDENTITY_ORIGIN}/hm/api/config`)
    if (identityOriginInfoReq.status !== 200) {
      throw new Error('Connection failed to the WEB_IDENTITY_ORIGIN server at ' + WEB_IDENTITY_ORIGIN)
    }
    const identityOriginInfo = await identityOriginInfoReq.json()
    const identityOriginPeerId = identityOriginInfo.peerId
    if (!identityOriginPeerId) {
      throw new Error('WEB_IDENTITY_ORIGIN server at ' + WEB_IDENTITY_ORIGIN + ' did not return a peerId')
    }
    const alreadyConnectedPeer = peers.find((peer) => peer.id === identityOriginPeerId)
    if (alreadyConnectedPeer) {
      // we are already connected, great!
      console.log('Already connected to the WEB_IDENTITY_ORIGIN server')
      return
    }
    console.log(
      'Connecting to the WEB_IDENTITY_ORIGIN server ' + WEB_IDENTITY_ORIGIN + ' Peer ID: ' + identityOriginPeerId,
    )
    await grpcClient.networking.connect({
      addrs: identityOriginInfo.addrs,
    })
  } catch (e) {
    console.error('Failed to connect to the WEB_IDENTITY_ORIGIN server', e)
  }
}

function logDebugRequest(path: string) {
  if (!process.env.LOG_LEVEL) return () => {}
  const startTime = Date.now()
  return (msg: string) => {
    const endTime = Date.now()
    logDebug(`${path} - ${msg} - ${endTime - startTime}ms`)
  }
}

initializeServer()
  .then(() => {
    console.log('Server initialized')
  })
  .catch((e) => {
    console.error('Error initializing server', e)
  })

async function handleOptionsRequest(request: Request) {
  const parsedRequest = parseRequest(request)
  const {hostname} = parsedRequest
  // Preflights for .md/.json export URLs should resolve the same resource as their GET.
  const pathParts = parseResourceExportPath(parsedRequest.pathParts)?.pathParts ?? parsedRequest.pathParts
  const serviceConfig = await getConfig(hostname)
  const originAccountId = serviceConfig?.registeredAccountUid

  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': ALLOWED_CORS_REQUEST_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HYPERMEDIA_HEADERS,
  }

  try {
    // Check for comment URL pattern first
    const commentRawId = extractCommentId(pathParts[0] === 'hm' ? pathParts.slice(2) : pathParts)
    if (commentRawId) {
      const comment = await getComment(commentRawId)
      if (comment) {
        const commentId = commentIdToHmId(commentRawId)
        const targetId = getCommentTargetId(comment)
        let targetDocument: HMDocument | undefined
        if (targetId) {
          const target = await resolveResource(targetId)
          if (target.type === 'document') targetDocument = target.document
        }
        let commentAuthorTitle: string | undefined
        if (comment.author) {
          try {
            const author = await resolveResource(hmId(comment.author))
            if (author.type === 'document' && author.document.metadata.name) {
              commentAuthorTitle = author.document.metadata.name
            }
          } catch (e) {}
        }
        Object.assign(
          headers,
          metadataToHeaders(
            createResourceMetadata({
              id: commentId,
              document: targetDocument,
              comment,
              commentAuthorTitle,
            }),
          ),
        )
        return new Response(null, {status: 200, headers})
      }
    }

    // Document URL. Rebuild the URL from the export-stripped path parts so
    // .md/.json preflights resolve the same resource as their GET.
    const resourceUrl = new URL(parsedRequest.url)
    resourceUrl.pathname = '/' + pathParts.join('/')
    const resourceIds = getRequestResourceIds(resourceUrl, originAccountId)
    if (resourceIds) {
      const resource = await resolveResource(resourceIds.loadResourceId)
      if (resource.type === 'document') {
        Object.assign(
          headers,
          metadataToHeaders(createResourceMetadata({id: resourceIds.publicMetadataId, document: resource.document})),
        )
      }
      return new Response(null, {status: 200, headers})
    }
  } catch (e) {
    console.error('Error handling options request', e)
  }
  return new Response(null, {status: 200, headers})
}

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  remixContext: EntryContext,
  loadContext: AppLoadContext,
) {
  const authToken = await getDaemonAuthToken(request)
  return withDaemonAuthToken(authToken, () =>
    handleRequestWithAuth(request, responseStatusCode, responseHeaders, remixContext, loadContext, authToken),
  )
}

async function handleRequestWithAuth(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  remixContext: EntryContext,
  loadContext: AppLoadContext,
  authToken: string | null,
) {
  const parsedRequest = parseRequest(request)
  const {url, pathParts} = parsedRequest
  // Defense in depth behind the proxy's forward_auth. Before OPTIONS too: the
  // preflight handler resolves the resource and exposes its title in headers,
  // which a closed site must not hand to anonymous callers.
  const gate = gateDocumentRequest({
    enabled: requireSignInEnabled(),
    pathname: url.pathname,
    search: url.search,
    method: request.method,
    hasSession: !!getWebSession(request),
  })
  if (gate.redirect) {
    return redirect(gate.redirect)
  }
  if (request.method === 'OPTIONS') {
    return await handleOptionsRequest(request)
  }
  if (pathParts.length === 1 && pathParts[0] === 'favicon.ico') {
    return new Response('Not Found', {
      status: 404,
    })
  }
  if (url.pathname.startsWith('/hm/embed/')) {
    // allowed to embed anywhere
  } else {
    responseHeaders.set('Content-Security-Policy', "frame-ancestors 'none';")
    responseHeaders.set('X-Frame-Options', 'DENY')
  }
  responseHeaders.set('Permissions-Policy', 'storage-access=*')
  responseHeaders.set('Cache-Control', 'private, no-cache')
  // The server-rendered layout depends on the viewport class derived from
  // these headers (see viewport-class.ts); vary on them so caches don't serve
  // a mobile SSR to a desktop visitor or vice versa.
  const existingVary = responseHeaders.get('Vary')
  const varyParts = existingVary ? existingVary.split(',').map((p) => p.trim().toLowerCase()) : []
  for (const header of ['Sec-CH-UA-Mobile', 'User-Agent']) {
    if (!varyParts.includes(header.toLowerCase())) {
      responseHeaders.append('Vary', header)
    }
  }
  const sendPerfLog = logDebugRequest(url.pathname)

  if (url.pathname.startsWith('/ipfs/')) {
    try {
      const daemonResponse = await fetch(`${DAEMON_HTTP_URL}${url.pathname}`, {
        headers: authToken ? {Authorization: `Bearer ${authToken}`} : undefined,
      })
      return new Response(daemonResponse.body, {
        status: daemonResponse.status,
        headers: {
          'Content-Type': daemonResponse.headers.get('Content-Type') || 'application/octet-stream',
          'Cache-Control': daemonResponse.headers.get('Cache-Control') || 'private, max-age=29030400, immutable',
        },
      })
    } catch {
      return new Response('Not Found', {status: 404})
    }
  }
  if (url.pathname.startsWith('/.well-known/')) {
    return new Response('Not Found', {status: 404})
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    // Serve raw markdown/JSON for URLs with a .md/.json export extension, so
    // agents and bots can consume content without parsing HTML.
    const exportPath = parseResourceExportPath(pathParts)
    if (exportPath) {
      return await handleResourceExportRequest(parsedRequest, exportPath)
    }
  }
  if (parsedRequest.pathParts.length > 1 && parsedRequest.pathParts.find((part) => part === '') == '') {
    // This block handles redirecting from trailing slash requests
    const newPathParts = parsedRequest.pathParts.filter((part) => part !== '')
    const newUrl = new URL(SITE_BASE_URL + '/' + newPathParts.join('/'))
    for (const [key, value] of parsedRequest.url.searchParams.entries()) {
      newUrl.searchParams.set(key, value)
    }
    return redirect(newUrl.toString())
  }

  sendPerfLog('requested full')
  return handleFullRequest(request, responseStatusCode, responseHeaders, remixContext, loadContext, sendPerfLog)
}

export function handleFullRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  remixContext: EntryContext,
  loadContext: AppLoadContext,
  onComplete: (msg: string) => void,
) {
  if (remixContext.serverHandoffString) {
    remixContext.serverHandoffString = omitSSRContentHTML(remixContext.serverHandoffString)
  }
  ensureByteServerHandoffStream(remixContext)
  let prohibitOutOfOrderStreaming = isBotRequest(request.headers.get('user-agent')) || remixContext.isSpaMode

  return prohibitOutOfOrderStreaming
    ? handleBotRequest(request, responseStatusCode, responseHeaders, remixContext, onComplete)
    : handleBrowserRequest(request, responseStatusCode, responseHeaders, remixContext, onComplete)
}

function ensureByteServerHandoffStream(remixContext: EntryContext) {
  const serverHandoffStream = remixContext.serverHandoffStream as ReadableStream<Uint8Array | string> | undefined
  if (!serverHandoffStream) return

  const reader = serverHandoffStream.getReader()
  const encoder = new TextEncoder()

  remixContext.serverHandoffStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const {done, value} = await reader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

// We have some Remix apps in the wild already running with isbot@3 so we need
// to maintain backwards compatibility even though we want new apps to use
// isbot@4.  That way, we can ship this as a minor Semver update to @remix-run/dev.
function isBotRequest(userAgent: string | null) {
  if (!userAgent) {
    return false
  }

  // isbot >= 3.8.0, >4
  if ('isbot' in isbotModule && typeof isbotModule.isbot === 'function') {
    return isbotModule.isbot(userAgent)
  }

  // isbot < 3.8.0
  if ('default' in isbotModule && typeof isbotModule.default === 'function') {
    // @ts-expect-error
    return isbotModule.default(userAgent)
  }

  return false
}

function handleBotRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  remixContext: EntryContext,
  onComplete: (msg: string) => void,
) {
  // Get instrumentation context from loader phase
  const ctx = getRequestInstrumentationContext(request.url)
  if (ctx) {
    startSpan(ctx, 'reactSSR')
  }
  const renderStartTime = performance.now()

  return new Promise((resolve, reject) => {
    let shellRendered = false
    const {pipe, abort} = renderToPipeableStream(
      <RemixServer context={remixContext} url={request.url} abortDelay={ABORT_DELAY} />,
      {
        onAllReady() {
          shellRendered = true
          if (ctx) {
            // Record shell rendering time
            startSpan(ctx, 'shellRendering')
            ctx.current.start = renderStartTime
            endSpan(ctx)
          }

          const body = new PassThrough()
          const stream = createReadableStreamFromReadable(body)

          responseHeaders.set('Content-Type', 'text/html')

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          )

          if (ctx) {
            startSpan(ctx, 'streamToClient')
          }
          pipe(body)
          body.on('end', () => {
            if (ctx) {
              endSpan(ctx) // end streamToClient
              endSpan(ctx) // end reactSSR
              printInstrumentationSummary(ctx)
              clearRequestInstrumentationContext(request.url)
            }
            onComplete('handleBotRequest full load sent')
          })
        },
        onShellError(error: unknown) {
          if (ctx) {
            endSpan(ctx) // end reactSSR
            clearRequestInstrumentationContext(request.url)
          }
          reject(error)
        },
        onError(error: unknown) {
          responseStatusCode = 500
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error)
          }
        },
      },
    )

    setTimeout(abort, ABORT_DELAY)
  })
}

function handleBrowserRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  remixContext: EntryContext,
  onComplete: (msg: string) => void,
) {
  // Get instrumentation context from loader phase
  const ctx = getRequestInstrumentationContext(request.url)
  if (ctx) {
    startSpan(ctx, 'reactSSR')
  }
  const renderStartTime = performance.now()

  return new Promise((resolve, reject) => {
    let shellRendered = false
    const {pipe, abort} = renderToPipeableStream(
      <RemixServer context={remixContext} url={request.url} abortDelay={ABORT_DELAY} />,
      {
        onShellReady() {
          shellRendered = true
          if (ctx) {
            // Record shell rendering time
            startSpan(ctx, 'shellRendering')
            ctx.current.start = renderStartTime
            endSpan(ctx)
          }

          const body = new PassThrough()
          const stream = createReadableStreamFromReadable(body)

          responseHeaders.set('Content-Type', 'text/html')

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          )

          if (ctx) {
            startSpan(ctx, 'streamToClient')
          }
          body.on('end', () => {
            if (ctx) {
              endSpan(ctx) // end streamToClient
              endSpan(ctx) // end reactSSR
              printInstrumentationSummary(ctx)
              clearRequestInstrumentationContext(request.url)
            }
            onComplete('handleBrowserRequest full load sent')
          })
          pipe(body)
        },
        onShellError(error: unknown) {
          if (ctx) {
            endSpan(ctx) // end reactSSR
            clearRequestInstrumentationContext(request.url)
          }
          reject(error)
        },
        onError(error: unknown) {
          responseStatusCode = 500
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error)
          }
        },
      },
    )

    setTimeout(abort, ABORT_DELAY)
  })
}
