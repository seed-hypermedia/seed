import {isNotificationEventRead} from '@shm/shared/models/notification-read-logic'
import type {NotificationPayload} from '@shm/shared/models/notification-payload'
import {LoadedEventWithNotifMeta} from '@shm/shared/models/activity-service'
import {classifyNotificationEvent} from '@shm/shared/models/notification-event-classifier'
import {describe, expect, it, vi} from 'vitest'
import {
  getMaxLoadedNotificationEventAtMs,
  markNotificationReadAndNavigate,
  getNotificationTargetName,
  notificationAction,
  notificationRouteForPayload,
} from '@shm/shared/models/notification-helpers'

function hmId(uid: string, path: string[] | null = null) {
  return {
    id: `hm://${uid}${path?.length ? `/${path.join('/')}` : ''}`,
    uid,
    path,
    version: null,
    blockRef: null,
    blockRange: null,
    hostname: null,
    scheme: null,
    latest: null,
  }
}

function createMentionEvent(overrides: Partial<LoadedEventWithNotifMeta> = {}) {
  return {
    type: 'citation',
    citationType: 'd',
    id: 'citation-id',
    feedEventId: 'mention-event-1',
    eventAtMs: 1_000,
    time: '2025-01-01T00:00:00Z',
    author: {
      id: hmId('author'),
      metadata: {name: 'Alice'},
    },
    source: {
      id: hmId('source', ['doc']),
      metadata: {name: 'Source Doc'},
    },
    target: {
      id: hmId('target-account'),
      metadata: {name: 'Target'},
    },
    targetFragment: undefined,
    comment: null,
    replyCount: 0,
    ...overrides,
  } as unknown as LoadedEventWithNotifMeta
}

function createReplyEvent(overrides: Partial<LoadedEventWithNotifMeta> = {}) {
  return {
    type: 'comment',
    id: 'comment-id',
    feedEventId: 'reply-event-1',
    eventAtMs: 2_000,
    time: '2025-01-02T00:00:00Z',
    author: {
      id: hmId('author-2'),
      metadata: {name: 'Bob'},
    },
    replyParentAuthor: {
      id: hmId('target-account'),
      metadata: {name: 'Target User'},
    },
    comment: {
      id: 'comment-version-cid',
    },
    target: {
      id: hmId('site', ['post']),
      metadata: {name: 'Post'},
    },
    replyingComment: null,
    commentId: hmId('author-2', ['comment']),
    replyCount: 1,
    ...overrides,
  } as unknown as LoadedEventWithNotifMeta
}

function createMentionPayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    feedEventId: 'mention-event-1',
    eventAtMs: 1_000,
    reason: 'mention',
    eventType: 'citation',
    author: {uid: 'author', name: 'Alice', icon: null},
    target: {uid: 'source', path: ['doc'], name: 'Source Doc'},
    commentId: null,
    sourceId: null,
    citationType: 'd',
    ...overrides,
  }
}

function createReplyPayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    feedEventId: 'reply-event-1',
    eventAtMs: 2_000,
    reason: 'reply',
    eventType: 'comment',
    author: {uid: 'author-2', name: 'Bob', icon: null},
    target: {uid: 'site', path: ['post'], name: 'Post'},
    commentId: 'comment-version-cid',
    sourceId: null,
    citationType: null,
    ...overrides,
  }
}

