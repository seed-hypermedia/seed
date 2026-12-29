import {renderToStaticMarkup} from 'react-dom/server'
import {beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  useLocalKeyPairMock: vi.fn(),
  useWebAccountUidMock: vi.fn(),
  useWebNotificationInboxMock: vi.fn(),
  useWebNotificationReadStateMock: vi.fn(),
  useWebMarkNotificationEventReadMock: vi.fn(),
  useWebMarkNotificationEventUnreadMock: vi.fn(),
  useWebMarkAllNotificationsReadMock: vi.fn(),
  useUniversalAppContextMock: vi.fn(),
  useAccountMock: vi.fn(),
  useQueryMock: vi.fn(),
  useWebNotificationConfigMock: vi.fn(),
}))

vi.mock('@/auth', () => ({
  useLocalKeyPair: mocks.useLocalKeyPairMock,
}))

vi.mock('@/web-notifications', () => ({
  useWebAccountUid: mocks.useWebAccountUidMock,
  useWebNotificationInbox: mocks.useWebNotificationInboxMock,
  useWebNotificationReadState: mocks.useWebNotificationReadStateMock,
  useWebMarkNotificationEventRead: mocks.useWebMarkNotificationEventReadMock,
  useWebMarkNotificationEventUnread: mocks.useWebMarkNotificationEventUnreadMock,
  useWebMarkAllNotificationsRead: mocks.useWebMarkAllNotificationsReadMock,
  useWebNotificationConfig: mocks.useWebNotificationConfigMock,
  useWebSetNotificationConfig: () => ({mutateAsync: vi.fn()}),
  useWebRemoveNotificationConfig: () => ({mutateAsync: vi.fn()}),
  useWebResendNotificationConfigVerification: () => ({mutateAsync: vi.fn()}),
}))

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: mocks.useAccountMock,
}))

// The only query the inbox runs itself asks the space's site who its server is.
vi.mock('@tanstack/react-query', async () => ({
  ...(await vi.importActual<typeof import('@tanstack/react-query')>('@tanstack/react-query')),
  useQuery: mocks.useQueryMock,
}))

vi.mock('@remix-run/react', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@shm/shared', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared')>('@shm/shared')
  return {
    ...actual,
    routeToHref: () => '/',
    useUniversalAppContext: mocks.useUniversalAppContextMock,
  }
})

import {TooltipProvider} from '@shm/ui/tooltip'
import {WebNotificationInbox} from '../web-notification-inbox'

