// @vitest-environment jsdom
import type {HMDocumentInfo, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {documentInfoQueryKey} from '@shm/shared/models/query-keys'
import {UniversalAppProvider} from '@shm/shared/routing'
import type {UniversalClient} from '@shm/shared/universal-client'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {createRoot} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {expect, it, vi} from 'vitest'
import {SiteFileBrowser} from '../site-file-browser'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

// Keep React Query's scheduled observer notifications inside act, including between polls.
async function eventually(assert: () => void) {
  const deadline = Date.now() + 2000
  while (true) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    try {
      assert()
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
    }
  }
}

it('reveals 46 expanded Cards together with one info request per uncached frontier', async () => {
  const home = hmId('site')
  const group = hmId('site', {path: ['group']})
  const ids = Array.from({length: 46}, (_, i) => hmId('site', {path: ['group', `slug-${i}`]}))
  const pages = new Map<string, HMDocumentInfo>()
  function put(id: UnpackedHypermediaId, name: string, navigationCards: string[] = [], extra: object = {}) {
    pages.set(id.id, {type: 'document', id, metadata: {name}, navigationCards, ...extra} as HMDocumentInfo)
  }
  put(home, 'Home', [group.id])
  put(
    group,
    'Group',
    ids.map((id) => id.id),
  )
  ids.slice(0, -1).forEach((id, i) => put(id, `Page ${i}`, [], {visibility: i === 3 ? 'PRIVATE' : 'PUBLIC'}))
  const moved = ids.slice(0, 2).map((id, i) => {
    const target = hmId('other', {path: [`target-${i}`]})
    put(id, '', [], {redirectInfo: {type: 'redirect', target: target.id, republish: i === 1}})
    put(target, `Moved ${i}`)
    return target
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let finishMoves!: () => void
  const movesGate = new Promise<void>((resolve) => {
    finishMoves = resolve
  })
  const calls: {key: string; ids: string[]}[] = []
  const client = {
    async request(key: string, input: UnpackedHypermediaId | {ids: UnpackedHypermediaId[]}) {
      if (key === 'Query') return {in: home, results: []}
      const keys = ('ids' in input ? input.ids : [input]).map((id) => id.id)
      calls.push({key, ids: keys})
      if (keys.includes(ids[0]!.id)) await gate
      if (keys.includes(moved[0]!.id)) await movesGate
      const result = keys.map((key) => pages.get(key) ?? null)
      return key === 'BatchDocumentInfo' ? result : result[0]
    },
  } as UniversalClient
  const cache = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <UniversalAppProvider universalClient={client} openUrl={() => {}} openRoute={() => {}}>
            <TooltipProvider>
              <SiteFileBrowser siteId={home} activeDocumentId={null} />
            </TooltipProvider>
          </UniversalAppProvider>
        </QueryClientProvider>,
      ),
    )
    await eventually(() => {
      expect(container.querySelector('[aria-label="Expand Group"]')).toBeTruthy()
    })
    expect(container.querySelector('[aria-label="Expand Group"]')!.closest('[role="treeitem"]')!.classList).toContain(
      'ml-4',
    )
    expect(calls.flatMap((c) => c.ids)).toEqual([home.id, group.id])
    calls.length = 0
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Expand Group"]')!.click())
    const rows = container.querySelector('[role="group"]')!
    expect(rows.textContent).not.toContain('slug-')
    expect(rows.querySelectorAll('[role="treeitem"]')).toHaveLength(0)
    expect(rows.querySelectorAll('[role="status"]')).toHaveLength(1)
    await act(async () => release())
    await eventually(() => {
      expect(calls.at(-1)?.ids).toEqual(moved.map((id) => id.id))
    })
    expect(rows.querySelectorAll('[role="treeitem"]')).toHaveLength(0)
    expect(rows.querySelectorAll('[role="status"]')).toHaveLength(1)
    await act(async () => finishMoves())
    await eventually(() => {
      expect(rows.querySelectorAll('[role="treeitem"]')).toHaveLength(46)
    })
    expect(rows.querySelectorAll('[role="treeitem"].ml-4')).toHaveLength(0)
    expect(rows.textContent).toContain('Moved 0Moved 1Page 2Page 3')
    expect(rows.textContent).toContain('Could not load page.')
    expect(calls).toEqual(
      [ids, moved].map((frontier) => ({key: 'BatchDocumentInfo', ids: frontier.map((id) => id.id)})),
    )
    put(moved[1]!, 'Updated republish')
    await act(async () => {
      await cache.invalidateQueries(documentInfoQueryKey(moved[1]!.id))
    })
    await eventually(() => {
      expect(rows.textContent).toContain('Updated republish')
    })
    expect(calls.at(-1)).toEqual({key: 'BatchDocumentInfo', ids: [moved[1]!.id]})
  } finally {
    act(() => root.unmount())
    cache.clear()
    container.remove()
    release()
    finishMoves()
  }
})