describe('notifications page helpers', () => {
  it.each(['comment', 'citation'])(
    'opens the root thread and selects the source %s notification reply',
    (eventType) => {
      const payload = createReplyPayload({
        eventType,
        citationType: eventType === 'citation' ? 'c' : null,
        commentId: 'author/reply',
        threadRoot: 'other/root',
      })
      expect(notificationRouteForPayload(payload)).toMatchObject({
        key: 'document',
        id: {uid: 'site', path: ['post']},
        panel: {key: 'comments', openComment: 'other/root', replyCommentId: 'author/reply'},
      })
    },
  )

  it('opens a root comment without selecting a reply', () => {
    const payload = createReplyPayload({commentId: 'author/root', threadRoot: ''})
    expect(notificationRouteForPayload(payload)).toMatchObject({
      panel: {key: 'comments', openComment: 'author/root'},
    })
    const route = notificationRouteForPayload(payload)
    expect(
      route && 'panel' in route && route.panel && 'replyCommentId' in route.panel && route.panel.replyCommentId,
    ).toBeFalsy()
  })

  it('classifies mention notifications for selected account root target', () => {
    const event = createMentionEvent()
    expect(classifyNotificationEvent(event, 'target-account')).toBe('mention')
  })

  it('classifies mention notifications for selected account path targets', () => {
    const event = createMentionEvent({
      target: {
        id: hmId('target-account', ['foo', 'bar']),
        metadata: {name: 'Target Doc'},
      } as any,
    })
    expect(classifyNotificationEvent(event, 'target-account')).toBe('mention')
  })

  it('classifies reply notifications when parent author matches selected account', () => {
    const event = createReplyEvent()
    expect(classifyNotificationEvent(event, 'target-account')).toBe('reply')
  })

  it('classifies mention notifications from comment body embeds', () => {
    const event = createReplyEvent({
      replyParentAuthor: null,
      target: {
        id: hmId('some-other-account', ['post']),
        metadata: {name: 'Post'},
      } as any,
      comment: {
        id: 'comment-version-cid',
        targetAccount: 'some-other-account',
        content: [
          {
            block: {
              id: 'p1',
              type: 'Paragraph',
              text: 'ping',
              attributes: {},
              annotations: [
                {
                  type: 'Embed',
                  starts: [0],
                  ends: [1],
                  link: 'hm://target-account',
                },
              ],
            },
          },
        ],
      } as any,
    })
    expect(classifyNotificationEvent(event, 'target-account')).toBe('mention')
  })

  it('classifies discussion notifications when selected account authored the target document', () => {
    const event = createReplyEvent({
      replyParentAuthor: null,
      target: {
        id: hmId('site-owner', ['post']),
        metadata: {name: 'Post'},
      } as any,
      targetAuthorUids: ['target-account'],
      comment: {
        id: 'comment-version-cid',
        threadRoot: undefined,
      } as any,
    })
    expect(classifyNotificationEvent(event, 'target-account')).toBe('discussion')
  })

  it('suppresses citation discussion notifications to avoid duplicates', () => {
    const event = createMentionEvent({
      citationType: 'c',
      target: {
        id: hmId('site-owner', ['post']),
        metadata: {name: 'Post'},
      } as any,
      targetAuthorUids: ['target-account'],
      comment: {
        id: 'comment-version-cid',
        threadRoot: undefined,
      } as any,
    })
    expect(classifyNotificationEvent(event, 'target-account')).toBeNull()
  })

  it('ignores self-authored comment body mentions', () => {
    const event = createReplyEvent({
      replyParentAuthor: null,
      author: {
        id: hmId('target-account'),
        metadata: {name: 'Self'},
      } as any,
      comment: {
        id: 'comment-version-cid',
        targetAccount: 'some-other-account',
        content: [
          {
            block: {
              id: 'p1',
              type: 'Paragraph',
              text: 'ping',
              attributes: {},
              annotations: [
                {
                  type: 'Embed',
                  starts: [0],
                  ends: [1],
                  link: 'hm://target-account',
                },
              ],
            },
          },
        ],
      } as any,
    })
    expect(classifyNotificationEvent(event, 'target-account')).toBeNull()
  })

  it('filters out events for other selected accounts', () => {
    const mention = createMentionEvent()
    const reply = createReplyEvent()
    expect(classifyNotificationEvent(mention, 'another-account')).toBeNull()
    expect(classifyNotificationEvent(reply, 'another-account')).toBeNull()
  })

  it('opens reply notifications in the document with Discussions in the right panel', () => {
    const payload = createReplyPayload()
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({uid: 'site', path: ['post']}),
      panel: {
        key: 'comments',
        id: expect.objectContaining({uid: 'site', path: ['post']}),
        openComment: 'comment-version-cid',
      },
    })
  })

  it('creates route for mention notifications', () => {
    const payload = createMentionPayload()
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({uid: 'source', path: ['doc']}),
    })
  })

  it('creates mention routes focused on the originating content block and version', () => {
    const payload = createMentionPayload({
      target: {uid: 'source', path: ['doc'], name: 'Source Doc', version: 'source-version', blockRef: 'block-1'},
    })
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({
        uid: 'source',
        path: ['doc'],
        version: 'source-version',
        blockRef: 'block-1',
      }),
    })
  })

  it('navigates before marking an event as read', async () => {
    const callOrder: string[] = []
    const item = createReplyPayload()
    markNotificationReadAndNavigate({
      accountUid: 'target-account',
      item,
      markEventRead: async () => {
        callOrder.push('mark')
      },
      navigate: () => {
        callOrder.push('navigate')
      },
    })
    expect(callOrder).toEqual(['navigate', 'mark'])
  })

  it('still navigates when marking an event as read fails', async () => {
    const navigate = vi.fn()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const item = createReplyPayload()

    markNotificationReadAndNavigate({
      accountUid: 'target-account',
      item,
      markEventRead: async () => {
        throw new Error('notify server failed')
      },
      navigate,
    })

    expect(navigate).toHaveBeenCalledWith({
      key: 'document',
      id: expect.objectContaining({uid: 'site', path: ['post']}),
      panel: {
        key: 'comments',
        id: expect.objectContaining({uid: 'site', path: ['post']}),
        openComment: 'comment-version-cid',
      },
    })

    await Promise.resolve()
    expect(consoleError).toHaveBeenCalledWith(
      '[markNotificationReadAndNavigate] Failed to mark notification as read',
      expect.any(Error),
    )
    consoleError.mockRestore()
  })

  it('words each notification as an action between the author and the document', () => {
    expect(notificationAction(createMentionPayload())).toBe('mentioned you in')
    expect(notificationAction(createReplyPayload())).toBe('replied to your comment in')
    expect(notificationAction(createReplyPayload({reason: 'discussion'}))).toBe('started a discussion on')
  })

  it('names the target document from its metadata, then its path', () => {
    expect(getNotificationTargetName(createMentionPayload({eventType: 'comment'}))).toBe('Source Doc')
    expect(
      getNotificationTargetName(createMentionPayload({target: {uid: 'source', path: ['fallback-doc'], name: null}})),
    ).toBe('fallback-doc')
  })

  it('prefers the resolved document name over the stored one', () => {
    const payload = createReplyPayload({target: {uid: 'site', path: ['post'], name: 'Stored Post'}})
    expect(getNotificationTargetName(payload, 'Updated Post')).toBe('Updated Post')
    expect(getNotificationTargetName(payload, undefined)).toBe('Stored Post')
  })

  it('computes mark-all timestamp from latest loaded event', () => {
    const notifications = [createMentionPayload({eventAtMs: 10}), createReplyPayload({eventAtMs: 20})]
    expect(getMaxLoadedNotificationEventAtMs(notifications, 1)).toBe(20)
    expect(getMaxLoadedNotificationEventAtMs([], 99)).toBe(99)
  })

  it('creates route for ref (site-doc-update) notifications', () => {
    const payload: NotificationPayload = {
      feedEventId: 'ref-event-1',
      eventAtMs: 3_000,
      reason: 'site-doc-update',
      eventType: 'ref',
      author: {uid: 'author', name: 'Alice', icon: null},
      target: {uid: 'site-owner', path: ['updated-page'], name: 'Updated Page'},
      commentId: null,
      sourceId: null,
      citationType: null,
    }
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({uid: 'site-owner', path: ['updated-page']}),
    })
  })

  it('returns null for ref notifications without target uid', () => {
    const payload: NotificationPayload = {
      feedEventId: 'ref-event-2',
      eventAtMs: 3_000,
      reason: 'site-doc-update',
      eventType: 'ref',
      author: {uid: 'author', name: 'Alice', icon: null},
      target: {uid: '', path: null, name: null},
      commentId: null,
      sourceId: null,
      citationType: null,
    }
    expect(notificationRouteForPayload(payload)).toBeNull()
  })

  it('creates correct route for citation with source path', () => {
    // Simulates the corrected payload where target contains the source (citing) doc info
    const payload = createMentionPayload({
      target: {uid: 'citing-account', path: ['their', 'document'], name: 'Their Doc'},
    })
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({uid: 'citing-account', path: ['their', 'document']}),
    })
  })

  it('navigates to source document path for citation mention, not home document', () => {
    // Regression: citation mentions previously lost the source path, navigating to
    // the home document of the citing account instead of the specific sub-document.
    const payload: NotificationPayload = {
      feedEventId: 'regression-1',
      eventAtMs: 1_000,
      reason: 'mention',
      eventType: 'citation',
      author: {uid: 'author', name: 'Alice', icon: null},
      // target must contain source (citing) doc info per server convention
      target: {uid: 'other-account', path: ['deep', 'nested', 'page'], name: 'Nested Page'},
      commentId: null,
      sourceId: null,
      citationType: 'd',
    }
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({
        uid: 'other-account',
        path: ['deep', 'nested', 'page'],
      }),
    })
    // Must NOT navigate to the home document (path: null)
    expect((route as any).id.path).not.toBeNull()
  })

  it('navigates to comment on source document for comment citation', () => {
    const payload: NotificationPayload = {
      feedEventId: 'regression-2',
      eventAtMs: 1_000,
      reason: 'mention',
      eventType: 'citation',
      author: {uid: 'author', name: 'Alice', icon: null},
      target: {uid: 'site-owner', path: ['blog-post'], name: 'Blog Post'},
      commentId: 'comment-abc',
      sourceId: null,
      citationType: 'c',
    }
    const route = notificationRouteForPayload(payload)
    expect(route).toEqual({
      key: 'document',
      id: expect.objectContaining({uid: 'site-owner', path: ['blog-post']}),
      panel: {
        key: 'comments',
        id: expect.objectContaining({uid: 'site-owner', path: ['blog-post']}),
        openComment: 'comment-abc',
      },
    })
  })

  it('does not navigate when route is null for unknown event types', () => {
    const payload: NotificationPayload = {
      feedEventId: 'unknown-1',
      eventAtMs: 1_000,
      reason: 'mention',
      eventType: 'unknown',
      author: {uid: 'author', name: 'Alice', icon: null},
      target: {uid: 'account', path: null, name: null},
      commentId: null,
      sourceId: null,
      citationType: null,
    }
    expect(notificationRouteForPayload(payload)).toBeNull()
  })

  it('does not navigate when comment notification has empty target uid', () => {
    const payload: NotificationPayload = {
      feedEventId: 'empty-uid-1',
      eventAtMs: 1_000,
      reason: 'reply',
      eventType: 'comment',
      author: {uid: 'author', name: 'Alice', icon: null},
      target: {uid: '', path: null, name: null},
      commentId: 'comment-1',
      sourceId: null,
      citationType: null,
    }
    expect(notificationRouteForPayload(payload)).toBeNull()
  })

  it('applies read rules with watermark and explicit read event IDs', () => {
    const readState = {
      accountId: 'target-account',
      markAllReadAtMs: 1000,
      readEvents: [{eventId: 'explicit-read', eventAtMs: 2000}],
      dirty: false,
      lastSyncAtMs: null,
      lastSyncError: null,
    }

    expect(
      isNotificationEventRead({
        readState,
        eventId: 'older-than-watermark',
        eventAtMs: 900,
      }),
    ).toBe(true)
    expect(
      isNotificationEventRead({
        readState,
        eventId: 'explicit-read',
        eventAtMs: 2000,
      }),
    ).toBe(true)
    expect(
      isNotificationEventRead({
        readState,
        eventId: 'unread',
        eventAtMs: 2500,
      }),
    ).toBe(false)
  })
})