describe('WebNotificationInbox', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useWebAccountUidMock.mockReturnValue('account-1')
    mocks.useAccountMock.mockReturnValue({data: {metadata: {}}})
    mocks.useQueryMock.mockReturnValue({data: undefined, isFetched: false})
    mocks.useWebNotificationConfigMock.mockReturnValue({data: undefined, isLoading: false, isError: false})
    mocks.useUniversalAppContextMock.mockReturnValue({
      origin: 'https://seed.example.com',
      originHomeId: {uid: 'site-1'},
    })
    mocks.useWebNotificationReadStateMock.mockReturnValue({
      data: undefined,
      error: null,
    })
    mocks.useWebMarkNotificationEventReadMock.mockReturnValue({
      mutateAsync: vi.fn(),
      mutate: vi.fn(),
      isLoading: false,
    })
    mocks.useWebMarkNotificationEventUnreadMock.mockReturnValue({
      mutateAsync: vi.fn(),
      mutate: vi.fn(),
      isLoading: false,
    })
    mocks.useWebMarkAllNotificationsReadMock.mockReturnValue({
      mutateAsync: vi.fn(),
      mutate: vi.fn(),
      isLoading: false,
    })
  })

  it('shows a relogin message when the session has no notify server URL', () => {
    mocks.useLocalKeyPairMock.mockReturnValue({
      id: 'account-1',
      notifyServerUrl: undefined,
    })

    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <WebNotificationInbox spaceUid="space-1" />
      </TooltipProvider>,
    )

    expect(markup).toContain('Notifications unavailable')
    expect(markup).toContain('Log out and log back in again to use notifications.')
    expect(markup).not.toContain('No notifications yet')
    expect(mocks.useWebNotificationInboxMock).not.toHaveBeenCalled()
    expect(mocks.useWebNotificationReadStateMock).not.toHaveBeenCalled()
    expect(mocks.useWebMarkNotificationEventReadMock).not.toHaveBeenCalled()
    expect(mocks.useWebMarkNotificationEventUnreadMock).not.toHaveBeenCalled()
    expect(mocks.useWebMarkAllNotificationsReadMock).not.toHaveBeenCalled()
  })

  it('shows the query error instead of the empty state when loading notifications fails', () => {
    mocks.useLocalKeyPairMock.mockReturnValue({
      id: 'session-key',
      delegatedAccountUid: 'account-1',
      notifyServerUrl: 'https://notify.example.com',
    })
    mocks.useWebNotificationInboxMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Signer session-key is not authorized to act on behalf of account account-1'),
    })

    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <WebNotificationInbox spaceUid="space-1" />
      </TooltipProvider>,
    )

    expect(markup).toContain('Could not load notifications')
    expect(markup).toContain('Signer session-key is not authorized to act on behalf of account account-1')
    expect(markup).not.toContain('No notifications yet')
  })

  it('scopes notification hooks to the given space, not the site it is viewed on', () => {
    mocks.useLocalKeyPairMock.mockReturnValue({
      id: 'session-key',
      delegatedAccountUid: 'account-1',
      notifyServerUrl: 'https://notify.example.com',
    })
    mocks.useWebNotificationInboxMock.mockReturnValue({
      data: {
        accountId: 'account-1',
        notifications: [],
        hasMore: false,
        oldestEventAtMs: null,
      },
      isLoading: false,
      error: null,
    })

    renderToStaticMarkup(
      <TooltipProvider>
        <WebNotificationInbox spaceUid="space-1" />
      </TooltipProvider>,
    )

    expect(mocks.useWebNotificationInboxMock).toHaveBeenCalledWith('space-1')
    expect(mocks.useWebNotificationReadStateMock).toHaveBeenCalledWith('space-1')
    expect(mocks.useWebMarkNotificationEventReadMock).toHaveBeenCalledWith('space-1')
    expect(mocks.useWebMarkNotificationEventUnreadMock).toHaveBeenCalledWith('space-1')
    expect(mocks.useWebMarkAllNotificationsReadMock).toHaveBeenCalledWith('space-1')
  })

  describe('in a private space', () => {
    const emptyInbox = {
      data: {accountId: 'account-1', notifications: [], hasMore: false, oldestEventAtMs: null},
      isLoading: false,
      error: null,
    }
    const render = () =>
      renderToStaticMarkup(
        <TooltipProvider>
          <WebNotificationInbox spaceUid="space-1" />
        </TooltipProvider>,
      )

    beforeEach(() => {
      mocks.useLocalKeyPairMock.mockReturnValue({
        id: 'account-1',
        notifyServerUrl: 'https://team.example/hm/api/notify',
      })
      mocks.useWebNotificationInboxMock.mockReturnValue(emptyInbox)
      mocks.useAccountMock.mockReturnValue({data: {isPrivate: true, metadata: {siteUrl: 'https://team.example'}}})
      mocks.useQueryMock.mockReturnValue({
        data: {notifyServiceUrl: 'https://team.example/hm/api/notify', peerId: '12D3Team'},
        isFetched: true,
      })
    })

    it('says that the server runs no notify service for it, instead of "No notifications yet"', () => {
      mocks.useWebNotificationConfigMock.mockReturnValue({data: {privateContentPeerId: null}, isError: false})
      const markup = render()
      expect(markup).toContain('No notifications for this space')
      expect(markup).toContain('team.example, does not run a notification service')
      expect(markup).not.toContain('No notifications yet')
    })

    it('shows the usual empty state when the service reads the space\u2019s own server', () => {
      mocks.useWebNotificationConfigMock.mockReturnValue({data: {privateContentPeerId: '12D3Team'}, isError: false})
      const markup = render()
      expect(markup).toContain('No notifications yet')
      expect(markup).not.toContain('No notifications for this space')
    })

    it('says so when the space has no server at all', () => {
      mocks.useAccountMock.mockReturnValue({data: {isPrivate: true, metadata: {}}})
      expect(render()).toContain('This space is private and has no server')
    })
  })
})
