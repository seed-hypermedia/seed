import {expect, it} from 'vitest'
import {embedReferenceUrl} from './embed-reference'
import {unpackHmId} from './hm-types'

it.each([
  ['', '?v=resolved&l'],
  ['?v=pinned', '?v=pinned'],
  ['?v=pinned&l', '?v=pinned&l'],
  ['#block', '?v=resolved#block'],
  ['?v=pinned&l#block', '?v=pinned#block'],
])('preserves embed version intent for %s', (suffix, expected) => {
  expect(embedReferenceUrl(unpackHmId(`hm://alice/doc${suffix}`)!, 'resolved')).toBe(`hm://alice/doc${expected}`)
})
