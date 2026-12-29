import {describe, expect, test} from 'bun:test'
import * as triggers from '@/activity-triggers'

describe('activity trigger matching', () => {
  test('matches document comments by resource and optional author', () => {
    const event = {
      account: 'z6Mkauthor',
      newBlob: {
        cid: 'bafycomment',
        blobType: 'Comment',
        author: 'z6Mkauthor',
        resource: 'hm://z6Mkdoc/spec',
      },
    }
    const protobufJsonEvent = {
      data: {
        case: 'newBlob',
        value: {
          cid: 'bafycomment',
          blobType: 'comment',
          author: 'z6Mkauthor',
          resource: 'hm://z6Mkdoc/spec',
        },
      },
    }

    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'document-comment', resource: 'hm://z6Mkdoc/spec', author: 'z6Mkauthor'},
        event,
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'document-comment', resource: 'hm://z6Mkdoc/spec', author: 'z6Mkother'},
        event,
      ),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource({type: 'document-comment', resource: 'hm://z6Mkother/spec'}, event),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'document-comment', resource: 'hm://z6Mkdoc/spec', author: 'z6Mkauthor'},
        protobufJsonEvent,
      ),
    ).toBe(true)
  })

  test('matches user mentions by target account and optional resource prefix', () => {
    const event = {
      newMention: {
        source: 'hm://z6Mksite/docs/spec',
        sourceType: 'doc/Link',
        sourceBlob: {cid: 'bafymention', author: 'z6Mkauthor'},
        target: 'hm://z6Mkmentioned',
      },
    }

    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned'], resourcePrefix: 'hm://z6Mksite'},
        event,
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned'], resourcePrefix: 'hm://z6Mkelse'},
        event,
      ),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource({type: 'user-mention', mentionedAccounts: ['z6Mkmentioned']}, event),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned'], resourcePrefix: 'hm://z6Mksite'},
        {...event, newMention: {...event.newMention, target: 'hm://z6Mkmentioned/profile'}},
      ),
    ).toBe(true)
    expect(triggers.activityMatchesTriggerSource({type: 'user-mention', mentionedAccounts: ['z6Mkother']}, event)).toBe(
      false,
    )
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned'], resourcePrefix: 'hm://z6Mksite'},
        {data: {case: 'newMention', value: event.newMention}},
      ),
    ).toBe(true)

    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned']},
        {type: 'doc-update', targetAuthorUids: ['z6Mkmentioned'], id: 'update-1'},
      ),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned']},
        {
          type: 'comment',
          comment: {content: [{block: {annotations: [{type: 'Embed', link: 'hm://z6Mkmentioned/:profile'}]}}]},
        },
      ),
    ).toBe(true)

    // A document attribute set to the account (owner, maintainer…) is a mention too. The daemon
    // emits it as a metadata/Link mention whose context is the attribute key.
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned']},
        {newMention: {...event.newMention, sourceType: 'metadata/Link', sourceContext: 'owner'}},
      ),
    ).toBe(true)

    // Matches when any account in the list is mentioned.
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'user-mention', mentionedAccounts: ['z6Mkother', 'z6Mkmentioned']},
        event,
      ),
    ).toBe(true)

    // Legacy triggers that stored a single `mentionedAccount` still match.
    expect(
      triggers.activityMatchesTriggerSource({type: 'user-mention', mentionedAccount: 'z6Mkmentioned'} as any, event),
    ).toBe(true)
  })

  test('matches the resolved feed event of a document attribute naming the account', () => {
    // What /api/ListEvents returns when a task document sets `Owner` to the agent's account.
    const cid = 'bafyreih34oqhzivq6xhrsetg3tgrcnrmg4giwysh34wktgcz6ph736kxka'
    const event = {
      type: 'citation',
      citationType: 'd',
      metadataKey: 'Owner',
      feedEventId: `mention-${cid}--hm://z6Mkagent`,
      author: {id: {uid: 'z6Mkuser', id: 'hm://z6Mkuser', path: []}},
      source: {id: {id: 'hm://z6Mksite/tasks/fix-it', uid: 'z6Mksite', path: ['tasks', 'fix-it'], version: cid}},
      target: {id: {id: 'hm://z6Mkagent', uid: 'z6Mkagent', path: []}},
    }
    const source = {type: 'user-mention' as const, mentionedAccounts: ['z6Mkagent']}

    expect(triggers.activityMatchesTriggerSource(source, event)).toBe(true)
    expect(triggers.activityMatchesTriggerSource({...source, mentionedAccounts: ['z6Mkother']}, event)).toBe(false)
    // The agent naming itself as the owner is not someone summoning it.
    expect(
      triggers.activityMatchesTriggerSource(
        {...source, mentionedAccounts: ['self']},
        {...event, author: {id: {uid: 'z6Mkagent', id: 'hm://z6Mkagent', path: []}}},
        {ownAccounts: ['z6Mkagent']},
      ),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource({...source, mentionedAccounts: ['self']}, event, {
        ownAccounts: ['z6Mkagent'],
      }),
    ).toBe(true)
  })

  test('matches comments on documents an account authored, but not its own comments', () => {
    const source = {type: 'document-author-comment' as const, documentAuthors: ['z6Mkagent']}
    const comment = (author: string, targetAuthorUids: string[] | undefined, type = 'comment') => ({
      type,
      author: {id: {uid: author, id: `hm://${author}`, path: []}},
      comment: {author, targetAccount: 'z6Mksite', targetPath: '/notes', content: []},
      target: {id: {id: 'hm://z6Mksite/notes', uid: 'z6Mksite', path: ['notes']}},
      ...(targetAuthorUids ? {targetAuthorUids} : {}),
    })

    // Wherever the document lives, what matters is who authored it.
    expect(triggers.activityMatchesTriggerSource(source, comment('z6Mkuser', ['z6Mkother', 'z6Mkagent']))).toBe(true)
    expect(triggers.activityMatchesTriggerSource(source, comment('z6Mkuser', ['z6Mkother']))).toBe(false)
    expect(triggers.activityMatchesTriggerSource(source, comment('z6Mkuser', undefined))).toBe(false)
    // The agent commenting on its own document, and non-comment events, do not match.
    expect(triggers.activityMatchesTriggerSource(source, comment('z6Mkagent', ['z6Mkagent']))).toBe(false)
    expect(triggers.activityMatchesTriggerSource(source, comment('z6Mkuser', ['z6Mkagent'], 'citation'))).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource(
        {...source, resourcePrefix: 'hm://z6Mkelsewhere'},
        comment('z6Mkuser', ['z6Mkagent']),
      ),
    ).toBe(false)
  })

  test('self names whichever accounts the agent signs as when the event arrives', () => {
    const mention = {newMention: {source: 'hm://z6Mksite/doc', target: 'hm://z6Mkprimary'}}
    const source = {type: 'user-mention' as const, mentionedAccounts: ['self']}
    // Without the agent's accounts, self names nobody.
    expect(triggers.activityMatchesTriggerSource(source, mention)).toBe(false)
    expect(triggers.activityMatchesTriggerSource(source, mention, {ownAccounts: ['z6Mkold']})).toBe(false)
    // A new primary account (or a second one) is matched without editing the trigger.
    expect(triggers.activityMatchesTriggerSource(source, mention, {ownAccounts: ['z6Mkold', 'z6Mkprimary']})).toBe(true)
    const authored = {
      type: 'comment',
      author: {id: {uid: 'z6Mkuser', id: 'hm://z6Mkuser', path: []}},
      comment: {author: 'z6Mkuser', targetAccount: 'z6Mksite', targetPath: '/notes', content: []},
      targetAuthorUids: ['z6Mkprimary'],
    }
    const ownDocuments = {type: 'document-author-comment' as const, documentAuthors: ['self']}
    expect(triggers.activityMatchesTriggerSource(ownDocuments, authored, {ownAccounts: ['z6Mkprimary']})).toBe(true)
    expect(
      triggers.ownAccountsAsSelf(
        {
          type: 'activity',
          conditions: [
            {id: 'mention', source: {type: 'user-mention', mentionedAccounts: ['z6Mkagent', 'z6Mkother']}},
            {id: 'reply', source: {type: 'comment-reply', repliedToAccounts: ['z6Mkagent']}},
          ],
        },
        ['z6Mkagent'],
      ),
    ).toEqual({
      type: 'activity',
      conditions: [
        {id: 'mention', source: {type: 'user-mention', mentionedAccounts: ['self', 'z6Mkother']}},
        {id: 'reply', source: {type: 'comment-reply', repliedToAccounts: ['self']}},
      ],
    })
    // The agent's own activity, from any of its accounts, never fires a trigger about itself.
    const ownReply = {
      type: 'comment',
      author: {id: {uid: 'z6Mksecond', id: 'hm://z6Mksecond', path: []}},
      comment: {author: 'z6Mksecond', targetAccount: 'z6Mksite', targetPath: '/notes', content: []},
      replyParentAuthor: {id: {uid: 'z6Mkprimary', id: 'hm://z6Mkprimary', path: []}},
    }
    const ownAccounts = {ownAccounts: ['z6Mkprimary', 'z6Mksecond']}
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'comment-reply', repliedToAccounts: ['self']},
        ownReply,
        ownAccounts,
      ),
    ).toBe(false)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'comment-reply', repliedToAccounts: ['self']},
        {
          ...ownReply,
          author: {id: {uid: 'z6Mkuser', id: 'hm://z6Mkuser', path: []}},
          comment: {...ownReply.comment, author: 'z6Mkuser'},
        },
        ownAccounts,
      ),
    ).toBe(true)
    expect(triggers.resolveSelfAccounts(['self', 'z6Mkx'], {ownAccounts: ['z6Mka', 'z6Mkx']})).toEqual([
      'z6Mka',
      'z6Mkx',
    ])
  })

  test('matches direct replies to an account without matching its own replies', () => {
    const source = {type: 'comment-reply' as const, repliedToAccounts: ['z6Mkagent']}
    const reply = (author: string, parentAuthor: string | null, extra: Record<string, unknown> = {}) => ({
      type: 'comment',
      author: {id: {uid: author, id: `hm://${author}`, path: []}},
      comment: {author, targetAccount: 'z6Mksite', targetPath: '/notes', content: []},
      replyingComment: parentAuthor ? {author: parentAuthor} : null,
      replyParentAuthor: parentAuthor ? {id: {uid: parentAuthor, id: `hm://${parentAuthor}`, path: []}} : null,
      target: {id: {id: 'hm://z6Mksite/notes', uid: 'z6Mksite', path: ['notes']}},
      ...extra,
    })

    expect(triggers.activityMatchesTriggerSource(source, reply('z6Mkuser', 'z6Mkagent'))).toBe(true)
    // Only the parent comment's author may be resolved.
    expect(
      triggers.activityMatchesTriggerSource(source, reply('z6Mkuser', null, {replyingComment: {author: 'z6Mkagent'}})),
    ).toBe(true)
    // Replies to someone else, top-level comments, and the agent continuing its own thread do not match.
    expect(triggers.activityMatchesTriggerSource(source, reply('z6Mkuser', 'z6Mkother'))).toBe(false)
    expect(triggers.activityMatchesTriggerSource(source, reply('z6Mkuser', null))).toBe(false)
    expect(triggers.activityMatchesTriggerSource(source, reply('z6Mkagent', 'z6Mkagent'))).toBe(false)
    // The citation twin of a reply is not itself a reply.
    expect(triggers.activityMatchesTriggerSource(source, {...reply('z6Mkuser', 'z6Mkagent'), type: 'citation'})).toBe(
      false,
    )
    expect(
      triggers.activityMatchesTriggerSource(
        {...source, resourcePrefix: 'hm://z6Mksite'},
        reply('z6Mkuser', 'z6Mkagent'),
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {...source, resourcePrefix: 'hm://z6Mkelsewhere'},
        reply('z6Mkuser', 'z6Mkagent'),
      ),
    ).toBe(false)
  })

  test('matches resolved LoadedEvents precisely without firing on incidental account references', () => {
    const source = {type: 'user-mention' as const, mentionedAccounts: ['z6Mkmentioned']}

    // Comment that embeds a mention of the account (the shape /api/ListEvents returns).
    const commentMention = {
      type: 'comment',
      author: {id: {uid: 'z6Mkauthor', id: 'hm://z6Mkauthor', path: []}},
      comment: {
        content: [
          {block: {annotations: [{type: 'Embed', link: 'hm://z6Mkmentioned/:profile?v=bafyabc&l'}]}, children: []},
        ],
      },
    }
    expect(triggers.activityMatchesTriggerSource(source, commentMention)).toBe(true)

    // A site's `/:profile/<uid>` view names <uid>; a document's view term names no account.
    const viaSiteProfile = (link: string) => ({
      ...commentMention,
      comment: {content: [{block: {annotations: [{type: 'Embed', link}]}, children: []}]},
    })
    expect(triggers.activityMatchesTriggerSource(source, viaSiteProfile('hm://z6Mksite/:profile/z6Mkmentioned'))).toBe(
      true,
    )
    expect(triggers.activityMatchesTriggerSource(source, viaSiteProfile('hm://z6Mkmentioned/:comments'))).toBe(false)

    // Comment authored BY the account, mentioning someone else, must not match.
    const commentByAccount = {
      type: 'comment',
      author: {id: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned', path: []}},
      comment: {content: [{block: {annotations: [{type: 'Embed', link: 'hm://z6Mkother/:profile'}]}, children: []}]},
    }
    expect(triggers.activityMatchesTriggerSource(source, commentByAccount)).toBe(false)

    // A document citation that targets the account profile is a genuine mention.
    const documentMention = {
      type: 'citation',
      citationType: 'd',
      source: {id: {uid: 'z6Mksite', id: 'hm://z6Mksite/notes', path: ['notes']}},
      target: {id: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned/:profile', path: [':profile']}},
    }
    expect(triggers.activityMatchesTriggerSource(source, documentMention)).toBe(true)

    // A comment-sourced citation (citationType 'c') is now ALSO a match. It is no longer suppressed:
    // the comment event and this citation twin are separate feed events that can arrive in different
    // polls (and the comment event is sometimes dropped by the staleness watermark), so either must be
    // able to fire. Duplicate firings are prevented downstream by activityFiringKey, not here.
    expect(triggers.activityMatchesTriggerSource(source, {...documentMention, citationType: 'c'})).toBe(true)

    // A document attribute naming the account (owner…) resolves as a document citation of the account
    // root that carries the attribute key. It is a genuine mention.
    const metadataMention = {
      type: 'citation',
      citationType: 'd',
      metadataKey: 'owner',
      source: {id: {uid: 'z6Mksite', id: 'hm://z6Mksite/notes', path: ['notes']}},
      target: {id: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned', path: []}},
    }
    expect(triggers.activityMatchesTriggerSource(source, metadataMention)).toBe(true)

    // A citation that merely *cites a document owned by* the account is not an account mention.
    const documentCitation = {
      type: 'citation',
      citationType: 'd',
      source: {id: {uid: 'z6Mksite', id: 'hm://z6Mksite/notes', path: ['notes']}},
      target: {
        id: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned/weekly-review', path: ['weekly-review']},
      },
      targetAuthorUids: ['z6Mkmentioned'],
    }
    expect(triggers.activityMatchesTriggerSource(source, documentCitation)).toBe(false)

    // A doc-update authored by the account is not a mention.
    expect(
      triggers.activityMatchesTriggerSource(source, {
        type: 'doc-update',
        author: {id: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned', path: []}},
        docId: {uid: 'z6Mkmentioned', id: 'hm://z6Mkmentioned/post', path: ['post']},
      }),
    ).toBe(false)

    // resourcePrefix still filters resolved mentions by where the mention occurred.
    expect(triggers.activityMatchesTriggerSource({...source, resourcePrefix: 'hm://z6Mksite'}, documentMention)).toBe(
      true,
    )
    expect(
      triggers.activityMatchesTriggerSource({...source, resourcePrefix: 'hm://z6Mkelsewhere'}, documentMention),
    ).toBe(false)
  })

  test('matches site updates by resource prefix and event type', () => {
    const event = {
      new_blob: {
        cid: 'bafyref',
        blob_type: 'Ref',
        resource: 'hm://z6Mksite/docs/spec',
      },
    }

    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'site-update', resourcePrefix: 'hm://z6Mksite', eventTypes: ['Ref', 'Comment']},
        event,
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'site-update', resourcePrefix: 'hm://z6Mksite', eventTypes: ['Comment']},
        event,
      ),
    ).toBe(false)
    expect(triggers.activityMatchesTriggerSource({type: 'site-update', resourcePrefix: 'hm://z6Mkelse'}, event)).toBe(
      false,
    )
  })

  test('site-update skips activity authored by the trigger agent’s own accounts unless opted in', () => {
    const source = {type: 'site-update' as const, resourcePrefix: 'hm://z6Mksite'}
    const own = {ownAccounts: ['z6Mkagent']}
    const resolved = (author: string) => ({
      type: 'doc-update',
      author: {id: {uid: author, id: `hm://${author}`, path: []}},
      docId: {id: 'hm://z6Mksite/docs/spec'},
    })
    const commentOnly = (author: string) => ({
      type: 'comment',
      target: {id: {id: 'hm://z6Mksite/docs/spec'}},
      comment: {author, content: []},
    })
    const raw = (author: string) => ({
      new_blob: {cid: 'bafyref', blob_type: 'Ref', resource: 'hm://z6Mksite/docs/spec', author},
    })

    for (const shape of [resolved, commentOnly, raw]) {
      expect(triggers.activityAuthorUid(shape('z6Mkagent'))).toBe('z6Mkagent')
      expect(triggers.activityMatchesTriggerSource(source, shape('z6Mkagent'), own)).toBe(false)
      expect(triggers.activityMatchesTriggerSource(source, shape('z6Mkuser'), own)).toBe(true)
      expect(
        triggers.activityMatchesTriggerSource({...source, includeOwnActivity: true}, shape('z6Mkagent'), own),
      ).toBe(true)
      // With no agent in the picture there is nothing to exclude.
      expect(triggers.activityMatchesTriggerSource(source, shape('z6Mkagent'))).toBe(true)
    }
    // An event that does not name its author cannot be the agent's own.
    expect(triggers.activityAuthorUid({type: 'doc-update', docId: {id: 'hm://z6Mksite/docs/spec'}})).toBeNull()
    expect(
      triggers.activityMatchesTriggerSource(source, {type: 'doc-update', docId: {id: 'hm://z6Mksite/docs/spec'}}, own),
    ).toBe(true)
    expect(triggers.activityAuthorUid({author: 'hm://z6Mkagent/notes'})).toBe('z6Mkagent')
  })

  test('matches modern document update feed events for site-update triggers', () => {
    const event = {
      id: 'bafyupdate',
      type: 'doc-update',
      docId: {id: 'hm://z6Mksite/docs/spec'},
      document: {account: 'z6Mksite', path: 'docs/spec'},
    }

    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'site-update', resourcePrefix: 'hm://z6Mksite', eventTypes: ['doc-update', 'comment']},
        event,
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'site-update', resourcePrefix: 'hm://z6Mksite', eventTypes: ['Change']},
        event,
      ),
    ).toBe(true)
    expect(
      triggers.activityMatchesTriggerSource(
        {type: 'site-update', resourcePrefix: 'hm://z6Mkelse', eventTypes: ['doc-update']},
        event,
      ),
    ).toBe(false)
  })

  test('criteria matching is one rule: every field must match, and nothing matches an empty rule', () => {
    // The shared matcher behind both a parked run's ctx.waitForEvent and a document-watching
    // trigger. A rule that matched everything is never what someone meant, so {} matches nothing.
    const event = {type: 'Comment', resource: 'hm://z6MkDoc/spec', author: 'z6MkAlice'}
    expect(triggers.matchesActivityCriteria({}, event)).toBe(false)
    expect(triggers.matchesActivityCriteria({eventType: 'Comment'}, event)).toBe(true)
    expect(triggers.matchesActivityCriteria({eventType: 'Ref'}, event)).toBe(false)
    expect(triggers.matchesActivityCriteria({author: 'z6MkAlice'}, event)).toBe(true)
    expect(triggers.matchesActivityCriteria({author: 'z6MkBob'}, event)).toBe(false)
    // Every present field is a conjunct: the right document by the wrong author is not a match.
    expect(triggers.matchesActivityCriteria({resource: 'hm://z6MkDoc/spec', author: 'z6MkBob'}, event)).toBe(false)
  })

  test('criteria matching compares resources canonically, so a version or query still matches', () => {
    // This is the subtlety worth having in one place: the feed hands back versioned and
    // query-decorated ids, and a rule written against the bare path has to keep matching.
    for (const resource of [
      'hm://z6MkDoc/spec',
      'hm://z6MkDoc/spec/',
      'hm://z6MkDoc/spec?v=abc',
      'hm://z6MkDoc/spec?v=abc#block',
    ]) {
      expect(triggers.matchesActivityCriteria({resource: 'hm://z6MkDoc/spec'}, {type: 'Ref', resource})).toBe(true)
    }
    expect(
      triggers.matchesActivityCriteria({resource: 'hm://z6MkDoc/spec'}, {type: 'Ref', resource: 'hm://z6MkDoc/other'}),
    ).toBe(false)
    // An event with no resource at all cannot satisfy a resource rule.
    expect(triggers.matchesActivityCriteria({resource: 'hm://z6MkDoc/spec'}, {type: 'Ref'})).toBe(false)
  })

  test('derives stable activity keys and summaries', () => {
    expect(triggers.activityEventKey({newBlob: {cid: 'bafyblob', blobType: 'Comment'}})).toBe('blob-bafyblob')
    expect(triggers.activityEventKey({newMention: {sourceBlob: {cid: 'bafymention'}, target: 'hm://z6Mktarget'}})).toBe(
      'mention-bafymention--hm://z6Mktarget',
    )
    expect(triggers.activityEventKey({newBlob: {cid: 'undefined'}})).toBeNull()
    expect(
      triggers.activitySummary({
        type: 'citation',
        comment: {
          id: 'z6Mkeric/z6JUmention',
          targetAccount: 'z6Mkagent',
          targetPath: '',
          replyParent: 'z6Mkion/z6JUimage',
          threadRoot: 'z6Mkeric/z6JUroot',
        },
        target: {id: {id: 'hm://z6Mkagent/:profile'}},
      }),
    ).toBe('Mention in a reply on hm://z6Mkagent')
    expect(
      triggers.activitySummary({
        type: 'citation',
        citationType: 'd',
        metadataKey: 'owner',
        source: {id: {id: 'hm://z6Mksite/notes'}},
        target: {id: {id: 'hm://z6Mkagent'}},
      }),
    ).toBe('Named as owner of hm://z6Mksite/notes')
    expect(
      triggers.activitySummary({
        type: 'comment',
        comment: {
          id: 'z6Mkeric/z6JUtop',
          targetAccount: 'z6Mkdoc',
          targetPath: '/notes',
          replyParent: '',
          threadRoot: '',
        },
      }),
    ).toBe('Comment on hm://z6Mkdoc/notes')
    expect(triggers.activitySummary({newBlob: {blobType: 'Comment', resource: 'hm://z6Mkdoc'}})).toBe(
      'Comment on hm://z6Mkdoc',
    )
    // A webhook is named by what it carried: GitHub payloads say subject, action, title, sender.
    expect(
      triggers.activitySummary({
        type: 'webhook',
        deliveryKey: 'd-1',
        payload: {
          action: 'opened',
          issue: {number: 1156, title: 'Replies are not targeted correctly after an edit'},
          sender: {login: 'ericvicenti'},
          repository: {full_name: 'seed-hypermedia/seed'},
        },
      }),
    ).toBe('GitHub issue #1156 opened “Replies are not targeted correctly after an edit” by ericvicenti')
    expect(
      triggers.activitySummary({
        type: 'webhook',
        payload: {
          action: 'created',
          comment: {body: 'looks good'},
          pull_request: {number: 7, title: 'Fix'},
          sender: {login: 'someone'},
        },
      }),
    ).toBe('GitHub comment on pull request #7 created “Fix” by someone')
    expect(
      triggers.activitySummary({
        type: 'webhook',
        payload: {action: 'push', repository: {full_name: 'seed-hypermedia/seed'}},
      }),
    ).toBe('GitHub push on seed-hypermedia/seed')
    expect(triggers.activitySummary({type: 'webhook', deliveryKey: 'd-2', payload: {message: 'hello'}})).toBe(
      'Webhook delivery d-2',
    )
    expect(triggers.activityEventTimeMs({eventTime: {seconds: 2}, observeTime: {seconds: 1}})).toBe(2000)
  })

  test('collapses a comment event and its citation twin to one firing key', () => {
    // The two feed events HM emits for one @mention: a comment event and a citation event. Both carry
    // the same comment-version CID, so activityFiringKey maps them to the same `blob-<cid>` identity.
    const commentCid = 'bafy2bzaceca7qqno4qw7rxa3mblizsb266i2ryt6lojpxnocrfqn7yfy7m6ww'
    const commentEvent = {type: 'comment', feedEventId: `blob-${commentCid}`}
    const citationEvent = {
      type: 'citation',
      citationType: 'c',
      feedEventId: `mention-${commentCid}--hm://z6MknRGBsPMcrn5nAXWHmR4RjNuVTRK5a2rthFy188et7LKs/:profile`,
    }

    expect(triggers.activityFiringKey(commentEvent)).toBe(`blob-${commentCid}`)
    expect(triggers.activityFiringKey(citationEvent)).toBe(`blob-${commentCid}`)
    // Same identity => one row under UNIQUE(account_id, trigger_id, activity_key) => fires once.
    expect(triggers.activityFiringKey(citationEvent)).toBe(triggers.activityFiringKey(commentEvent))
  })

  test('keeps distinct comments and non-mention events on distinct firing keys', () => {
    // Different comments must not collapse.
    const a = {type: 'comment', feedEventId: 'blob-bafyCommentA'}
    const bCitation = {type: 'citation', feedEventId: 'mention-bafyCommentB--hm://z6Mkmentioned/:profile'}
    expect(triggers.activityFiringKey(a)).not.toBe(triggers.activityFiringKey(bCitation))

    // A plain comment/blob event keeps its natural key (unchanged behavior for document-comment triggers).
    expect(triggers.activityFiringKey({newBlob: {cid: 'bafyblob', blobType: 'Comment'}})).toBe('blob-bafyblob')

    // Events without a stable key have no firing key.
    expect(triggers.activityFiringKey({newBlob: {cid: 'undefined'}})).toBeNull()
  })
})

describe('feedEventTypeFilter', () => {
  test('maps trigger event names to the feed filter types ListEvents accepts', () => {
    // 2026-12-29: Ion's `read activity:` with eventTypes ["doc-update","doc-create"] failed with
    // "invalid event type filter [doc-update]" from the feed.
    expect(triggers.feedEventTypeFilter(['doc-update', 'doc-create'])).toEqual(['Ref'])
    expect(triggers.feedEventTypeFilter(['comment', 'ref', 'CONTACT', 'Comment/Target'])).toEqual([
      'Comment',
      'Ref',
      'Contact',
      'Comment/Target',
    ])
    expect(triggers.feedEventTypeFilter(['citation'])).toContain('Doc/Link')
    expect(triggers.feedEventTypeFilter(['unknown-kind', ' '])).toEqual(['unknown-kind'])
  })
})
