import {grpcClient} from '@/client.server'
import {getDaemonAuthToken, withDaemonAuthToken} from '@/daemon-auth.server'
import {isOpenPath, requireSignInEnabled} from '@/require-sign-in.server'
import {withCors} from '@/utils/cors'
import {withUpstreamFallback} from '@/upstream-reads.server'
import {isSignedInRequest} from '@/web-session.server'
import {ActionFunctionArgs, LoaderFunctionArgs} from '@remix-run/node'
import {DAEMON_HTTP_URL} from '@shm/shared/constants'
import {handleApiAction, handleApiRequest} from '@shm/shared/api-server'
import {decode as cborDecode} from '@ipld/dag-cbor'
import {
  ListAccountsRequest,
  ListDocumentAttributeNamesRequest,
  ListDocumentAttributeValuesRequest,
  QueryDocumentsRequest,
} from '@shm/shared/client/grpc-types'
import type {JsonValue} from '@bufbuild/protobuf'

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
    return true
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object') return false
  return Object.values(value).every(isJsonValue)
}

function getBearerAuthorization(request: Request): string | null {
  const authorization = request.headers.get('Authorization')
  return authorization?.startsWith('Bearer ') ? authorization : null
}

function withAuthorizationHeader<T extends object>(client: T, authorization: string | null): T {
  if (!authorization) return client
  return new Proxy(client, {
    get(target, serviceName, receiver) {
      const service = Reflect.get(target, serviceName, receiver)
      if (!service || typeof service !== 'object') return service
      return new Proxy(service, {
        get(serviceTarget, methodName, serviceReceiver) {
          const method = Reflect.get(serviceTarget, methodName, serviceReceiver)
          if (typeof method !== 'function') return method
          return (input: unknown, options?: {headers?: HeadersInit}) => {
            const headers = new Headers(options?.headers)
            headers.set('Authorization', authorization)
            return method.call(serviceTarget, input, {
              ...options,
              headers,
            })
          }
        },
      })
    },
  })
}

async function queryDaemon<T>(pathAndQuery: string, authorization?: string | null): Promise<T> {
  const daemonHost = DAEMON_HTTP_URL
  const response = await fetch(`${daemonHost}${pathAndQuery}`, {
    headers: authorization ? {Authorization: authorization} : undefined,
  })
  if (!response.ok) {
    // The daemon says why in the body ("blob … is not public"); the status text alone reads as a
    // missing blob.
    const reason = (await response.text().catch(() => '')).trim().slice(0, 300)
    throw new Error(`Failed to fetch ${pathAndQuery}: ${reason || response.statusText}`)
  }
  return (await response.json()) as T
}

function corsOptions() {
  return withCors(new Response(null, {status: 204}))
}

// Defense in depth behind the proxy's forward_auth. A daemon token or bearer
// header is not membership; only the session cookie minted at sign-in (or the
// box's service secret) is, and the few calls the sign-in flow itself needs
// stay open.
function signInRequired(request: Request, key: string): Response | null {
  if (!requireSignInEnabled()) return null
  if (isOpenPath(`/api/${key}`, request.method)) return null
  if (isSignedInRequest(request)) return null
  return withCors(
    new Response(JSON.stringify({error: 'Sign in required'}), {
      status: 401,
      headers: {'Content-Type': 'application/json'},
    }),
  )
}

export async function loader({request, params}: LoaderFunctionArgs) {
  if (request.method === 'OPTIONS') return corsOptions()
  const cookieToken = await getDaemonAuthToken(request)
  const headerAuth = getBearerAuthorization(request)
  const authorization = headerAuth || (cookieToken ? `Bearer ${cookieToken}` : null)
  const denied = signInRequired(request, (params['*']?.split('/') || [])[0] || '')
  if (denied) return denied
  return withDaemonAuthToken(cookieToken, async () => {
    const url = new URL(request.url)
    const client = withAuthorizationHeader(grpcClient, authorization)
    const result = await handleApiRequest(
      url,
      client,
      (pathAndQuery) => queryDaemon(pathAndQuery, authorization),
      (key, input, output) => withUpstreamFallback(key, input, output, client),
    )
    return withCors(
      new Response(result.body, {
        status: result.status,
        headers: result.headers,
      }),
    )
  })
}

// Limit bytes before CBOR decoding, including requests without Content-Length.
async function readPreviewInput(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const bytes = new Uint8Array(8192)
  let length = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) return bytes.subarray(0, length)
      if (value.byteLength > bytes.length - length) {
        void reader.cancel().catch(() => {})
        return null
      }
      bytes.set(value, length)
      length += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
}

export async function action({request, params}: ActionFunctionArgs) {
  if (request.method === 'OPTIONS') return corsOptions()
  const cookieToken = await getDaemonAuthToken(request)
  const headerAuth = getBearerAuthorization(request)
  const authorization = headerAuth || (cookieToken ? `Bearer ${cookieToken}` : null)
  const key = (params['*']?.split('/') || [])[0] || ''
  const denied = signInRequired(request, key)
  if (denied) return denied
  if (key === 'FetchPublicHTML' && !authorization) return withCors(new Response(null, {status: 401}))
  return withDaemonAuthToken(cookieToken, async () => {
    const body =
      key === 'FetchPublicHTML' ? await readPreviewInput(request) : new Uint8Array(await request.arrayBuffer())
    if (body === null) return withCors(new Response(null, {status: 413}))
    const documentRpcRequests = {
      QueryDocuments: QueryDocumentsRequest,
      ListAccounts: ListAccountsRequest,
      ListDocumentAttributeNames: ListDocumentAttributeNamesRequest,
      ListDocumentAttributeValues: ListDocumentAttributeValuesRequest,
    } as const
    if (key in documentRpcRequests) {
      try {
        const decoded = cborDecode(body)
        if (!isJsonValue(decoded)) throw new Error(`Invalid ${key} request payload.`)
        const Request = documentRpcRequests[key as keyof typeof documentRpcRequests]
        const query = Request.fromJson(decoded)
        const documents = withAuthorizationHeader(grpcClient, authorization).documents
        const result =
          key === 'QueryDocuments'
            ? await documents.queryDocuments(query)
            : key === 'ListAccounts'
              ? await documents.listAccounts(query)
              : key === 'ListDocumentAttributeNames'
                ? await documents.listDocumentAttributeNames(query)
                : await documents.listDocumentAttributeValues(query)
        return withCors(
          new Response(JSON.stringify(result.toJson()), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
          }),
        )
      } catch (error) {
        return withCors(
          new Response(JSON.stringify({error: error instanceof Error ? error.message : 'QueryDocuments failed'}), {
            status: 500,
            headers: {'Content-Type': 'application/json'},
          }),
        )
      }
    }
    const result = await handleApiAction(
      key,
      body,
      withAuthorizationHeader(grpcClient, authorization),
      (pathAndQuery) => queryDaemon(pathAndQuery, authorization),
      {signal: request.signal},
    )
    return withCors(
      new Response(result.body, {
        status: result.status,
        headers: result.headers,
      }),
    )
  })
}
