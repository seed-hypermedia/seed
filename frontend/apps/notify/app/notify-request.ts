import {createGrpcWebTransport} from '@connectrpc/connect-web'
import {APIRouter} from '@shm/shared/api'
import {DAEMON_HTTP_URL} from '@shm/shared/constants'
import {createGRPCClient} from '@shm/shared/grpc-client'
import {daemonAuthHeaders} from './daemon-auth'

console.log('DAEMON_HTTP_URL', DAEMON_HTTP_URL)

const transport = createGrpcWebTransport({
  baseUrl: DAEMON_HTTP_URL,
  interceptors: [
    (next) => async (req) => {
      for (const [name, value] of Object.entries(daemonAuthHeaders)) req.header.set(name, value)
      return next(req)
    },
  ],
})

export const grpcClient = createGRPCClient(transport)

// queryDaemon for handlers that need direct HTTP access (e.g., GetCID)
async function queryDaemon<T>(pathAndQuery: string): Promise<T> {
  const response = await fetch(`${DAEMON_HTTP_URL}${pathAndQuery}`, {headers: daemonAuthHeaders})
  if (!response.ok) {
    throw new Error(`Failed to fetch ${pathAndQuery}: ${response.statusText}`)
  }
  return (await response.json()) as T
}

export async function requestAPI<K extends keyof typeof APIRouter>(
  key: K,
  input: Parameters<(typeof APIRouter)[K]['getData']>[1],
): Promise<Awaited<ReturnType<(typeof APIRouter)[K]['getData']>>> {
  const apiDefinition = APIRouter[key]

  // NOTE: Type assertion required due to TypeScript limitation
  // When indexing APIRouter[key] with a generic K, TypeScript treats the result
  // as a union of all possible implementations, even though K is constrained.
  // The types are guaranteed correct at the call site through the function signature.
  const result = await apiDefinition.getData(grpcClient, input as never, queryDaemon)
  return result as Awaited<ReturnType<(typeof APIRouter)[K]['getData']>>
}
