import {describe, expect, test} from 'bun:test'

import {assertMayPublish} from '../sync-hypermedia'

const DOCS_SPACE = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'

describe('assertMayPublish', () => {
  test('refuses a direct publish to the hyper.media docs space', () => {
    expect(() => assertMayPublish({account: DOCS_SPACE, dryRun: false, env: {}})).toThrow(
      /hyper\.media documentation space/,
    )
  })

  test('allows the docs space when the release workflow opted in, on a dry run, or for another space', () => {
    expect(() =>
      assertMayPublish({account: DOCS_SPACE, dryRun: false, env: {SEED_DOCS_RELEASE_PUBLISH: '1'}}),
    ).not.toThrow()
    expect(() => assertMayPublish({account: DOCS_SPACE, dryRun: true, env: {}})).not.toThrow()
    expect(() => assertMayPublish({account: 'z6Mkotheraccount', dryRun: false, env: {}})).not.toThrow()
  })
})
