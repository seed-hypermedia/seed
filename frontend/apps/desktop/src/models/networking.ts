import {grpcClient} from '@/grpc-client'
import {PlainMessage, toPlainMessage} from '@bufbuild/protobuf'
import {ConnectError} from '@connectrpc/connect'
import {ConnectionStatus, PeerInfo} from '@shm/shared/client/.generated/networking/v1alpha/networking_pb'
import {BIG_INT} from '@shm/shared/constants'
import {GRPCClient} from '@shm/shared/grpc-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {FetchQueryOptions, UseQueryOptions, useQuery} from '@tanstack/react-query'
export type HMPeerInfo = PlainMessage<PeerInfo>

/** Returns tracked domains grouped by the peer ID they resolve to. */
export function useDomainsByPeerId(options: UseQueryOptions<Map<string, string[]>, ConnectError> = {}) {
  return useQuery<Map<string, string[]>, ConnectError>({
    queryKey: [queryKeys.DOMAINS_LIST],
    queryFn: async () => {
      try {
        const listed = await grpcClient.daemon.listDomains({})
        const byPeerId = new Map<string, string[]>()
        listed.domains.forEach((info) => {
          const peerId = info.peerId.trim()
          const domain = info.domain.trim()
          if (!peerId || !domain) return
          const domains = byPeerId.get(peerId)
          if (domains) domains.push(domain)
          else byPeerId.set(peerId, [domain])
        })
        byPeerId.forEach((domains, peerId) => {
          byPeerId.set(peerId, Array.from(new Set(domains)).sort())
        })
        return byPeerId
      } catch {
        return new Map()
      }
    },
    enabled: true,
    ...options,
  })
}

export function usePeers(filterConnected: boolean, options: UseQueryOptions<HMPeerInfo[] | null, ConnectError> = {}) {
  return useQuery<HMPeerInfo[] | null, ConnectError>({
    queryKey: [queryKeys.PEERS, filterConnected],
    queryFn: async () => {
      try {
        // The connected list is polled by every window, so ask the daemon for
        // just that: it answers from its live connections instead of reading
        // every stored peer.
        const listed = await grpcClient.networking.listPeers(
          filterConnected ? {connectedOnly: true} : {pageSize: BIG_INT},
        )
        if (filterConnected)
          return listed.peers.filter((info) => {
            return info.connectionStatus == ConnectionStatus.CONNECTED
          })
        const peers = listed.peers.map((peer) => toPlainMessage(peer))
        peers.sort((a, b) => b.connectionStatus - a.connectionStatus)
        return peers
      } catch (e) {
        return null
      }
    },
    enabled: true,
    ...options,
  })
}

export function useConnectedPeers(options: UseQueryOptions<PeerInfo[], ConnectError> = {}) {
  // @ts-expect-error
  return usePeers(true, options)
}

function queryPeerInfo(
  grpcClient: GRPCClient,
  deviceId?: string,
): UseQueryOptions<PeerInfo, ConnectError> | FetchQueryOptions<PeerInfo, ConnectError> {
  return {
    queryKey: [queryKeys.GET_PEER_INFO, deviceId],
    enabled: !!deviceId,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
    retry: true,
    queryFn: async () => {
      return await grpcClient.networking.getPeerInfo({deviceId: deviceId})
    },
    onError: (err) => {
      console.error(`queryPeerInfo Error: `, err)
    },
    refetchInterval: 15_000,
    // refetchIntervalInBackground: true,
  }
}

export function usePeerInfo(deviceId?: string) {
  return useQuery<PeerInfo, ConnectError>(queryPeerInfo(grpcClient, deviceId))
}
