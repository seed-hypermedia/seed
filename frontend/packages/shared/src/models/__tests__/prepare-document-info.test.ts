import {Struct} from '@bufbuild/protobuf'
import {DocumentInfo, GenerationInfo, ActivitySummary, RefTarget_Redirect} from '../../client'
import {describe, expect, it} from 'vitest'
import {prepareHMDocumentInfo} from '../entity'

// makeDoc builds a DocumentInfo with the minimal fields the HMDocumentInfoSchema requires,
// plus a redirect, so the test can assert on the redirect target the function builds.
function makeDoc(redirect: RefTarget_Redirect): DocumentInfo {
  return new DocumentInfo({
    account: 'z6Mkabc',
    path: '/old',
    metadata: new Struct({fields: {}}),
    createTime: {seconds: 0n, nanos: 0},
    updateTime: {seconds: 0n, nanos: 0},
    generationInfo: new GenerationInfo({genesis: 'genesis-x', generation: 0n}),
    activitySummary: new ActivitySummary({
      latestCommentId: '',
      commentCount: 0,
      latestChangeTime: {seconds: 0n, nanos: 0},
      isUnread: false,
    }),
    redirectInfo: redirect,
  })
}

describe('prepareHMDocumentInfo redirect target', () => {
  it('builds an hm:// target id from a redirect with a path', () => {
    const doc = makeDoc(new RefTarget_Redirect({account: 'z6Mkabc', path: '/n', republish: false}))
    const info = prepareHMDocumentInfo(doc)
    expect(info.redirectInfo).toBeDefined()
    expect(info.redirectInfo!.type).toBe('redirect')
    expect(info.redirectInfo!.republish).toBe(false)
    expect(info.redirectInfo!.target).toBe('hm://z6Mkabc/n')
  })

  it('builds an hm:// target id from a redirect with an empty path', () => {
    const doc = makeDoc(new RefTarget_Redirect({account: 'z6Mkabc', path: '', republish: false}))
    const info = prepareHMDocumentInfo(doc)
    expect(info.redirectInfo).toBeDefined()
    expect(info.redirectInfo!.target).toBe('hm://z6Mkabc')
  })

  it('preserves the republish flag for a republished document', () => {
    const doc = makeDoc(new RefTarget_Redirect({account: 'z6Mkabc', path: '/guide', republish: true}))
    const info = prepareHMDocumentInfo(doc)
    expect(info.redirectInfo).toBeDefined()
    expect(info.redirectInfo!.republish).toBe(true)
    expect(info.redirectInfo!.target).toBe('hm://z6Mkabc/guide')
  })
})
