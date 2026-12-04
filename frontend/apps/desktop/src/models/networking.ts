import appError from '@/errors'
import {grpcClient} from '@/grpc-client'
import {PlainMessage, toPlainMessage} from '@bufbuild/protobuf'
import {ConnectError} from '@connectrpc/connect'
import {ConnectionStatus, PeerInfo} from '@shm/shared/client/.generated/networking/v1alpha/networking_pb'
import {BIG_INT} from '@shm/shared/constants'
import {GRPCClient} from '@shm/shared/grpc-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {FetchQueryOptions, UseQueryOptions, useQuery} from '@tanstack/react-query'
import {useEffect, useRef, useState} from 'react'
import {useGatewayUrl} from './gateway-settings'

export function useIsOnline() {
  const [isOnline, setIsOnline] = useState(navigator.onLine)
  useEffect(() => {
    function setOnline() {
      setIsOnline(true)
    }
    function setOffline() {
      setIsOnline(false)
    }
    window.addEventListener('online', setOnline)
    window.addEventListener('offline', setOffline)
    return () => {
      window.removeEventListener('online', setOnline)
      window.removeEventListener('offline', setOffline)
    }
  }, [])
  return isOnline
}

async function checkGatewayConnected(gwUrl: string): Promise<0 | 1 | 2> {
  return await fetch(`${gwUrl}/hm/api/config`)
    .then(async (res) => {
      if (res.status === 200) return 2
      return 0
    })
    .catch((e) => {
      if (e.message.match('Failed to fetch')) return 1
      throw e
    })
}

export function useIsGatewayConnected() {
  const [isConnected, setIsConnected] = useState<0 | 1 | 2 | null>(null)
  const promise = useRef<Promise<unknown> | boolean>(true) // true is ready to start, false is stopped, promise is in progress
  const gwUrl = useGatewayUrl()
  useEffect(() => {
    if (!promise.current) promise.current = true
    function start() {
      if (!gwUrl.data) return
      if (promise.current === false) return
      promise.current = checkGatewayConnected(gwUrl.data)
        .then((status) => setIsConnected(status))
        .then(() => {
          return new Promise<void>((resolve) => setTimeout(() => resolve(), 2_000))
        })
        .catch((error) => {
          appError('Unexpected checkGatewayConnected Error', {error})
        })
        .finally(() => {
          start()
        })
    }
    start()
    return () => {
      promise.current = false
    }
  }, [gwUrl.data])
  return isConnected
}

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
