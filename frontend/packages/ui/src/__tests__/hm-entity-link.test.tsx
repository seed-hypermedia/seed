// @vitest-environment jsdom
import {queryClient} from '@shm/shared/models/query-client'
import {UniversalAppProvider} from '@shm/shared/routing'
import type {UniversalClient} from '@shm/shared/universal-client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {HMEntityLink} from '../hm-entity-field'

let container: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({defaultOptions: {queries: {retry: false}}})
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  queryClient.clear()
})

// The account's profile is named differently from its home document (the space title).
const universalClient = {
  request: async (key: string, input: any) => {
    if (key === 'Account') {
      return input === 'alice' ? {type: 'account', id: {uid: 'alice'}, metadata: {name: 'Alice Profile'}} : null
    }
    if (key === 'Resource') {
      return {
        type: 'document',
        id: input,
        document: {
          account: input.uid,
          path: input.path?.length ? `/${input.path.join('/')}` : '',
          authors: [],
          genesis: 'g1',
          visibility: 'DEFAULT',
          metadata: {name: input.path?.length ? 'Some Page' : "Alice's Space"},
        },
      }
    }
    return null
  },
} as unknown as UniversalClient

function render(url: string, mode?: 'document' | 'profile') {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <UniversalAppProvider openUrl={() => {}} openRoute={null} universalClient={universalClient}>
          <HMEntityLink url={url} mode={mode} />
        </UniversalAppProvider>
      </QueryClientProvider>,
    )
  })
}

async function pillText(expected: string) {
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(container.querySelector('[data-testid="hm-entity-pill"]')?.textContent).toBe(expected)
  })
}

describe('HMEntityLink', () => {
  it('shows an account field by its profile name, not its space title', async () => {
    render('hm://alice', 'profile')
    await pillText('Alice Profile')
  })

  it('shows a bare account URL without a schema by its profile name', async () => {
    render('hm://alice')
    await pillText('Alice Profile')
  })

  it('still shows a document reference by the document title', async () => {
    render('hm://alice/notes', 'document')
    await pillText('Some Page')
  })
})
