// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import type {OutlineEmbeds} from '../../outline'
import {UniversalAppContext} from '../../routing'
import {hmId} from '../../utils/entity-id-url'
import {useOutlineEmbeds} from '../outline-embeds'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const documentResponse = (id: ReturnType<typeof hmId>, name: string) => ({
  type: 'document' as const,
  id,
  document: {
    version: 'v1',
    account: id.uid,
    path: '',
    authors: [],
    content: [],
    metadata: {name},
    genesis: 'genesis1',
    visibility: 'DEFAULT',
    createTime: '',
    updateTime: '',
  },
})

const plan = hmId('uid1', {path: ['plan']})
const moved = hmId('uid1', {path: ['moved']})

describe('useOutlineEmbeds', () => {
  let container: HTMLDivElement
  let root: Root
  let embeds: OutlineEmbeds
  let request: ReturnType<typeof vi.fn>
  let render: (links: string[]) => Promise<void>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    request = vi.fn(async (_key: string, id: {id: string}) => {
      if (id.id === plan.id) return documentResponse(plan, 'Plan')
      if (id.id === moved.id) return {type: 'redirect', id: moved, redirectTarget: plan, republish: false}
      return {type: 'not-found', id}
    })
    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
    const context = {
      universalClient: {request},
      domainResolver: async () => ({registeredAccountUid: 'uid1', isGateway: false}),
    } as any
    function Harness({links}: {links: string[]}) {
      embeds = useOutlineEmbeds(links)
      return null
    }
    render = async (links) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <UniversalAppContext.Provider value={context}>
              <Harness links={links} />
            </UniversalAppContext.Provider>
          </QueryClientProvider>,
        )
      })
      for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))))
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('returns loaded documents by link, following moves and domain links', async () => {
    await render(['hm://uid1/plan', 'hm://uid1/moved', 'hm://example.com/plan', 'hm://uid1/missing'])
    expect(Object.keys(embeds)).toEqual(['hm://uid1/plan', 'hm://uid1/moved', 'hm://example.com/plan'])
    expect(embeds['hm://uid1/moved']!.metadata.name).toBe('Plan')
  })

  it('does not show the document of a replaced embed under the new link', async () => {
    await render(['hm://uid1/plan'])
    await render(['hm://uid1/missing'])
    expect(embeds).toEqual({})
  })

  it('keeps the same result while nothing changes', async () => {
    const links = ['hm://uid1/plan']
    await render(links)
    const before = embeds
    await render(links)
    expect(embeds).toBe(before)
  })
})
