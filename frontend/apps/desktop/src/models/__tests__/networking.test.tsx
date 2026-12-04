import {grpcClient} from '@/grpc-client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import React, {useEffect} from 'react'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {useConnectedPeers, useDomainsByPeerId, usePeers} from '../networking'

vi.mock('@/grpc-client', () => ({
  grpcClient: {
    daemon: {
      listDomains: vi.fn(),
    },
    networking: {
      listPeers: vi.fn(),
    },
  },
}))

vi.mock('../gateway-settings', () => ({
  useGatewayUrl: vi.fn(),
}))

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true})

function DomainsProbe({onData}: {onData: (domainsByPeerId: Map<string, string[]>) => void}) {
  const query = useDomainsByPeerId({
    retry: false,
  })
  useEffect(() => {
    if (query.data) onData(query.data)
  }, [onData, query.data])
  return null
}

function renderProbe(onData: (domainsByPeerId: Map<string, string[]>) => void) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <DomainsProbe onData={onData} />
      </QueryClientProvider>,
    )
  })
  return {container, root}
}

async function waitForQueryData(onData: ReturnType<typeof vi.fn>) {
  for (let i = 0; i < 10 && !onData.mock.calls.length; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  expect(onData).toHaveBeenCalled()
}

describe('useDomainsByPeerId', () => {
  let container: HTMLDivElement | undefined
  let root: Root | undefined

  beforeEach(() => {
    vi.mocked(grpcClient.daemon.listDomains).mockReset()
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount()
      })
    }
    container?.remove()
    root = undefined
    container = undefined
  })

  test('groups sorted unique domains by peer id', async () => {
    vi.mocked(grpcClient.daemon.listDomains).mockResolvedValue({
      domains: [
        {domain: 'beta.example', peerId: 'peer-1'},
        {domain: 'alpha.example', peerId: 'peer-1'},
        {domain: 'beta.example', peerId: 'peer-1'},
        {domain: 'peer-two.example', peerId: 'peer-2'},
        {domain: '', peerId: 'peer-3'},
        {domain: 'missing-peer.example', peerId: ''},
      ],
    } as any)

    const onData = vi.fn()
    const rendered = renderProbe(onData)
    container = rendered.container
    root = rendered.root

    await waitForQueryData(onData)
    const domainsByPeerId = onData.mock.calls.at(-1)?.[0] as Map<string, string[]>

    expect(domainsByPeerId.get('peer-1')).toEqual(['alpha.example', 'beta.example'])
    expect(domainsByPeerId.get('peer-2')).toEqual(['peer-two.example'])
    expect(domainsByPeerId.has('peer-3')).toBe(false)
    expect(domainsByPeerId.has('')).toBe(false)
  })
})

function PeersProbe({connected, onData}: {connected: boolean; onData: (peers: unknown) => void}) {
  const all = usePeers(false, {enabled: !connected})
  const live = useConnectedPeers({enabled: connected})
  const data = connected ? live.data : all.data
  useEffect(() => {
    if (data) onData(data)
  }, [onData, data])
  return null
}

describe('usePeers', () => {
  let container: HTMLDivElement | undefined
  let root: Root | undefined

  function render(connected: boolean, onData: (peers: unknown) => void) {
    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <PeersProbe connected={connected} onData={onData} />
        </QueryClientProvider>,
      )
    })
  }

  beforeEach(() => {
    vi.mocked(grpcClient.networking.listPeers).mockReset()
    vi.mocked(grpcClient.networking.listPeers).mockResolvedValue({
      peers: [
        {id: 'peer-1', connectionStatus: 1},
        {id: 'peer-2', connectionStatus: 0},
      ],
    } as any)
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount()
      })
    }
    container?.remove()
    root = undefined
    container = undefined
  })

  test('asks the daemon for connected peers only when that is all it shows', async () => {
    const onData = vi.fn()
    render(true, onData)

    await waitForQueryData(onData)

    expect(grpcClient.networking.listPeers).toHaveBeenCalledWith({connectedOnly: true})
    expect((onData.mock.calls.at(-1)?.[0] as {id: string}[]).map((peer) => peer.id)).toEqual(['peer-1'])
  })

  test('lists every stored peer for the full list', async () => {
    const onData = vi.fn()
    render(false, onData)

    await waitForQueryData(onData)

    const request = vi.mocked(grpcClient.networking.listPeers).mock.calls[0]?.[0] as {connectedOnly?: boolean}
    expect(request.connectedOnly).toBeUndefined()
    expect((onData.mock.calls.at(-1)?.[0] as {id: string}[]).map((peer) => peer.id)).toEqual(['peer-1', 'peer-2'])
  })
})
