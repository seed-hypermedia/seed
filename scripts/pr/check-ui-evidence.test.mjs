import assert from 'node:assert/strict'
import test from 'node:test'

import {evaluate, evidenceUrls, isUiFile, ASSET_PREFIX} from './check-ui-evidence.mjs'

const okFetch = async () => true

test('isUiFile covers UI sources and excludes tests and the cli app', () => {
  assert.ok(isUiFile('frontend/apps/web/app/root.tsx'))
  assert.ok(isUiFile('frontend/packages/ui/src/button.css'))
  assert.ok(isUiFile('frontend/apps/mobile-exact/app.contract'))
  assert.ok(!isUiFile('frontend/apps/web/app/root.test.tsx'))
  assert.ok(!isUiFile('frontend/apps/web/app/__tests__/x.tsx'))
  assert.ok(!isUiFile('frontend/apps/web/e2e/x.spec.ts'))
  assert.ok(!isUiFile('frontend/apps/desktop/tests/x.ts'))
  assert.ok(!isUiFile('frontend/packages/ui/src/button.stories.tsx'))
  assert.ok(!isUiFile('frontend/apps/cli/src/x.tsx'))
  assert.ok(!isUiFile('backend/daemon/http.go'))
})

test('passes without UI files, with the label, or as a flagged draft', async () => {
  assert.ok((await evaluate({files: ['backend/x.go'], fetchCheck: okFetch})).ok)
  assert.ok(
    (await evaluate({files: ['frontend/apps/web/a.tsx'], labels: ['ui-evidence:not-visible'], fetchCheck: okFetch})).ok,
  )
  assert.ok(
    (
      await evaluate({
        files: ['frontend/apps/web/a.tsx'],
        draft: true,
        body: '\nScreenshots missing: no browser in CI\nrest',
        fetchCheck: okFetch,
      })
    ).ok,
  )
})

test('fails without a How it looks section and for non-pr-assets or unreachable URLs', async () => {
  const files = ['frontend/apps/web/a.tsx']
  assert.equal((await evaluate({files, body: 'no heading', fetchCheck: okFetch})).ok, false)
  assert.equal(
    (await evaluate({files, body: '## How it looks\n![a](https://example.com/x.png)', fetchCheck: okFetch})).ok,
    false,
  )
  assert.equal(
    (await evaluate({files, body: `## How it looks\n![a](${ASSET_PREFIX}1-x/a.png)`, fetchCheck: async () => false}))
      .ok,
    false,
  )
  // A non-draft PR cannot opt out with Screenshots missing.
  assert.equal((await evaluate({files, body: 'Screenshots missing: nah', fetchCheck: okFetch})).ok, false)
})

test('passes with markdown image and html video under the heading', async () => {
  const body = `## How it looks\n\n![before](${ASSET_PREFIX}9-demo/before.png)\n\n<video src="${ASSET_PREFIX}9-demo/clip.mp4"></video>\n\n## Notes\nmore`
  assert.deepEqual(evidenceUrls(body), [`${ASSET_PREFIX}9-demo/before.png`, `${ASSET_PREFIX}9-demo/clip.mp4`])
  assert.ok((await evaluate({files: ['frontend/apps/web/a.tsx'], body, fetchCheck: okFetch})).ok)
  // --offline skips the URL probe entirely.
  assert.ok(
    (await evaluate({files: ['frontend/apps/web/a.tsx'], body, offline: true, fetchCheck: async () => false})).ok,
  )
})