it('retries an unavailable Card by fetching its page from the network', async () => {
  const home = hmId('site')
  const remote = hmId('other', {path: ['remote']})
  // The local index lacks the linked page until the client fetches it from the network.
  const pages = new Map<string, HMDocumentInfo>([
    [home.id, {type: 'document', id: home, metadata: {name: 'Home'}, navigationCards: [remote.id]} as HMDocumentInfo],
  ])
  const rediscover = vi.fn(async (_id: UnpackedHypermediaId) => {
    pages.set(remote.id, {type: 'document', id: remote, metadata: {name: 'Remote page'}} as HMDocumentInfo)
    return true
  })
  const client = {
    async request(key: string, input: {ids: UnpackedHypermediaId[]}) {
      if (key === 'Query') return {in: home, results: []}
      if (key !== 'BatchDocumentInfo') throw new Error(`Unexpected ${key}`)
      return input.ids.map((id) => pages.get(id.id) ?? null)
    },
    rediscover,
  } as unknown as UniversalClient
  const cache = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <UniversalAppProvider universalClient={client} openRoute={() => {}} openUrl={() => {}}>
            <TooltipProvider>
              <SiteFileBrowser siteId={home} activeDocumentId={null} />
            </TooltipProvider>
          </UniversalAppProvider>
        </QueryClientProvider>,
      ),
    )
    await eventually(() => expect(container.textContent).toContain('Could not load page.'))
    const retry = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Retry')!
    await act(async () => retry.click())
    await eventually(() => expect(container.querySelector('[role="treeitem"]')?.textContent).toBe('Remote page'))
    expect(container.textContent).not.toContain('Could not load page.')
    expect(rediscover).toHaveBeenCalledWith(expect.objectContaining({id: remote.id}))
  } finally {
    act(() => root.unmount())
    cache.clear()
    container.remove()
  }
})

it('waits for domain Cards and batches canonical targets once, even when one domain fails', async () => {
  const home = hmId('site')
  const links = [
    'hm://site/direct',
    'hm://docs.example/a',
    'hm://other/a',
    'hm://unknown.example/missing',
    'hm://docs.example/b',
  ]
  const batches: string[][] = []
  const domains: string[] = []
  let resolveHost!: () => void
  const resolving = new Promise<void>((resolve) => {
    resolveHost = resolve
  })
  const client = {
    async request(key: string, input: {ids: UnpackedHypermediaId[]; domain: string}) {
      if (key === 'Query') return {in: home, results: []}
      if (key === 'GetDomain') {
        domains.push(input.domain)
        if (input.domain === 'docs.example') {
          await resolving
          return {registeredAccountUid: 'other'}
        }
        return {}
      }
      if (key !== 'BatchDocumentInfo') throw new Error(`Unexpected ${key}`)
      batches.push(input.ids.map((id) => id.id))
      return input.ids.map((id) => ({
        type: 'document',
        id,
        metadata: {name: `Title ${id.path?.at(-1)}`},
        navigationCards: id.id === home.id ? links : [],
      }))
    },
  } as UniversalClient
  const options = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, {status: 404}))
  const cache = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <UniversalAppProvider universalClient={client} openRoute={() => {}} openUrl={() => {}}>
            <TooltipProvider>
              <SiteFileBrowser siteId={home} activeDocumentId={null} />
            </TooltipProvider>
          </UniversalAppProvider>
        </QueryClientProvider>,
      ),
    )
    await eventually(() => expect(domains).toEqual(['docs.example', 'unknown.example']))
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(0)
    expect(container.querySelectorAll('[aria-label="Loading navigation"]')).toHaveLength(1)
    expect(batches).toEqual([[home.id]])
    await act(async () => resolveHost())
    await eventually(() => expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(4))
    expect(container.querySelector('[role="tree"]')?.textContent).toBe(
      'Title directTitle aTitle aCould not resolve hm://unknown.example/missing.Title b',
    )
    expect(batches).toEqual([[home.id], ['hm://site/direct', 'hm://other/a', 'hm://other/b']])
    expect(options).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    cache.clear()
    options.mockRestore()
    container.remove()
    resolveHost()
  }
})

