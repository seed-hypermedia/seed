/**
 * Regression coverage for `seed-cli comment create --reply` on a nested reply, which failed with
 * "Non-base58btc character" because the thread root's record ID was passed where a CID belongs.
 */

import {describe, expect, test} from 'bun:test'
import {replyVersions} from './comment-reply'

describe('replyVersions', () => {
  test('a reply to a top-level comment roots the thread at the parent version', () => {
    expect(replyVersions({version: 'bafyparent'})).toEqual({
      replyCommentVersion: 'bafyparent',
      rootReplyCommentVersion: 'bafyparent',
    })
  })

  test('a reply to a reply uses the root version, never the root record ID', () => {
    const parent = {
      version: 'bafyparent',
      threadRoot: 'z6MkAuthor/z6KnRootTsid',
      threadRootVersion: 'bafyroot',
    }
    expect(replyVersions(parent)).toEqual({
      replyCommentVersion: 'bafyparent',
      rootReplyCommentVersion: 'bafyroot',
    })
  })
})