it.each(['home', 'nested', 'redirect', 'domain'] as const)(
  'preserves mounted rows and expansion while a %s Card loads',
  async (scenario) => {
    const home = hmId('site')
    const section = hmId('site', {path: ['section']})
    const parent = scenario === 'home' ? home : section
    const path = parent.path ?? []
    const guides = hmId('site', {path: [...path, 'guides']})
    const child = hmId('site', {path: [...path, 'guides', 'child']})
    const added = hmId('site', {path: [...path, 'added-slug']})
    const target = hmId('other', {path: ['target-slug']})
    const card = scenario === 'domain' ? 'hm://docs.example/target-slug' : added.id
    const pages = new Map<string, HMDocumentInfo>()
    function put(id: UnpackedHypermediaId, name: string, navigationCards: string[] = [], extra: object = {}) {
      pages.set(id.id, {type: 'document', id, metadata: {name}, navigationCards, ...extra} as HMDocumentInfo)
    }
    if (parent === section) put(home, 'Home', [section.id])
    put(parent, 'Parent', [guides.id])
    put(guides, 'Guides', [child.id])
    put(child, 'Child page')
    put(target, 'Added page')
    put(added, 'Added page', [], scenario === 'redirect' ? {redirectInfo: {type: 'redirect', target: target.id}} : {})
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const batches: string[][] = []
    let waiting = false
    const blocked = scenario === 'redirect' || scenario === 'domain' ? target.id : added.id
    let resolving = false
    let resolveDomain!: () => void
    const domainGate = new Promise<void>((resolve) => {
      resolveDomain = resolve
    })
    const client = {
      async request(key: string, input: UnpackedHypermediaId | {ids: UnpackedHypermediaId[]}) {
        if (key === 'Query') return {in: home, results: []}
        if (key === 'GetDomain') {
          resolving = true
          await domainGate
          return {registeredAccountUid: 'other'}
        }
        const ids = ('ids' in input ? input.ids : [input]).map((id) => id.id)
        batches.push(ids)
        if (ids.includes(blocked)) {
          waiting = true
          await gate
        }
        const result = ids.map((id) => pages.get(id) ?? null)
        return 'ids' in input ? result : result[0]
      },
    } as UniversalClient
    const cache = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const expand = async (name: string) => {
      const selector = `[aria-label="Expand ${name}"]`
      await eventually(() => expect(container.querySelector(selector)).toBeTruthy())
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click())
    }
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={cache}>
            <UniversalAppProvider universalClient={client} openUrl={() => {}} openRoute={() => {}}>
              <TooltipProvider>
                <SiteFileBrowser siteId={home} activeDocumentId={null} />
              </TooltipProvider>
            </UniversalAppProvider>
          </QueryClientProvider>,
        ),
      )
      if (parent === section) await expand('Parent')
      await expand('Guides')
      await eventually(() => expect(container.textContent).toContain('Child page'))
      const open = container.querySelector('[aria-label="Collapse Guides"]')
      const expectLoadingOnlyNewCard = () => {
        expect(container.querySelector('[aria-label="Collapse Guides"]')).toBe(open)
        expect(container.textContent).toContain('Child page')
        expect(container.textContent).not.toContain('-slug')
        expect(container.querySelectorAll('[aria-label="Loading navigation"]')).toHaveLength(1)
      }

      batches.length = 0
      put(parent, 'Parent', [guides.id, card])
      await act(async () => {
        await cache.invalidateQueries(documentInfoQueryKey(parent.id))
      })
      if (scenario === 'domain') {
        await eventually(() => expect(resolving).toBe(true))
        expectLoadingOnlyNewCard()
        await act(async () => resolveDomain())
      }
      await eventually(() => expect(waiting).toBe(true))
      expectLoadingOnlyNewCard()
      await act(async () => release())
      await eventually(() => expect(container.textContent).toContain('Added page'))
      expect(container.querySelector('[aria-label="Collapse Guides"]')).toBe(open)
      expect(container.textContent).toContain('Child page')
      expect(batches).toEqual(
        scenario === 'redirect' ? [[parent.id], [added.id], [target.id]] : [[parent.id], [blocked]],
      )
    } finally {
      resolveDomain()
      release()
      act(() => root.unmount())
      cache.clear()
      container.remove()
    }
  },
)
